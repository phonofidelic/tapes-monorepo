import { describe, expect, it } from 'vitest'
import { canonicalJson } from './canonicalJson'
import { sha256Hex } from './encoding'
import type { FetchedStatement } from './recordingProvenance'
import {
  exportPublicKey,
  generateSigningKeyPair,
  signStatement,
  statementAddress,
  statementBytes,
} from './signing'
import { createTape, createTapeConfirmation } from './tape'
import { verifyTapeStatements } from './tapeProvenance'
import type { Signed, TapeCredit } from './types'

const samKeys = await generateSigningKeyPair()
const adaKeys = await generateSigningKeyPair()
const strangerKeys = await generateSigningKeyPair()
const sam = await exportPublicKey(samKeys.publicKey)
const ada = await exportPublicKey(adaKeys.publicKey)

const TAKES = ['ff'.repeat(32), 'aa'.repeat(32)]

const credits = (...people: TapeCredit[]) => people

const samCredit: TapeCredit = {
  personKey: sam,
  personName: 'Sam',
  roles: ['drums'],
}
const adaCredit: TapeCredit = {
  personKey: ada,
  personName: 'Ada',
  roles: ['bass', 'vocals'],
}

/** A tape Sam assembled, crediting whoever is passed in. */
function tapeBy(
  keys: CryptoKeyPair,
  people: TapeCredit[] = credits(samCredit, adaCredit),
) {
  return createTape(
    {
      title: 'Two clocks, no master',
      notes: 'Rehearsal room, one afternoon.',
      takes: TAKES,
      credits: people,
      assembledAt: new Date('2026-11-20T18:00:00.000Z'),
    },
    keys,
  )
}

async function confirmationFor(
  tape: Signed<unknown>,
  keys: CryptoKeyPair,
  confirmedAt = '2026-11-21T09:00:00.000Z',
) {
  return createTapeConfirmation(
    { tape: await statementAddress(tape), confirmedAt: new Date(confirmedAt) },
    keys,
  )
}

async function fetched(signed: Signed<unknown>): Promise<FetchedStatement> {
  return { hash: await statementAddress(signed), bytes: statementBytes(signed) }
}

/** Verifies against `tape` as the anchor, which is always listed first. */
const verify = async (
  tape: Signed<unknown>,
  ...rest: (Signed<unknown> | Promise<Signed<unknown>>)[]
) =>
  verifyTapeStatements({ tape: await statementAddress(tape) }, [
    await fetched(tape),
    ...(await Promise.all(rest.map(async (signed) => fetched(await signed)))),
  ])

const VERIFIED_TAPE = {
  title: 'Two clocks, no master',
  notes: 'Rehearsal room, one afternoon.',
  takes: TAKES,
  assembledAt: '2026-11-20T18:00:00.000Z',
}

