import { useEffect, useState } from 'react'
import type { RosterPerson } from '@tapes-monorepo/sync-protocol'
import type { BlobEndpoint } from '@/blobClient'
import { fetchRoster } from '@/rosterClient'

/**
 * Everyone the host knows, for picking who to credit on a tape.
 *
 * The names are the host's roster names, which nobody signed and which differ
 * from host to host. That is why a credit carries the name: signing the tape,
 * and confirming it, is what puts a name behind a person key.
 *
 * Empty until the host answers, when there is no host to ask, and when the read
 * failed. A list is returned only for the host it was read from.
 */

const EMPTY: RosterPerson[] = []

export function useRoster(endpoint: BlobEndpoint | undefined): RosterPerson[] {
  const [held, setHeld] = useState<{ key: string; people: RosterPerson[] }>()
  const key = endpoint?.baseUrl ?? ''

  useEffect(() => {
    if (!endpoint) {
      return
    }
    let current = true
    fetchRoster(endpoint).then(
      (people) => current && setHeld({ key, people }),
      (error: unknown) =>
        console.warn('Could not read the host roster:', error),
    )
    return () => {
      current = false
    }
  }, [endpoint, key])

  return held?.key === key ? held.people : EMPTY
}
