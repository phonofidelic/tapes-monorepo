import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomergeUrl, DocHandle } from '@automerge/automerge-repo'
import {
  createTape,
  createTapeConfirmation,
  exportPublicKey,
  generateSigningKeyPair,
  statementAddress,
  statementBytes,
  type Signed,
  type TapeCredit,
} from '@tapes-monorepo/provenance'
import type { AppContextValue } from './context/AppContext'
import { clearStatementCache, fetchStatements } from './statementFetch'
import {
  assembleTape,
  confirmTapeCredits,
  reassembleTape,
  requestTapeChanges,
  TapeError,
} from './tapes'
import type { RootDocument } from './types'

/**
 * Core never holds the person key: the worker signs. So these tests stub
 * `personKey`'s two signing calls with statements signed here, and check what
 * this module does with them — which hosts it sends them to, in what order,
 * and what it writes into the document.
 */

const LOCAL = { baseUrl: 'http://127.0.0.1:9001', token: 'host', local: true }
const REMOTE = { baseUrl: 'https://sync.example.com', token: 'pair-token' }
const DOC_URL = 'automerge:root' as AutomergeUrl

const mocks = vi.hoisted(() => ({
  signTape: vi.fn<(...args: unknown[]) => Promise<string>>(),
  signTapeConfirmation: vi.fn<(...args: unknown[]) => Promise<string>>(),
}))

vi.mock('./personKey', () => ({
  signTape: mocks.signTape,
  signTapeConfirmation: mocks.signTapeConfirmation,
}))

const samKeys = await generateSigningKeyPair()
const adaKeys = await generateSigningKeyPair()
const sam = await exportPublicKey(samKeys.publicKey)
const ada = await exportPublicKey(adaKeys.publicKey)

const credits: TapeCredit[] = [
  { personKey: sam, personName: 'Sam', roles: ['drums'] },
  { personKey: ada, personName: 'Ada', roles: ['bass'] },
]

const draft = {
  title: 'Two clocks, no master',
  takes: ['ff'.repeat(32)],
  credits,
}

async function signedTape(title = draft.title) {
  const tape = await createTape(
    { ...draft, title, assembledAt: new Date('2026-11-20T18:00:00.000Z') },
    samKeys,
  )
  return { tape, address: await statementAddress(tape) }
}

/** As the worker hands a statement back to the page. */
const encoded = (signed: Signed<unknown>) =>
  btoa(String.fromCharCode(...statementBytes(signed)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

/** A stand-in for an Automerge handle over one root document. */
function stubHandle(doc: RootDocument) {
  const handle = {
    doc: () => doc,
    change: (mutate: (doc: RootDocument) => void) => mutate(doc),
  } as unknown as DocHandle<RootDocument>
  return { handle, doc }
}

type Posted = { host: string; body: string }

/**
 * Serves `held` statements on GET and records every POST. A host named in
 * `statuses` answers uploads with that status instead of 201; 422 is how a host
 * says it will not keep a statement.
 */
function stubHosts(
  options: {
    statuses?: Record<string, number>
    held?: Record<string, Signed<unknown>>
  } = {},
) {
  const { statuses = {}, held = {} } = options
  const posted: Posted[] = []
  const deleted: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET') {
        const hash = url.split('/blobs/')[1]
        const statement = hash && held[hash]
        return statement
          ? new Response(statementBytes(statement).slice(), { status: 200 })
          : new Response(null, { status: 404 })
      }
      if (method === 'DELETE') {
        deleted.push(url)
        return new Response(null, { status: 204 })
      }
      const host = Object.keys(statuses).find((base) => url.startsWith(base))
      const status = (host === undefined ? undefined : statuses[host]) ?? 201
      posted.push({
        host: url.split('/blobs')[0],
        body:
          init?.body instanceof Blob
            ? await init.body.text()
            : await new Response(init?.body as BodyInit).text(),
      })
      if (status >= 400) {
        return new Response(JSON.stringify({ problem: 'claim-missing' }), {
          status,
        })
      }
      return new Response(
        JSON.stringify({
          hash: 'unused',
          size: 1,
          mimeType: 'application/json',
          ext: '.json',
          deduped: false,
        }),
        { status, headers: { 'Content-Type': 'application/json' } },
      )
    }),
  )
  return { posted, deleted }
}