describe('verifyTapeStatements', () => {
  it('is confirmed once every credited person has co-signed', async () => {
    const tape = await tapeBy(samKeys)

    expect(await verify(tape, confirmationFor(tape, adaKeys))).toEqual({
      state: 'confirmed',
      tape: { ...VERIFIED_TAPE, assemblerKey: sam },
      credits: [
        // Sam assembled and signed the tape, which is their confirmation.
        { ...samCredit, confirmedAt: '2026-11-20T18:00:00.000Z' },
        { ...adaCredit, confirmedAt: '2026-11-21T09:00:00.000Z' },
      ],
      assemblerCredited: true,
      failures: [],
      missing: [],
    })
  })

  it('counts the assembler’s signature on the tape as their confirmation', async () => {
    const tape = await tapeBy(samKeys, credits(samCredit))

    expect(await verify(tape)).toMatchObject({
      state: 'confirmed',
      assemblerCredited: true,
      credits: [{ personName: 'Sam', confirmedAt: '2026-11-20T18:00:00.000Z' }],
    })
  })

  it('is awaiting while a credited person has not confirmed', async () => {
    const tape = await tapeBy(samKeys)

    const result = await verify(tape)

    expect(result.state).toBe('awaiting')
    expect(result.credits).toEqual([
      { ...samCredit, confirmedAt: '2026-11-20T18:00:00.000Z' },
      adaCredit,
    ])
  })

  it('confirms nothing for an assembler who is not credited', async () => {
    const tape = await tapeBy(strangerKeys)

    const result = await verify(tape)

    expect(result).toMatchObject({
      state: 'awaiting',
      assemblerCredited: false,
    })
    expect(result.credits).toEqual([samCredit, adaCredit])
  })

  it('takes the earliest of two confirmations from one person', async () => {
    // A peer can drop an address from the document, so a person signing again
    // is ordinary, not tampering.
    const tape = await tapeBy(samKeys, credits(adaCredit))
    const again = confirmationFor(tape, adaKeys, '2026-11-25T09:00:00.000Z')
    const first = confirmationFor(tape, adaKeys, '2026-11-21T09:00:00.000Z')

    expect(await verify(tape, again, first)).toMatchObject({
      state: 'confirmed',
      failures: [],
      credits: [{ personName: 'Ada', confirmedAt: '2026-11-21T09:00:00.000Z' }],
    })
  })

  it('counts a repeated address once', async () => {
    const tape = await tapeBy(samKeys)
    const confirmation = await confirmationFor(tape, adaKeys)

    expect(await verify(tape, confirmation, confirmation, tape)).toMatchObject({
      state: 'confirmed',
      failures: [],
    })
  })

  it('skips a statement type it does not know', async () => {
    const tape = await tapeBy(samKeys, credits(samCredit))
    const future = await signStatement(
      { type: 'tapes/something@1', note: 'from a later version' },
      samKeys.privateKey,
    )

    expect(await verify(tape, future)).toMatchObject({
      state: 'confirmed',
      failures: [],
    })
  })

  describe('failures', () => {
    it('fails a confirmation for another tape’s address', async () => {
      const tape = await tapeBy(samKeys)
      const other = await tapeBy(samKeys, credits(adaCredit))
      const strayed = await confirmationFor(other, adaKeys)

      const result = await verify(tape, strayed)

      expect(result.state).toBe('failed')
      expect(result.failures).toEqual([
        {
          hash: await statementAddress(strayed),
          problem: 'confirms-another-tape',
        },
      ])
      // The tape is still readable, which is the point of showing it at all.
      expect(result.tape).toMatchObject({ title: 'Two clocks, no master' })
    })

    it('fails a confirmation from someone who is not credited', async () => {
      const tape = await tapeBy(samKeys)
      const uninvited = await confirmationFor(tape, strangerKeys)

      const result = await verify(tape, uninvited)

      expect(result.failures).toEqual([
        { hash: await statementAddress(uninvited), problem: 'not-credited' },
      ])
      expect(result.state).toBe('failed')
    })

    it('fails a second tape statement that is not the anchor', async () => {
      const tape = await tapeBy(samKeys)
      const older = await tapeBy(samKeys, credits(samCredit))

      const result = await verify(tape, older)

      expect(result.failures).toEqual([
        { hash: await statementAddress(older), problem: 'tape-not-anchored' },
      ])
      expect(result.tape).toMatchObject({ title: 'Two clocks, no master' })
    })

    it('fails a confirmation whose signature does not verify', async () => {
      const tape = await tapeBy(samKeys)
      const confirmation = await confirmationFor(tape, adaKeys)
      const tampered = {
        ...confirmation,
        payload: { ...confirmation.payload, personKey: sam },
      }

      const result = await verifyTapeStatements(
        { tape: await statementAddress(tape) },
        [await fetched(tape), await fetched(tampered)],
      )

      expect(result.failures).toEqual([
        { hash: await statementAddress(tampered), problem: 'bad-signature' },
      ])
    })

    it('fails bytes that do not hash to their listed address', async () => {
      const tape = await tapeBy(samKeys)
      const confirmation = await confirmationFor(tape, adaKeys)

      const result = await verifyTapeStatements(
        { tape: await statementAddress(tape) },
        [
          await fetched(tape),
          { hash: 'cd'.repeat(32), bytes: statementBytes(confirmation) },
        ],
      )

      expect(result.failures).toEqual([
        { hash: 'cd'.repeat(32), problem: 'address-mismatch' },
      ])
    })

    it('fails bytes that are not the statement’s canonical form', async () => {
      const tape = await tapeBy(samKeys)
      const confirmation = await confirmationFor(tape, adaKeys)
      const pretty = new TextEncoder().encode(
        JSON.stringify(confirmation, null, 2),
      )

      const result = await verifyTapeStatements(
        { tape: await statementAddress(tape) },
        [await fetched(tape), { hash: await sha256Hex(pretty), bytes: pretty }],
      )

      expect(result.failures).toEqual([
        { hash: await sha256Hex(pretty), problem: 'not-canonical' },
      ])
    })

    it('fails when the anchor itself did not pass', async () => {
      const tape = await tapeBy(samKeys)
      const retitled = {
        ...tape,
        payload: { ...tape.payload, title: 'Renamed by a peer' },
      }
      const bytes = new TextEncoder().encode(canonicalJson(retitled))

      const result = await verifyTapeStatements(
        { tape: await sha256Hex(bytes) },
        [{ hash: await sha256Hex(bytes), bytes }],
      )

      expect(result).toMatchObject({
        state: 'failed',
        credits: [],
        assemblerCredited: false,
        failures: [{ problem: 'bad-signature' }],
      })
      expect(result.tape).toBeUndefined()
    })
  })

  describe('statements no host could serve', () => {
    it('is unavailable when the tape statement itself is missing', async () => {
      const tape = await tapeBy(samKeys)
      const address = await statementAddress(tape)

      expect(
        await verifyTapeStatements({ tape: address }, [
          { hash: address, bytes: null },
        ]),
      ).toEqual({
        state: 'unavailable',
        tape: undefined,
        credits: [],
        assemblerCredited: false,
        failures: [],
        missing: [address],
      })
    })

    it('is unavailable when the tape statement was never fetched', async () => {
      const tape = await tapeBy(samKeys)
      const address = await statementAddress(tape)

      expect(await verifyTapeStatements({ tape: address }, [])).toMatchObject({
        state: 'unavailable',
        missing: [address],
      })
    })

    it('keeps the tape when only a confirmation is unreachable', async () => {
      // One person's host being asleep must not hide the title and the running
      // order from everybody else.
      const tape = await tapeBy(samKeys)
      const confirmation = await confirmationFor(tape, adaKeys)
      const address = await statementAddress(confirmation)

      const result = await verifyTapeStatements(
        { tape: await statementAddress(tape) },
        [await fetched(tape), { hash: address, bytes: null }],
      )

      expect(result).toMatchObject({
        state: 'awaiting',
        tape: { title: 'Two clocks, no master' },
        missing: [address],
        failures: [],
      })
      expect(result.credits).toEqual([
        { ...samCredit, confirmedAt: '2026-11-20T18:00:00.000Z' },
        adaCredit,
      ])
    })
  })

  it('never compares the confirmer’s clock with the assembler’s', async () => {
    // Both are unverified device clocks, so a confirmation dated before the
    // tape still confirms it.
    const tape = await tapeBy(samKeys, credits(adaCredit))
    const backdated = confirmationFor(tape, adaKeys, '2020-01-01T00:00:00.000Z')

    expect(await verify(tape, backdated)).toMatchObject({
      state: 'confirmed',
      failures: [],
      credits: [{ personName: 'Ada', confirmedAt: '2020-01-01T00:00:00.000Z' }],
    })
  })
})
