import {
  verifyTapeStatements,
  type TapeProvenance,
} from '@tapes-monorepo/provenance'
import type { BlobEndpoint } from './blobClient'
import { fetchStatements, type FetchOptions } from './statementFetch'
import type { TapeRecord } from './types'

/**
 * Asks the provenance package what a tape's signed statements prove: whether
 * the people credited on it have co-signed those credits.
 */

/** The parts of a tape record its provenance depends on. */
export type TapeProvenanceInput = Pick<TapeRecord, 'tape' | 'statements'>

/**
 * What a tape's statements prove about it.
 *
 * The tape statement is fetched whether or not the record still lists it among
 * its statements, because any peer can drop it from that list, and without it
 * there is no title, no running order and nothing for a confirmation to be
 * about.
 *
 * Rejects only when `signal` aborts.
 */
export async function checkTapeProvenance(
  endpoints: readonly BlobEndpoint[],
  record: TapeProvenanceInput,
  options: FetchOptions = {},
): Promise<TapeProvenance> {
  return verifyTapeStatements(
    { tape: record.tape },
    await fetchStatements(
      endpoints,
      [record.tape, ...(record.statements ?? [])],
      options,
    ),
  )
}
