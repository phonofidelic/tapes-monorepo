import { sha256Hex, type FetchedStatement } from '@tapes-monorepo/provenance'
import {
  BlobFetchError,
  fetchBlobFromAny,
  type BlobEndpoint,
} from './blobClient'

/**
 * Fetches signed statements by address for the verifiers in the provenance
 * package, which do no fetching of their own.
 *
 * A copy kept on this device is used before any host. A statement no host could
 * serve is passed on as not fetched, which the verifiers report as "can't check
 * right now". Bytes from a host that do not hash to their address are passed on
 * too, so a verifier can fail them.
 */

/**
 * Statement bytes that hashed to their address, by address. A statement never
 * changes, so one fetched is never fetched again. Statements are a few hundred
 * bytes, so the cache is not bounded.
 */
const verifiedBytes = new Map<string, Uint8Array<ArrayBuffer>>()

export function clearStatementCache(): void {
  verifiedBytes.clear()
}

/**
 * Bytes already fetched and checked against their address, without asking any
 * host. A caller copying a statement to another host sends these, rather than
 * fetching what it has just verified all over again.
 */
export function readVerifiedStatement(
  hash: string,
): Uint8Array<ArrayBuffer> | undefined {
  return verifiedBytes.get(hash)
}

/** Looks up a statement held on this device, without asking any host. */
export type CachedStatementReader = (
  hash: string,
) => Promise<Uint8Array<ArrayBuffer> | null>

export type FetchOptions = {
  signal?: AbortSignal
  readCached?: CachedStatementReader
}

async function fetchStatement(
  endpoints: readonly BlobEndpoint[],
  hash: string,
  options: FetchOptions,
): Promise<FetchedStatement> {
  const cached = verifiedBytes.get(hash)
  if (cached) {
    return { hash, bytes: cached }
  }
  const local = await options.readCached?.(hash)
  // A damaged device copy is skipped, not failed. A host may hold good bytes.
  if (local && (await sha256Hex(local)) === hash) {
    verifiedBytes.set(hash, local)
    return { hash, bytes: local }
  }
  let bytes: Uint8Array<ArrayBuffer>
  try {
    const { blob } = await fetchBlobFromAny(endpoints, hash, {
      signal: options.signal,
    })
    bytes = new Uint8Array(await blob.arrayBuffer())
  } catch (error) {
    // Unreachable, unpaired, or a 404 from every host. None of these says the
    // statement is bad, only that it cannot be checked yet.
    if (error instanceof BlobFetchError) {
      return { hash, bytes: null }
    }
    throw error
  }
  if ((await sha256Hex(bytes)) === hash) {
    verifiedBytes.set(hash, bytes)
  }
  return { hash, bytes }
}

/**
 * Fetches each address once, in parallel. Rejects only when `signal` aborts.
 */
export async function fetchStatements(
  endpoints: readonly BlobEndpoint[],
  addresses: readonly string[],
  options: FetchOptions = {},
): Promise<FetchedStatement[]> {
  return Promise.all(
    [...new Set(addresses)].map((hash) =>
      fetchStatement(endpoints, hash, options),
    ),
  )
}
