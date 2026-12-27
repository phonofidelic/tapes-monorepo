import path from 'path'
import { Readable } from 'stream'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo'
import { NodeFSStorageAdapter } from '@automerge/automerge-repo-storage-nodefs'
import type { Recording, RootDocument } from '@tapes-monorepo/core'
import { STATEMENT_MIME_TYPE } from '@tapes-monorepo/provenance'
import { collectOrphanedBlobs, DEFAULT_GRACE_MS } from './blobGc'
import { createBlobStore } from './blobStore'

/**
 * The GC composes a repo and a blob store, so these run both for real: a
 * `NodeFSStorageAdapter` repo on a temp directory, and a real store on
 * another. No sync server — the walk only ever reads documents this host
 * already has on disk, and leaving the network out keeps the suite
 * deterministic.
 */

let storagePath: string
let blobRoot: string
let workspace: string
const openRepos: Repo[] = []

beforeEach(async () => {
  storagePath = await mkdtemp(path.join(tmpdir(), 'tapes-gc-storage-'))
  blobRoot = await mkdtemp(path.join(tmpdir(), 'tapes-gc-blobs-'))
  workspace = await mkdtemp(path.join(tmpdir(), 'tapes-gc-recordings-'))
})

afterEach(async () => {
  await Promise.all(
    openRepos.splice(0).map(async (repo) => {
      try {
        await repo.shutdown()
      } catch {
        /* empty */
      }
    }),
  )
  await Promise.all(
    [storagePath, blobRoot, workspace].map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  )
})

function openRepo() {
  const repo = new Repo({ storage: new NodeFSStorageAdapter(storagePath) })
  openRepos.push(repo)
  return repo
}

const store = () => createBlobStore(blobRoot)

/** Ages every object past the grace period without touching the clock. */
const afterGrace = () => Date.now() + DEFAULT_GRACE_MS + 60_000

async function ingest(contents: string, docUrl: string) {
  const { meta } = await store().ingestStream(Readable.from([contents]), {
    mimeType: 'audio/mp4',
    docUrl,
  })
  return meta.hash
}

async function ingestStatement(contents: string, docUrl: string) {
  const { meta } = await store().ingestStream(Readable.from([contents]), {
    mimeType: STATEMENT_MIME_TYPE,
    ext: '.json',
    docUrl,
  })
  return meta.hash
}

/** Sets a recording's statements list, as any peer can. */
async function setStatements(recordingUrl: AutomergeUrl, hashes: string[]) {
  const repo = openRepo()
  const handle = await repo.find<Recording>(recordingUrl)
  handle.change((doc) => {
    doc.statements = hashes
  })
  await repo.flush()
}

async function recordingUrlsOf(root: AutomergeUrl) {
  const handle = await openRepo().find<RootDocument>(root)
  return [...handle.doc().recordings]
}

/**
 * Seeds a root document and returns its url. Written through a repo that is
 * then shut down, so the GC reads it back from disk the way the host would.
 */
async function seedRootDocument(
  recordings: { contents: string; hash?: string }[],
): Promise<{ root: AutomergeUrl; hashes: string[] }> {
  const repo = openRepo()
  const root = repo.create<RootDocument>({ recordings: [] })
  const hashes: string[] = []

  for (const [index, recording] of recordings.entries()) {
    const doc = repo.create<Recording>({
      url: '' as AutomergeUrl,
      filename: `recording-${index}.mp4`,
      filepath: path.join(workspace, `recording-${index}.mp4`),
      name: `Recording ${index}`,
      duration: 1,
      id: `recording-${index}`,
    })
    const hash =
      recording.hash ?? (await ingest(recording.contents, doc.url as string))
    hashes.push(hash)
    doc.change((data) => {
      data.url = doc.url
      data.blob = {
        hash,
        size: recording.contents.length,
        mimeType: 'audio/mp4',
        ext: '.mp4',
      }
    })
    root.change((data) => {
      data.recordings.push(doc.url)
    })
  }

  await repo.flush()
  return { root: root.url, hashes }
}

