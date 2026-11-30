import { describe, expect, it } from 'vitest'
import {
  exportPublicKey,
  generateSigningKeyPair,
  signStatement,
} from './signing'
import {
  checkTape,
  checkTapeConfirmation,
  createTape,
  createTapeConfirmation,
  creditedKeys,
} from './tape'
import {
  SESSION_RECORD_TYPE,
  TAPE_CONFIRMATION_TYPE,
  TAPE_TYPE,
  type TapeCredit,
} from './types'

const TAKES = ['ff'.repeat(32), 'aa'.repeat(32)]

const CREDITS: TapeCredit[] = [
  { personKey: 'key-sam', personName: 'Sam', roles: ['drums', 'vocals'] },
  { personKey: 'key-ada', personName: 'Ada', roles: ['bass'] },
]

const details = {
  title: 'Two clocks, no master',
  notes: 'Rehearsal room, one afternoon.',
  takes: TAKES,
  credits: CREDITS,
  assembledAt: new Date('2026-11-20T18:00:00.000Z'),
}

describe('createTape', () => {
  it('signs a tape with the assembler’s person key', async () => {
    const personKeyPair = await generateSigningKeyPair()

    const tape = await createTape(details, personKeyPair)

    expect(tape.payload).toEqual({
      type: TAPE_TYPE,
      title: 'Two clocks, no master',
      notes: 'Rehearsal room, one afternoon.',
      takes: TAKES,
      credits: CREDITS,
      personKey: await exportPublicKey(personKeyPair.publicKey),
      assembledAt: '2026-11-20T18:00:00.000Z',
    })
    expect(await checkTape(tape)).toEqual({ ok: true, tape })
  })

  it('keeps the caller’s take and credit order', async () => {
    // Unlike a session record, nothing about a tape is sorted: the take order
    // is the running order and the credit order is how they are printed, so
    // both are part of what the assembler signed.
    const tape = await createTape(details, await generateSigningKeyPair())

    expect(tape.payload.takes).toEqual(TAKES)
    expect(tape.payload.credits.map((credit) => credit.personName)).toEqual([
      'Sam',
      'Ada',
    ])
    expect(tape.payload.credits[0].roles).toEqual(['drums', 'vocals'])
  })

  it('does not reorder or alias the caller’s arrays', async () => {
    const takes = structuredClone(TAKES)
    const credits = structuredClone(CREDITS)

    const tape = await createTape(
      { ...details, takes, credits },
      await generateSigningKeyPair(),
    )
    takes.push('cc'.repeat(32))
    credits[0].roles.push('tambourine')

    expect(takes).toEqual([...TAKES, 'cc'.repeat(32)])
    expect(tape.payload.takes).toEqual(TAKES)
    expect(tape.payload.credits[0].roles).toEqual(['drums', 'vocals'])
  })

  it('leaves notes out when there are none', async () => {
    const tape = await createTape(
      { ...details, notes: undefined },
      await generateSigningKeyPair(),
    )

    expect('notes' in tape.payload).toBe(false)
    expect(await checkTape(tape)).toEqual({ ok: true, tape })
  })
})

describe('checkTape', () => {
  it('refuses a payload changed after signing', async () => {
    const tape = await createTape(details, await generateSigningKeyPair())

    const retitled = {
      ...tape,
      payload: { ...tape.payload, title: 'Something else' },
    }

    expect(await checkTape(retitled)).toEqual({
      ok: false,
      problem: 'bad-signature',
    })
  })

  it('refuses a reordered running order', async () => {
    const tape = await createTape(details, await generateSigningKeyPair())

    const reordered = {
      ...tape,
      payload: { ...tape.payload, takes: [...tape.payload.takes].reverse() },
    }

    expect(await checkTape(reordered)).toEqual({
      ok: false,
      problem: 'bad-signature',
    })
  })

  it('refuses another statement type', async () => {
    const keyPair = await generateSigningKeyPair()
    const record = await signStatement(
      {
        type: SESSION_RECORD_TYPE,
        sessionId: 'session-1',
        openedAt: '2026-11-20T18:00:00.000Z',
        closedAt: '2026-11-20T19:00:00.000Z',
        devices: [],
        claims: [],
        hostKey: await exportPublicKey(keyPair.publicKey),
      },
      keyPair.privateKey,
    )

    expect(await checkTape(record)).toEqual({
      ok: false,
      problem: 'malformed',
    })
  })

  it.each([
    ['no takes', { takes: [] }],
    // An empty credit list would otherwise read as co-signed by everybody,
    // there being nobody left to sign.
    ['no credits', { credits: [] }],
    ['a credit with no roles', { credits: [{ ...CREDITS[0], roles: [] }] }],
    [
      'the same person credited twice',
      {
        credits: [
          CREDITS[0],
          { ...CREDITS[0], personName: 'Samantha', roles: ['bass'] },
        ],
      },
    ],
  ])('refuses a tape with %s', async (_, overrides) => {
    const keyPair = await generateSigningKeyPair()
    const tape = await signStatement(
      {
        type: TAPE_TYPE,
        title: 'Two clocks, no master',
        takes: TAKES,
        credits: CREDITS,
        personKey: await exportPublicKey(keyPair.publicKey),
        assembledAt: '2026-11-20T18:00:00.000Z',
        ...overrides,
      },
      keyPair.privateKey,
    )

    expect(await checkTape(tape)).toEqual({ ok: false, problem: 'malformed' })
  })
})

describe('createTapeConfirmation', () => {
  it('signs a confirmation naming the tape and the signer', async () => {
    const personKeyPair = await generateSigningKeyPair()

    const confirmation = await createTapeConfirmation(
      { tape: 'bb'.repeat(32), confirmedAt: new Date('2026-11-21T09:00:00Z') },
      personKeyPair,
    )

    expect(confirmation.payload).toEqual({
      type: TAPE_CONFIRMATION_TYPE,
      tape: 'bb'.repeat(32),
      personKey: await exportPublicKey(personKeyPair.publicKey),
      confirmedAt: '2026-11-21T09:00:00.000Z',
    })
    expect(await checkTapeConfirmation(confirmation)).toEqual({
      ok: true,
      confirmation,
    })
  })

  it('refuses a confirmation pointed at another tape after signing', async () => {
    const confirmation = await createTapeConfirmation(
      { tape: 'bb'.repeat(32) },
      await generateSigningKeyPair(),
    )

    const moved = {
      ...confirmation,
      payload: { ...confirmation.payload, tape: 'cc'.repeat(32) },
    }

    expect(await checkTapeConfirmation(moved)).toEqual({
      ok: false,
      problem: 'bad-signature',
    })
  })

  it('refuses a tape statement', async () => {
    const tape = await createTape(details, await generateSigningKeyPair())

    expect(await checkTapeConfirmation(tape)).toEqual({
      ok: false,
      problem: 'malformed',
    })
  })
})

describe('creditedKeys', () => {
  it('lists the credited person keys in printed order', async () => {
    const tape = await createTape(details, await generateSigningKeyPair())

    expect(creditedKeys(tape.payload)).toEqual(['key-sam', 'key-ada'])
  })
})
