import {
  verifyRecordingStatements,
  type RecordingProvenance,
} from '@tapes-monorepo/provenance'
import type { BlobEndpoint } from './blobClient'
import { fetchStatements, type FetchOptions } from './statementFetch'

/**
 * Asks the provenance package what a recording's signed statements prove. The
 * checks live there, and the fetching in `statementFetch.ts`.
 */

export {
  clearStatementCache,
  type CachedStatementReader,
} from './statementFetch'

/** The parts of a recording its provenance depends on. */
export type ProvenanceInput = {
  blob?: { hash: string; size: number }
  statements?: readonly string[]
}

/**
 * What a recording's statements prove about it. A recording with no blob
 * descriptor is unverified: there is no audio for a claim to bind to.
 * `readCached` is asked before any host, so a pinned recording checks offline.
 *
 * Rejects only when `signal` aborts.
 */
export async function checkRecordingProvenance(
  endpoints: readonly BlobEndpoint[],
  recording: ProvenanceInput,
  options: FetchOptions = {},
): Promise<RecordingProvenance> {
  const { blob, statements = [] } = recording
  if (!blob || statements.length === 0) {
    return { state: 'unverified' }
  }
  return verifyRecordingStatements(
    blob,
    await fetchStatements(endpoints, statements, options),
  )
}
