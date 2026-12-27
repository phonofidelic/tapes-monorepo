import path from 'path'
import { readdir } from 'fs/promises'
import type { Repo, AutomergeUrl } from '@automerge/automerge-repo/slim'
import type { Recording, RootDocument } from '@tapes-monorepo/core'
import { STATEMENT_MIME_TYPE } from '@tapes-monorepo/provenance'
import type { BlobStore, StoredObject } from './blobStore'

/**
 * Mark-and-sweep for the blob store.
 *
 * Refcounts miss objects whose owner never announced itself: a crash between
 * writing an object and its ref record, a peer that deleted a recording while
 * offline, or an upload abandoned outside `tmp/`. This walks every root
 * document the host holds and unlinks objects none of them reference. A
 * recording references its audio and its statements, and a root document
 * references its tapes' statements.
 * Kept out of `blobStore.ts` so the store stays free of Automerge and Electron
 * imports and can be tested in a plain node process.
 */

/** Objects younger than this are never swept. See `collectOrphanedBlobs`. */
export const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000

/**
 * The websocket adapter reports itself ready about a second after construction
 * whether or not it ever connected, so an unresolvable document would leave
 * `find` pending forever without a deadline.
 */
const DEFAULT_FIND_TIMEOUT_MS = 5_000

export type BlobGcResult = {
  /** Objects present in the store when the sweep ran. */
  scanned: number
  /** Hashes reachable from a live root document. */
  live: number
  swept: string[]
  /** Unreferenced, but inside the grace period. */
  skippedYoung: number
  /**
   * Bytes whose last link was dropped. Objects still hardlinked from the
   * user's recordings folder are excluded. Unlinking those frees nothing.
   */
  reclaimedBytes: number
  /** Swept objects the user still holds a copy of. */
  stillHardlinked: number
  roots: AutomergeUrl[]
  /**
   * Set when the mark phase could not be completed. The sweep is abandoned
   * whole rather than run on a partial set. See `collectOrphanedBlobs`.
   */
  abortedReason?: string
}

type Doc = Record<string, unknown>

