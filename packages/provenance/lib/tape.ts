/**
 * A tape: the takes a band releases together, in order, with credits for who
 * played on it. The assembler signs it with their person key, and each credited
 * person co-signs with a confirmation of their own.
 *
 * A confirmation names only the tape's address. That is enough because an
 * address is the sha-256 of the whole signed tape, signature included, so
 * address equality is byte equality. Confirming the address therefore stands
 * behind the title, the notes, the running order and every name printed on it.
 * Edit any of those and the address changes, so earlier confirmations no longer
 * apply.
 *
 * Nothing here is sorted, unlike a session record. A host and a reader both
 * derive the bytes of a session from their own view of it, so those have to
 * sort; nobody re-derives a tape. Its take order is the running order and its
 * credit order is how the credits are printed, and the assembler signed both.
 */

import { exportPublicKey, signStatement, verifyStatement } from './signing'
import {
  TAPE_CONFIRMATION_TYPE,
  TAPE_TYPE,
  type Signed,
  type Tape,
  type TapeConfirmation,
  type TapeCredit,
} from './types'

export async function createTape(
  details: {
    title: string
    notes?: string
    takes: string[]
    credits: TapeCredit[]
    assembledAt?: Date
  },
  personKeyPair: CryptoKeyPair,
): Promise<Signed<Tape>> {
  return signStatement(
    {
      type: TAPE_TYPE,
      title: details.title,
      ...(details.notes !== undefined && { notes: details.notes }),
      takes: [...details.takes],
      credits: details.credits.map((credit) => ({
        ...credit,
        roles: [...credit.roles],
      })),
      personKey: await exportPublicKey(personKeyPair.publicKey),
      assembledAt: (details.assembledAt ?? new Date()).toISOString(),
    },
    personKeyPair.privateKey,
  )
}

/** Why a tape did not verify. */
export type TapeProblem = 'malformed' | 'bad-signature'

export type TapeCheck =
  { ok: true; tape: Signed<Tape> } | { ok: false; problem: TapeProblem }

/**
 * Checks a tape's shape and that it verifies against the person key it names.
 * As with a session record, that proves some key signed it, not whose key.
 *
 * A tape with no takes or no credits is malformed rather than empty. An empty
 * credit list would otherwise read as co-signed by everyone, there being nobody
 * left to sign.
 */
export async function checkTape(signed: Signed<unknown>): Promise<TapeCheck> {
  const { payload } = signed
  if (!isTape(payload)) {
    return { ok: false, problem: 'malformed' }
  }
  if (!(await verifyStatement(signed, payload.personKey))) {
    return { ok: false, problem: 'bad-signature' }
  }
  return { ok: true, tape: { payload, signature: signed.signature } }
}

function isTape(payload: unknown): payload is Tape {
  const tape = payload as Partial<Tape> | null
  return (
    typeof tape === 'object' &&
    tape !== null &&
    tape.type === TAPE_TYPE &&
    typeof tape.title === 'string' &&
    (tape.notes === undefined || typeof tape.notes === 'string') &&
    typeof tape.personKey === 'string' &&
    typeof tape.assembledAt === 'string' &&
    Array.isArray(tape.takes) &&
    tape.takes.length > 0 &&
    tape.takes.every((take) => typeof take === 'string') &&
    Array.isArray(tape.credits) &&
    tape.credits.length > 0 &&
    tape.credits.every(isTapeCredit) &&
    // One credit per person, so a tape's credited keys are its set of
    // confirmers with no further working out, and no person can appear twice
    // under two spellings of their name.
    new Set(tape.credits.map((credit) => credit.personKey)).size ===
      tape.credits.length
  )
}

function isTapeCredit(value: unknown): value is TapeCredit {
  const credit = value as Partial<TapeCredit> | null
  return (
    typeof credit === 'object' &&
    credit !== null &&
    typeof credit.personKey === 'string' &&
    typeof credit.personName === 'string' &&
    Array.isArray(credit.roles) &&
    credit.roles.length > 0 &&
    credit.roles.every((role) => typeof role === 'string')
  )
}

export async function createTapeConfirmation(
  details: { tape: string; confirmedAt?: Date },
  personKeyPair: CryptoKeyPair,
): Promise<Signed<TapeConfirmation>> {
  return signStatement(
    {
      type: TAPE_CONFIRMATION_TYPE,
      tape: details.tape,
      personKey: await exportPublicKey(personKeyPair.publicKey),
      confirmedAt: (details.confirmedAt ?? new Date()).toISOString(),
    },
    personKeyPair.privateKey,
  )
}

/** Why a tape confirmation did not verify. */
export type TapeConfirmationProblem = 'malformed' | 'bad-signature'

export type TapeConfirmationCheck =
  | { ok: true; confirmation: Signed<TapeConfirmation> }
  | { ok: false; problem: TapeConfirmationProblem }

/**
 * Checks a confirmation's shape and that it verifies against the person key it
 * names. The caller must still check that it points at the tape in hand and
 * that the key is credited on it.
 */
export async function checkTapeConfirmation(
  signed: Signed<unknown>,
): Promise<TapeConfirmationCheck> {
  const { payload } = signed
  if (!isTapeConfirmation(payload)) {
    return { ok: false, problem: 'malformed' }
  }
  if (!(await verifyStatement(signed, payload.personKey))) {
    return { ok: false, problem: 'bad-signature' }
  }
  return { ok: true, confirmation: { payload, signature: signed.signature } }
}

function isTapeConfirmation(payload: unknown): payload is TapeConfirmation {
  const confirmation = payload as Partial<TapeConfirmation> | null
  return (
    typeof confirmation === 'object' &&
    confirmation !== null &&
    confirmation.type === TAPE_CONFIRMATION_TYPE &&
    typeof confirmation.tape === 'string' &&
    typeof confirmation.personKey === 'string' &&
    typeof confirmation.confirmedAt === 'string'
  )
}

/** The person keys a tape's credits name, in the order they are printed. */
export function creditedKeys(tape: Tape): string[] {
  return tape.credits.map((credit) => credit.personKey)
}