describe('collectOrphanedBlobs', () => {
  it('keeps a blob its recording still references', async () => {
    const { root, hashes } = await seedRootDocument([
      { contents: 'kept audio' },
    ])

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [root],
      now: afterGrace(),
    })

    expect(result.abortedReason).toBeUndefined()
    expect(result.live).toBe(1)
    expect(result.swept).toEqual([])
    expect(await store().has(hashes[0])).toBe(true)
  })

  it('sweeps a blob whose recording left the root document', async () => {
    const { root, hashes } = await seedRootDocument([
      { contents: 'kept audio' },
      { contents: 'deleted audio' },
    ])

    // A peer deletes the second recording: the url leaves `recordings`, but
    // nothing ever tells this host to release the ref.
    const editing = openRepo()
    const handle = await editing.find<RootDocument>(root)
    handle.change((doc) => {
      doc.recordings.splice(1, 1)
    })
    await editing.flush()

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [root],
      now: afterGrace(),
    })

    expect(result.swept).toEqual([hashes[1]])
    expect(result.reclaimedBytes).toBe('deleted audio'.length)
    expect(await store().has(hashes[0])).toBe(true)
    expect(await store().has(hashes[1])).toBe(false)
  })

  it('sweeps bytes written before a crash took out the ref record', async () => {
    const { root, hashes } = await seedRootDocument([
      { contents: 'kept audio' },
    ])
    // No ref file, no meta, no document: exactly what a kill between the
    // object write and `addRef` leaves behind.
    const orphan = await ingest('crash orphan', 'automerge:never-recorded')
    await rm(path.join(blobRoot, 'refs'), { recursive: true, force: true })

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [root],
      now: afterGrace(),
    })

    expect(result.swept).toEqual([orphan])
    expect(await store().has(hashes[0])).toBe(true)
  })

  it('leaves an unreferenced object alone inside the grace period', async () => {
    const { root } = await seedRootDocument([{ contents: 'kept audio' }])
    // An upload that arrived before its document did. `blobUpload.ts` queues
    // these with a docUrl and no hash, so the mark phase cannot see them.
    const inFlight = await ingest('just uploaded', 'automerge:not-synced-yet')

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [root],
      now: Date.now(),
    })

    expect(result.swept).toEqual([])
    expect(result.skippedYoung).toBe(1)
    expect(await store().has(inFlight)).toBe(true)
  })

  it('reclaims nothing when the user still holds the file', async () => {
    const { root } = await seedRootDocument([{ contents: 'kept audio' }])
    const filepath = path.join(workspace, 'orphan.wav')
    await writeFile(filepath, 'hardlinked orphan')
    const { meta } = await store().ingestFile(filepath, {
      docUrl: 'automerge:gone',
    })

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [root],
      now: afterGrace(),
    })

    expect(result.swept).toEqual([meta.hash])
    expect(result.stillHardlinked).toBe(1)
    // Dropping the store's link freed nothing, and the user's recording is
    // untouched.
    expect(result.reclaimedBytes).toBe(0)
    expect(await readFile(filepath, 'utf-8')).toBe('hardlinked orphan')
  })

  it('keeps another root document’s blobs when only one root is announced', async () => {
    const mine = await seedRootDocument([{ contents: 'my audio' }])
    // A guest that arrived with its own root document (`?am=`) and uploaded to
    // this host. Its blobs are not reachable from the announced root at all.
    const guest = await seedRootDocument([{ contents: 'guest audio' }])

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [mine.root],
      now: afterGrace(),
    })

    expect(result.swept).toEqual([])
    expect(result.roots).toHaveLength(2)
    expect(await store().has(guest.hashes[0])).toBe(true)
  })

  it('sweeps nothing when a recording will not resolve', async () => {
    const { root, hashes } = await seedRootDocument([
      { contents: 'kept audio' },
    ])
    // A well-formed recording url that no peer can supply — created in a repo
    // whose storage this host never sees, so `find` times out rather than
    // failing to parse. Treating that as "references nothing" would delete
    // live audio.
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'tapes-gc-absent-'))
    const absentRepo = new Repo({
      storage: new NodeFSStorageAdapter(elsewhere),
    })
    const absent = absentRepo.create<Recording>({} as Recording).url
    await absentRepo.shutdown()
    await rm(elsewhere, { recursive: true, force: true })

    const editing = openRepo()
    const handle = await editing.find<RootDocument>(root)
    handle.change((doc) => {
      doc.recordings.push(absent)
    })
    await editing.flush()

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [root],
      findTimeoutMs: 250,
      now: afterGrace(),
    })

    expect(result.abortedReason).toMatch(/Could not resolve recording/)
    expect(result.swept).toEqual([])
    expect(await store().has(hashes[0])).toBe(true)
  })

  it('refuses to sweep a store it found no root document for', async () => {
    const orphan = await ingest('no library at all', 'automerge:gone')

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      now: afterGrace(),
    })

    expect(result.abortedReason).toMatch(/No root documents found/)
    expect(await store().has(orphan)).toBe(true)
  })

  it('tolerates a legacy root document whose recordings predate blob descriptors', async () => {
    const repo = openRepo()
    const root = repo.create<RootDocument>({ recordings: [] })
    const legacy = repo.create<Recording>({
      url: '' as AutomergeUrl,
      filename: 'old.wav',
      filepath: path.join(workspace, 'old.wav'),
      name: 'Old',
      duration: 1,
      id: 'old',
      // Bytes inline, the pre-TAP-71 shape: no hash to contribute.
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
    })
    root.change((doc) => {
      doc.recordings.push(legacy.url)
    })
    await repo.flush()

    const result = await collectOrphanedBlobs({
      repo: openRepo(),
      store: store(),
      storagePath,
      seedRoots: [root.url],
      now: afterGrace(),
    })

    expect(result.abortedReason).toBeUndefined()
    expect(result.live).toBe(0)
    expect(result.scanned).toBe(0)
  })

  describe('statements', () => {
    it('keeps a statement a recording lists', async () => {
      const { root } = await seedRootDocument([{ contents: 'signed audio' }])
      const [recordingUrl] = await recordingUrlsOf(root)
      // Stored under another document, so only the list can keep it.
      const claim = await ingestStatement('{"claim":1}', 'automerge:elsewhere')
      await setStatements(recordingUrl, [claim])

      const result = await collectOrphanedBlobs({
        repo: openRepo(),
        store: store(),
        storagePath,
        seedRoots: [root],
        now: afterGrace(),
      })

      expect(result.live).toBe(2)
      expect(result.swept).toEqual([])
      expect(await store().has(claim)).toBe(true)
    })

    // A peer can only drop a hash from the list. That must not delete the
    // statement while the recording that stored it is still there.
    it('keeps a statement a peer dropped from a live recording', async () => {
      const { root } = await seedRootDocument([{ contents: 'signed audio' }])
      const [recordingUrl] = await recordingUrlsOf(root)
      const claim = await ingestStatement('{"claim":1}', recordingUrl)
      await setStatements(recordingUrl, [])

      const result = await collectOrphanedBlobs({
        repo: openRepo(),
        store: store(),
        storagePath,
        seedRoots: [root],
        now: afterGrace(),
      })

      expect(result.swept).toEqual([])
      expect(await store().has(claim)).toBe(true)
    })

    it('sweeps statements once their recording leaves the root document', async () => {
      const { root, hashes } = await seedRootDocument([
        { contents: 'deleted audio' },
      ])
      const [recordingUrl] = await recordingUrlsOf(root)
      const claim = await ingestStatement('{"claim":1}', recordingUrl)
      await setStatements(recordingUrl, [claim])

      const editing = openRepo()
      const rootDocument = await editing.find<RootDocument>(root)
      rootDocument.change((doc) => {
        doc.recordings.splice(0, 1)
      })
      await editing.flush()

      const result = await collectOrphanedBlobs({
        repo: openRepo(),
        store: store(),
        storagePath,
        seedRoots: [root],
        now: afterGrace(),
      })

      expect(result.swept.sort()).toEqual([claim, hashes[0]].sort())
      expect(await store().has(claim)).toBe(false)
    })

    // Session records belong to the root document, not to any one recording.
    it('keeps a statement its root document owns', async () => {
      const { root } = await seedRootDocument([{ contents: 'audio' }])
      const record = await ingestStatement('{"session":1}', root)

      const result = await collectOrphanedBlobs({
        repo: openRepo(),
        store: store(),
        storagePath,
        seedRoots: [root],
        now: afterGrace(),
      })

      expect(result.swept).toEqual([])
      expect(await store().has(record)).toBe(true)
    })
  })

  describe('tapes', () => {
    /** Lists a tape and its confirmations in the root document. */
    async function listTape(
      root: AutomergeUrl,
      id: string,
      record: { tape: string; statements: string[] },
    ) {
      const editing = openRepo()
      const handle = await editing.find<RootDocument>(root)
      handle.change((doc) => {
        // Read `doc.tapes` back after creating it. The value `??=` returns is
        // the plain object, not the document's proxy, so writing through it
        // would change nothing.
        doc.tapes ??= {}
        doc.tapes[id] = record
      })
      await editing.flush()
    }

    it('counts a tape’s statements as live', async () => {
      const { root } = await seedRootDocument([{ contents: 'a take' }])
      // Stored under another document, so only the root's tape list names it.
      const tape = await ingestStatement('{"tape":1}', 'automerge:elsewhere')
      const confirmation = await ingestStatement(
        '{"confirm":1}',
        'automerge:elsewhere',
      )
      await listTape(root, 'tape-one', {
        tape,
        statements: [tape, confirmation],
      })

      const result = await collectOrphanedBlobs({
        repo: openRepo(),
        store: store(),
        storagePath,
        seedRoots: [root],
        now: afterGrace(),
      })

      // The take's audio, plus the tape and its confirmation.
      expect(result.live).toBe(3)
      expect(result.swept).toEqual([])
      expect(await store().has(tape)).toBe(true)
      expect(await store().has(confirmation)).toBe(true)
    })

    it('keeps a confirmation a peer dropped from the tape’s list', async () => {
      const { root } = await seedRootDocument([{ contents: 'a take' }])
      const tape = await ingestStatement('{"tape":1}', root)
      const confirmation = await ingestStatement('{"confirm":1}', root)
      await listTape(root, 'tape-one', { tape, statements: [tape] })

      const result = await collectOrphanedBlobs({
        repo: openRepo(),
        store: store(),
        storagePath,
        seedRoots: [root],
        now: afterGrace(),
      })

      expect(result.swept).toEqual([])
      expect(await store().has(confirmation)).toBe(true)
    })

    it('tolerates junk in the tape list, as any peer can write it', async () => {
      const { root } = await seedRootDocument([{ contents: 'a take' }])
      const tape = await ingestStatement('{"tape":1}', 'automerge:elsewhere')
      const editing = openRepo()
      const handle = await editing.find<RootDocument>(root)
      handle.change((doc) => {
        doc.tapes ??= {}
        const tapes = doc.tapes as unknown as Record<string, unknown>
        tapes['tape-one'] = { tape, statements: [tape, 7, null] }
        tapes['junk'] = 'not a record'
      })
      await editing.flush()

      const result = await collectOrphanedBlobs({
        repo: openRepo(),
        store: store(),
        storagePath,
        seedRoots: [root],
        now: afterGrace(),
      })

      expect(result.abortedReason).toBeUndefined()
      expect(result.swept).toEqual([])
      expect(await store().has(tape)).toBe(true)
    })
  })
})
