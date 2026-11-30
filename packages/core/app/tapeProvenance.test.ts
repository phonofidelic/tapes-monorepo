import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTape,
  createTapeConfirmation,
  exportPublicKey,
  generateSigningKeyPair,
  statementAddress,
  statementBytes,
  type Signed,
} from '@tapes-monorepo/provenance'
import { clearStatementCache } from './statementFetch'
import { checkTapeProvenance } from './tapeProvenance'

const LOCAL = { baseUrl: 'http://127.0.0.1:9001', token: 'host', local: true }
const REMOTE = { baseUrl: 'https://sync.example.com', token: 'pair-token' }

const samKeys = await generateSigningKeyPair()
const adaKeys = await generateSigningKeyPair()
const sam = await exportPublicKey(samKeys.publicKey)
const ada = await exportPublicKey(adaKeys.publicKey)

const tape = await createTape(
  {
    title: 'Two clocks, no master',
    takes: ['ff'.repeat(32)],
    credits: [
      { personKey: sam, personName: 'Sam', roles: ['drums'] },
      { personKey: ada, personName: 'Ada', roles: ['bass'] },
    ],
    assembledAt: new Date('2026-11-20T18:00:00.000Z'),
  },
  samKeys,
)
const tapeHash = await statementAddress(tape)
const confirmation = await createTapeConfirmation(
  { tape: tapeHash, confirmedAt: new Date('2026-11-21T09:00:00.000Z') },
  adaKeys,
)
const confirmationHash = await statementAddress(confirmation)

type Answer = Signed<unknown> | number | 'offline' | string

/** As in `recordingProvenance.test.ts`: answers by host and hash. */
function stubHosts(answers: Record<string, Record<string, Answer>>) {
  const fetchMock = vi.fn((url: string) => {
    const host = Object.keys(answers).find((base) => url.startsWith(base))
    const answer = host && answers[host][url.split('/blobs/')[1]]
    if (answer === 'offline') {
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    if (answer === undefined || answer === '' || typeof answer === 'number') {
      return Promise.resolve(
        new Response(null, { status: (answer as number) || 404 }),
      )
    }
    const body =
      typeof answer === 'string' ? answer : statementBytes(answer).slice()
    return Promise.resolve(new Response(body, { status: 200 }))
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => clearStatementCache())

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('checkTapeProvenance', () => {
  it('is confirmed when every credited person’s statement is served', async () => {
    stubHosts({
      [LOCAL.baseUrl]: {
        [tapeHash]: tape,
        [confirmationHash]: confirmation,
      },
    })

    expect(
      await checkTapeProvenance([LOCAL], {
        tape: tapeHash,
        statements: [tapeHash, confirmationHash],
      }),
    ).toMatchObject({
      state: 'confirmed',
      tape: { title: 'Two clocks, no master' },
    })
  })

  it('asks the next host when the first does not hold a statement', async () => {
    stubHosts({
      [LOCAL.baseUrl]: { [tapeHash]: tape },
      [REMOTE.baseUrl]: { [confirmationHash]: confirmation },
    })

    expect(
      await checkTapeProvenance([LOCAL, REMOTE], {
        tape: tapeHash,
        statements: [tapeHash, confirmationHash],
      }),
    ).toMatchObject({ state: 'confirmed' })
  })

  it('fetches the tape statement a peer dropped from the list', async () => {
    // Without it there is no title, no running order and nothing for a
    // confirmation to be about, so the list alone cannot be trusted.
    stubHosts({
      [LOCAL.baseUrl]: {
        [tapeHash]: tape,
        [confirmationHash]: confirmation,
      },
    })

    expect(
      await checkTapeProvenance([LOCAL], {
        tape: tapeHash,
        statements: [confirmationHash],
      }),
    ).toMatchObject({
      state: 'confirmed',
      tape: { title: 'Two clocks, no master' },
    })
  })

  it('is awaiting when a confirmation is listed but unlisted people have not signed', async () => {
    stubHosts({ [LOCAL.baseUrl]: { [tapeHash]: tape } })

    const result = await checkTapeProvenance([LOCAL], {
      tape: tapeHash,
      statements: [tapeHash],
    })

    expect(result.state).toBe('awaiting')
    expect(result.credits.map((credit) => credit.confirmedAt)).toEqual([
      '2026-11-20T18:00:00.000Z',
      undefined,
    ])
  })

  it('keeps the tape when a confirmation cannot be fetched', async () => {
    stubHosts({
      [LOCAL.baseUrl]: { [tapeHash]: tape, [confirmationHash]: 'offline' },
    })

    expect(
      await checkTapeProvenance([LOCAL], {
        tape: tapeHash,
        statements: [tapeHash, confirmationHash],
      }),
    ).toMatchObject({
      state: 'awaiting',
      tape: { title: 'Two clocks, no master' },
      missing: [confirmationHash],
    })
  })

  it('is unavailable when no host holds the tape statement', async () => {
    stubHosts({ [LOCAL.baseUrl]: {}, [REMOTE.baseUrl]: {} })

    expect(
      await checkTapeProvenance([LOCAL, REMOTE], {
        tape: tapeHash,
        statements: [tapeHash],
      }),
    ).toMatchObject({ state: 'unavailable', missing: [tapeHash] })
  })

  it('fetches each statement once, however often it is listed', async () => {
    const fetchMock = stubHosts({
      [LOCAL.baseUrl]: {
        [tapeHash]: tape,
        [confirmationHash]: confirmation,
      },
    })

    await checkTapeProvenance([LOCAL], {
      tape: tapeHash,
      statements: [tapeHash, tapeHash, confirmationHash, confirmationHash],
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('reuses bytes it has already checked', async () => {
    const fetchMock = stubHosts({
      [LOCAL.baseUrl]: {
        [tapeHash]: tape,
        [confirmationHash]: confirmation,
      },
    })
    const record = { tape: tapeHash, statements: [tapeHash, confirmationHash] }

    await checkTapeProvenance([LOCAL], record)
    await checkTapeProvenance([LOCAL], record)

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
