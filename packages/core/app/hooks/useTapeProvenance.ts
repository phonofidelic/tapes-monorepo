import { useEffect, useState } from 'react'
import type { TapeProvenance } from '@tapes-monorepo/provenance'
import { useBlobEndpoints } from '@/context/BlobContext'
import { usePinnedStatementReader } from '@/context/PinContext'
import { checkTapeProvenance, type TapeProvenanceInput } from '@/tapeProvenance'

/**
 * What a tape's signed statements prove, for the Library to show: its title and
 * running order, and which credits have been co-signed.
 *
 * It checks again whenever the record's statements or the hosts change. A
 * result is shown only for the record it was computed for.
 */

export type TapeProvenanceState = TapeProvenance | { state: 'checking' }

const CHECKING: TapeProvenanceState = { state: 'checking' }

/** The last result, and the input it answered. */
type Held = { key: string; provenance: TapeProvenance }

export function useTapeProvenance(
  record: TapeProvenanceInput,
): TapeProvenanceState {
  const endpoints = useBlobEndpoints()
  const readCached = usePinnedStatementReader()
  // Automerge hands out new objects on every change, so compare by content.
  const key = JSON.stringify({
    tape: record.tape,
    statements: record.statements,
  })
  const [held, setHeld] = useState<Held>()

  useEffect(() => {
    const controller = new AbortController()
    checkTapeProvenance(endpoints, JSON.parse(key) as TapeProvenanceInput, {
      signal: controller.signal,
      readCached,
    }).then(
      (provenance) => setHeld({ key, provenance }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          console.error('Could not check a tape’s credits:', error)
        }
      },
    )
    return () => controller.abort()
  }, [endpoints, key, readCached])

  return held?.key === key ? held.provenance : CHECKING
}