const context = {} as AppContextValue

beforeEach(() => {
  clearStatementCache()
  mocks.signTape.mockReset()
  mocks.signTapeConfirmation.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('assembleTape', () => {
  it('signs the tape, sends it to every host and lists it', async () => {
    const { tape, address } = await signedTape()
    mocks.signTape.mockResolvedValue(encoded(tape))
    const { posted } = stubHosts()
    const { handle, doc } = stubHandle({ recordings: [], tapes: {} })

    const result = await assembleTape(context, handle, {
      endpoints: [LOCAL, REMOTE],
      docUrl: DOC_URL,
      draft,
    })

    expect(result.tape).toBe(address)
    expect(posted.map(({ host }) => host).sort()).toEqual(
      [LOCAL.baseUrl, REMOTE.baseUrl].sort(),
    )
    expect(doc.tapes?.[result.id]).toEqual({
      tape: address,
      statements: [address],
    })
  })

  it('creates the tapes map on a document made before tapes existed', async () => {
    const { tape, address } = await signedTape()
    mocks.signTape.mockResolvedValue(encoded(tape))
    stubHosts()
    const { handle, doc } = stubHandle({ recordings: [] })

    const { id } = await assembleTape(context, handle, {
      endpoints: [LOCAL],
      docUrl: DOC_URL,
      draft,
    })

    expect(doc.tapes?.[id]?.tape).toBe(address)
  })

  it('lists the tape when one host takes it and another refuses', async () => {
    // A host holding none of the takes answers 422. That is its answer, not a
    // fault, so one willing host is enough.
    const { tape, address } = await signedTape()
    mocks.signTape.mockResolvedValue(encoded(tape))
    stubHosts({ statuses: { [REMOTE.baseUrl]: 422 } })
    const { handle, doc } = stubHandle({ recordings: [], tapes: {} })

    const { id } = await assembleTape(context, handle, {
      endpoints: [LOCAL, REMOTE],
      docUrl: DOC_URL,
      draft,
    })

    expect(doc.tapes?.[id]?.tape).toBe(address)
  })

  it('lists nothing when no host would keep the tape', async () => {
    // A record naming a statement nobody serves would read as "can't check
    // right now" to every peer, for ever, with no way to retry.
    const { tape } = await signedTape()
    mocks.signTape.mockResolvedValue(encoded(tape))
    stubHosts({ statuses: { [LOCAL.baseUrl]: 422 } })
    const { handle, doc } = stubHandle({ recordings: [], tapes: {} })

    await expect(
      assembleTape(context, handle, {
        endpoints: [LOCAL],
        docUrl: DOC_URL,
        draft,
      }),
    ).rejects.toThrow(TapeError)
    expect(doc.tapes).toEqual({})
  })

  it('lists nothing when the device is paired with no host', async () => {
    const { tape } = await signedTape()
    mocks.signTape.mockResolvedValue(encoded(tape))
    const { handle, doc } = stubHandle({ recordings: [], tapes: {} })

    await expect(
      assembleTape(context, handle, {
        endpoints: [],
        docUrl: DOC_URL,
        draft,
      }),
    ).rejects.toMatchObject({ problem: 'no-host' })
    expect(doc.tapes).toEqual({})
  })
})

describe('reassembleTape', () => {
  it('replaces the statement, drops the confirmations and releases the old bytes', async () => {
    const first = await signedTape()
    const second = await signedTape('Three clocks')
    const oldConfirmation = await statementAddress(
      await createTapeConfirmation({ tape: first.address }, adaKeys),
    )
    mocks.signTape.mockResolvedValue(encoded(second.tape))
    const { deleted } = stubHosts()
    const { handle, doc } = stubHandle({
      recordings: [],
      tapes: {
        'tape-one': {
          tape: first.address,
          statements: [first.address, oldConfirmation],
          changesRequested: [
            { personKey: ada, requestedAt: '2026-11-21T09:00:00.000Z' },
          ],
        },
      },
    })

    const result = await reassembleTape(context, handle, {
      endpoints: [LOCAL],
      docUrl: DOC_URL,
      id: 'tape-one',
      draft: { ...draft, title: 'Three clocks' },
    })

    // The new address is what drops the old confirmations: they confirm bytes
    // nothing points at any more.
    expect(result).toEqual({ id: 'tape-one', tape: second.address })
    expect(doc.tapes?.['tape-one']).toEqual({
      tape: second.address,
      statements: [second.address],
    })
    expect(deleted.some((url) => url.includes(first.address))).toBe(true)
    expect(deleted.some((url) => url.includes(oldConfirmation))).toBe(true)
  })
})

describe('confirmTapeCredits', () => {
  it('sends the tape before the confirmation and lists it', async () => {
    // A host refuses a confirmation until it holds the tape it names, and the
    // confirmer's hosts need not be the ones the assembler uploaded to.
    const { tape, address } = await signedTape()
    const confirmation = await createTapeConfirmation(
      { tape: address },
      adaKeys,
    )
    const confirmationAddress = await statementAddress(confirmation)
    mocks.signTapeConfirmation.mockResolvedValue(encoded(confirmation))
    const { posted } = stubHosts({ held: { [address]: tape } })
    // The verifier fetched the tape before the UI offered to confirm it.
    await fetchStatements([LOCAL], [address])
    const { handle, doc } = stubHandle({
      recordings: [],
      tapes: { 'tape-one': { tape: address, statements: [address] } },
    })

    const result = await confirmTapeCredits(context, handle, {
      endpoints: [LOCAL],
      docUrl: DOC_URL,
      id: 'tape-one',
      tape: address,
    })

    expect(result.confirmation).toBe(confirmationAddress)
    expect(posted.map(({ body }) => JSON.parse(body).payload.type)).toEqual([
      'tapes/tape@1',
      'tapes/tape-confirm@1',
    ])
    expect(doc.tapes?.['tape-one']?.statements).toEqual([
      address,
      confirmationAddress,
    ])
  })

  it('sends the confirmation alone when the tape’s bytes are not in hand', async () => {
    const { address } = await signedTape()
    const confirmation = await createTapeConfirmation(
      { tape: address },
      adaKeys,
    )
    mocks.signTapeConfirmation.mockResolvedValue(encoded(confirmation))
    const { posted } = stubHosts()
    const { handle } = stubHandle({
      recordings: [],
      tapes: { 'tape-one': { tape: address, statements: [address] } },
    })

    await confirmTapeCredits(context, handle, {
      endpoints: [LOCAL],
      docUrl: DOC_URL,
      id: 'tape-one',
      tape: address,
    })

    expect(posted.map(({ body }) => JSON.parse(body).payload.type)).toEqual([
      'tapes/tape-confirm@1',
    ])
  })

  it('does not list the same confirmation twice', async () => {
    const { tape, address } = await signedTape()
    const confirmation = await createTapeConfirmation(
      { tape: address },
      adaKeys,
    )
    const confirmationAddress = await statementAddress(confirmation)
    mocks.signTapeConfirmation.mockResolvedValue(encoded(confirmation))
    stubHosts({ held: { [address]: tape } })
    const { handle, doc } = stubHandle({
      recordings: [],
      tapes: {
        'tape-one': {
          tape: address,
          statements: [address, confirmationAddress],
        },
      },
    })

    await confirmTapeCredits(context, handle, {
      endpoints: [LOCAL],
      docUrl: DOC_URL,
      id: 'tape-one',
      tape: address,
    })

    expect(doc.tapes?.['tape-one']?.statements).toEqual([
      address,
      confirmationAddress,
    ])
  })
})

describe('requestTapeChanges', () => {
  it('records an unsigned request, and replaces that person’s earlier one', () => {
    const { handle, doc } = stubHandle({
      recordings: [],
      tapes: { 'tape-one': { tape: 'aa'.repeat(32), statements: [] } },
    })

    requestTapeChanges(handle, {
      id: 'tape-one',
      personKey: ada,
      note: 'My name is spelled Ada.',
    })
    requestTapeChanges(handle, { id: 'tape-one', personKey: ada })

    const asked = doc.tapes?.['tape-one']?.changesRequested
    expect(asked).toHaveLength(1)
    expect(asked?.[0]).toMatchObject({ personKey: ada })
    expect(asked?.[0].note).toBeUndefined()
  })

  it('ignores a tape that is no longer in the document', () => {
    const { handle, doc } = stubHandle({ recordings: [], tapes: {} })

    requestTapeChanges(handle, { id: 'gone', personKey: ada })

    expect(doc.tapes).toEqual({})
  })
})