async function findDoc(
  repo: Repo,
  url: AutomergeUrl,
  timeoutMs: number,
): Promise<Doc | undefined> {
  const handle = await repo.find<Doc>(url, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  return handle.doc()
}

/**
 * Document ids the host has on disk, from `NodeFSStorageAdapter`'s layout: the
 * first two characters of the id name a directory holding the rest. The same
 * layout `rendererRepoBootstrap.test.ts` waits on.
 */
async function storedDocumentUrls(
  storagePath: string,
): Promise<AutomergeUrl[]> {
  const urls: AutomergeUrl[] = []
  let prefixes: string[]
  try {
    prefixes = await readdir(storagePath)
  } catch {
    return urls
  }
  for (const prefix of prefixes) {
    if (prefix.startsWith('.')) {
      continue
    }
    let rests: string[]
    try {
      rests = await readdir(path.join(storagePath, prefix))
    } catch {
      continue
    }
    for (const rest of rests) {
      urls.push(`automerge:${prefix}${rest}` as AutomergeUrl)
    }
  }
  return urls
}

/**
 * A document is a root document when it carries a `recordings` array.
 *
 * Every root on disk counts, not only this device's own. A guest can arrive
 * with its own root document through the `?am=` query and upload blobs
 * against it. Sweeping against one root document's reachable set would delete
 * another's audio.
 */
function isRootDoc(doc: Doc | undefined): doc is Doc & RootDocument {
  return Array.isArray(doc?.recordings)
}

/**
 * Adds a root document's tape statements to the live set: the tape itself and
 * the confirmations its credited people signed.
 *
 * This does not change what is kept. A tape statement is uploaded against the
 * root document, so `isOwnedStatement` already rescues it for as long as that
 * document lives, listed or not. Marking is for a truthful `live` count in the
 * sweep's log, and so that a later change to the rescue rule does not quietly
 * start deleting tapes.
 *
 * What that rescue costs: a tape statement left behind by an edit, or by a tape
 * being dropped, stays on any host that missed the release. Core releases those
 * addresses when it supersedes a tape, so the leak is bounded by hosts that
 * were offline at the time — a few hundred bytes each, against a store measured
 * in gigabytes.
 *
 * Any peer can write the root document, so every value here is checked rather
 * than trusted.
 */
function markTapeStatements(tapes: unknown, live: Set<string>): void {
  if (typeof tapes !== 'object' || tapes === null) {
    return
  }
  for (const record of Object.values(tapes as Record<string, unknown>)) {
    if (typeof record !== 'object' || record === null) {
      continue
    }
    const { tape, statements } = record as {
      tape?: unknown
      statements?: unknown
    }
    if (typeof tape === 'string') {
      live.add(tape)
    }
    if (Array.isArray(statements)) {
      for (const hash of statements) {
        if (typeof hash === 'string') {
          live.add(hash)
        }
      }
    }
  }
}

/**
 * Whether a stored signed statement is still owned by a live document. That is
 * a recording for its claim and receipt, or a root document for a session
 * record or a tape.
 */
async function isOwnedStatement(
  store: BlobStore,
  hash: string,
  ownerUrls: Set<AutomergeUrl>,
): Promise<boolean> {
  const meta = await store.stat(hash)
  if (meta?.mimeType !== STATEMENT_MIME_TYPE) {
    return false
  }
  const refs = await store.refs(hash)
  return refs.some((ref) => ownerUrls.has(ref as AutomergeUrl))
}

/**
 * Walks the live document graph and unlinks objects it cannot reach.
 *
 * A document that will not resolve abandons the whole sweep. A partial mark
 * set looks the same as a smaller root document, and would read as "nothing
 * references these bytes". Objects younger than `graceMs` are left alone; the
 * reason is at the grace check below.
 */
export async function collectOrphanedBlobs({
  repo,
  store,
  storagePath,
  seedRoots = [],
  graceMs = DEFAULT_GRACE_MS,
  findTimeoutMs = DEFAULT_FIND_TIMEOUT_MS,
  now = Date.now(),
}: {
  repo: Repo
  store: BlobStore
  /** The sync server's `NodeFSStorageAdapter` directory. */
  storagePath: string
  /** Roots already known, e.g. announced by the renderer. */
  seedRoots?: AutomergeUrl[]
  graceMs?: number
  findTimeoutMs?: number
  now?: number
}): Promise<BlobGcResult> {
  const objects = await store.listObjects()
  const empty = (abortedReason: string): BlobGcResult => ({
    scanned: objects.length,
    live: 0,
    swept: [],
    skippedYoung: 0,
    reclaimedBytes: 0,
    stillHardlinked: 0,
    roots: [],
    abortedReason,
  })

  const candidates = new Set<AutomergeUrl>([
    ...seedRoots,
    ...(await storedDocumentUrls(storagePath)),
  ])

  const roots: AutomergeUrl[] = []
  const recordingUrls = new Set<AutomergeUrl>()
  const live = new Set<string>()
  for (const url of candidates) {
    let doc: Doc | undefined
    try {
      doc = await findDoc(repo, url, findTimeoutMs)
    } catch (error) {
      // A seeded root we cannot read is fatal: it is a root document whose
      // contents we would otherwise treat as unreferenced. A document merely
      // found on disk may be any unrelated chunk, so it is not worth aborting
      // over.
      if (seedRoots.includes(url)) {
        return empty(
          `Could not resolve announced root document ${url}: ${error}`,
        )
      }
      continue
    }
    if (!isRootDoc(doc)) {
      continue
    }
    roots.push(url)
    for (const recording of doc.recordings) {
      // Legacy root documents predate the current shape; tolerate junk
      // entries rather than failing the walk, as `Recorder.tsx` already does.
      if (typeof recording === 'string') {
        recordingUrls.add(recording)
      }
    }
    markTapeStatements(doc.tapes, live)
  }

  if (roots.length === 0 && objects.length > 0) {
    // Objects but no root document at all almost certainly means the graph did
    // not load, not that every recording was deleted. Nothing to mark against.
    return empty('No root documents found; refusing to sweep')
  }

  for (const url of recordingUrls) {
    let doc: Doc | undefined
    try {
      doc = await findDoc(repo, url, findTimeoutMs)
    } catch (error) {
      return empty(`Could not resolve recording ${url}: ${error}`)
    }
    // A recording with no descriptor is normal: local-only, or its upload is
    // still queued. Legacy documents carry their bytes inline and no hash.
    const blob = doc?.blob as Recording['blob'] | undefined
    if (blob && typeof blob.hash === 'string') {
      live.add(blob.hash)
    }
    // Signed statements about the recording, stored next to its audio.
    const statements = doc?.statements
    if (Array.isArray(statements)) {
      for (const hash of statements) {
        if (typeof hash === 'string') {
          live.add(hash)
        }
      }
    }
  }

  const swept: string[] = []
  let skippedYoung = 0
  let reclaimedBytes = 0
  let stillHardlinked = 0
  const ownerUrls = new Set([...recordingUrls, ...roots])

  const recordReclaimed = (object: StoredObject) => {
    // Dropping the store's link to an object the user still has in their
    // recordings folder frees nothing; only the last link reclaims bytes.
    if (object.nlink > 1) {
      stillHardlinked += 1
      return
    }
    reclaimedBytes += object.size
  }

  for (const object of objects) {
    if (live.has(object.hash)) {
      continue
    }
    // A recording is uploaded before, and independently of, its document
    // reaching this host. The queued upload in core's `blobUpload.ts` carries a
    // document url and a file path, not a hash. So a fresh object is
    // legitimately unreachable for a while. ctime is when the store took it.
    if (now - object.ctimeMs < graceMs) {
      skippedYoung += 1
      continue
    }
    // Any peer can edit a recording's statements list. Dropping a hash from
    // it must not delete the statement, so a statement stays while the
    // recording that stored it is still in a root document. Session records
    // are owned by the root document itself.
    if (await isOwnedStatement(store, object.hash, ownerUrls)) {
      continue
    }
    if (await store.remove(object.hash)) {
      swept.push(object.hash)
      recordReclaimed(object)
    }
  }

  return {
    scanned: objects.length,
    live: live.size,
    swept,
    skippedYoung,
    reclaimedBytes,
    stillHardlinked,
    roots,
  }
}
