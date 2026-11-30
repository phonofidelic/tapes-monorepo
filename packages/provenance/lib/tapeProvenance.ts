/**
 * Decides what a tape's listed statements prove about it: whether the people
 * credited on it have co-signed those credits. Core fetches the statements and
 * passes them in. This module does no fetching.
 *
 * The anchor is the address the document says is this tape. Any peer can edit
 * the document's list, so a second tape statement found in it can never stand
 * in for the anchor, and a confirmation only counts for the anchor's address.
 *
 * Unlike `verifyRecordingStatements`, this keeps the verified tape whatever else
 * failed or could not be fetched. A recording's provenance is a line under a
 * row, but a tape's statement is the tape: blanking it because one person's
 * confirmation is unreachable would hide the title and the running order too.
 */

import { sha256Hex } from './encoding'
import { parseSignedStatement, statementType } from './recordingClaim'
import type { FetchedStatement } from './recordingProvenance'
import { statementBytes } from './signing'
import {
  checkTape,
  checkTapeConfirmation,
  type TapeConfirmationProblem,
  type TapeProblem,
} from './tape'
import {
  TAPE_CONFIRMATION_TYPE,
  TAPE_TYPE,
  type Signed,
  type Tape,
  type TapeConfirmation,
  type TapeCredit,
} from './types'

/** Why a listed statement failed. */
export type TapeStatementProblem =
  /** The bytes do not hash to the address the document lists. */
  | 'address-mismatch'
  /** The bytes are not the statement's canonical JSON. */
  | 'not-canonical'
  /** A tape statement that is not the one the document points at. */
  | 'tape-not-anchored'
  /** The confirmation is for a different tape's address. */
  | 'confirms-another-tape'
  /** The confirmation's signer is not credited on this tape. */
  | 'not-credited'
  | TapeProblem
  | TapeConfirmationProblem

/** The fields a passing tape statement vouches for. */
export type VerifiedTape = {
  title: string
  notes?: string
  /** Claim addresses in running order, exactly as signed. */
  takes: string[]
  /** The person key that assembled and signed the tape. */
  assemblerKey: string
  /** The assembler's clock, which nothing checks. */
  assembledAt: string
}

/** One credit, and whether the person it names has co-signed. */
export type ConfirmedCredit = TapeCredit & {
  /**
   * The signer's clock from their confirmation, absent while they have not
   * confirmed. Device clocks are unverified, so this is a label, never
   * compared with the tape's own time.
   */
  confirmedAt?: string
}

export type TapeProvenance = {
  /**
   * `confirmed` once every credited person has co-signed. `awaiting` while any
   * has not, including one whose confirmation could not be fetched.
   * `unavailable` only when the tape statement itself could not be fetched.
   */
  state: 'confirmed' | 'awaiting' | 'failed' | 'unavailable'
  /** Present in every state but `unavailable`, failures included. */
  tape?: VerifiedTape
  /** Empty until the tape statement passes. In printed order. */
  credits: ConfirmedCredit[]
  /**
   * Whether the assembler is among the credits. When they are, their signature
   * on the tape is their own confirmation. When they are not, they have
   * confirmed nothing, and nothing here implies they have.
   */
  assemblerCredited: boolean
  failures: { hash: string; problem: TapeStatementProblem }[]
  /** Listed statements no host could serve. */
  missing: string[]
}

type Checked =
  | { kind: 'tape'; tape: Tape }
  | { kind: 'confirmation'; confirmation: TapeConfirmation }
  | { kind: 'unknown' }
  | { kind: 'failed'; problem: TapeStatementProblem }

async function checkStatement({
  hash,
  bytes,
}: {
  hash: string
  bytes: Uint8Array<ArrayBuffer>
}): Promise<Checked> {
  if ((await sha256Hex(bytes)) !== hash) {
    return { kind: 'failed', problem: 'address-mismatch' }
  }
  const signed = parseSignedStatement(bytes)
  if (!signed) {
    return { kind: 'failed', problem: 'malformed' }
  }
  // A confirmation names its tape by the hash of the tape's canonical form.
  // Other bytes for the same statement would sit at an address no confirmation
  // can name.
  if (!isCanonical(bytes, signed)) {
    return { kind: 'failed', problem: 'not-canonical' }
  }

  const type = statementType(signed)
  if (type === TAPE_TYPE) {
    const check = await checkTape(signed)
    return check.ok
      ? { kind: 'tape', tape: check.tape.payload }
      : { kind: 'failed', problem: check.problem }
  }
  if (type === TAPE_CONFIRMATION_TYPE) {
    const check = await checkTapeConfirmation(signed)
    return check.ok
      ? { kind: 'confirmation', confirmation: check.confirmation.payload }
      : { kind: 'failed', problem: check.problem }
  }
  // A recording's own statements, and any later type, must not break this.
  return { kind: 'unknown' }
}

function isCanonical(bytes: Uint8Array, signed: Signed<unknown>): boolean {
  let canonical: Uint8Array
  try {
    canonical = statementBytes(signed)
  } catch {
    return false
  }
  return (
    canonical.length === bytes.length &&
    canonical.every((byte, i) => byte === bytes[i])
  )
}

/** Sorts unparseable times last, so they never win "earliest". */
function timeOf(iso: string): number {
  const time = Date.parse(iso)
  return Number.isNaN(time) ? Infinity : time
}

/**
 * Checks a tape's statements and returns who has co-signed its credits.
 * `anchor.tape` is the address the document points at, which must be among
 * `statements` for the tape to be read at all.
 */
export async function verifyTapeStatements(
  anchor: { tape: string },
  statements: FetchedStatement[],
): Promise<TapeProvenance> {
  const failures: { hash: string; problem: TapeStatementProblem }[] = []
  const missing: string[] = []
  const confirmations: { hash: string; confirmation: TapeConfirmation }[] = []
  let tape: Tape | undefined

  const unique = new Map(statements.map((s) => [s.hash, s.bytes]))
  // The caller fetches the anchor whether or not the document still lists it,
  // since any peer can drop it from the list. One that was not even attempted
  // counts as unfetched rather than silently absent.
  if (!unique.has(anchor.tape)) {
    unique.set(anchor.tape, null)
  }
  for (const [hash, bytes] of unique) {
    if (!bytes) {
      missing.push(hash)
      continue
    }
    const checked = await checkStatement({ hash, bytes })
    if (checked.kind === 'tape') {
      // A tape statement at any other address is not this tape, whether it is
      // an older version of it or someone else's entirely.
      if (hash === anchor.tape) {
        tape = checked.tape
      } else {
        failures.push({ hash, problem: 'tape-not-anchored' })
      }
    } else if (checked.kind === 'confirmation') {
      confirmations.push({ hash, confirmation: checked.confirmation })
    } else if (checked.kind === 'failed') {
      failures.push({ hash, problem: checked.problem })
    }
  }

  if (!tape) {
    // Nothing can be said about a tape whose own statement did not arrive or
    // did not pass. A failure for the anchor is already in `failures`, and an
    // anchor nobody could serve is already in `missing`.
    return {
      state: missing.includes(anchor.tape) ? 'unavailable' : 'failed',
      credits: [],
      assemblerCredited: false,
      failures,
      missing,
    }
  }

  const credited = new Set(tape.credits.map((credit) => credit.personKey))
  // Earliest confirmation per person. A second one is not tampering: a peer
  // can drop an address from the document, and the person signs again.
  const confirmedAt = new Map<string, string>()
  for (const { hash, confirmation } of confirmations) {
    if (confirmation.tape !== anchor.tape) {
      failures.push({ hash, problem: 'confirms-another-tape' })
      continue
    }
    if (!credited.has(confirmation.personKey)) {
      failures.push({ hash, problem: 'not-credited' })
      continue
    }
    const held = confirmedAt.get(confirmation.personKey)
    if (held === undefined || timeOf(confirmation.confirmedAt) < timeOf(held)) {
      confirmedAt.set(confirmation.personKey, confirmation.confirmedAt)
    }
  }

  // The assembler signed the tape itself, so if they are credited they have
  // already stood behind these credits and need no separate statement.
  const assemblerCredited = credited.has(tape.personKey)
  if (assemblerCredited && !confirmedAt.has(tape.personKey)) {
    confirmedAt.set(tape.personKey, tape.assembledAt)
  }

  const credits: ConfirmedCredit[] = tape.credits.map((credit) => ({
    ...credit,
    roles: [...credit.roles],
    ...(confirmedAt.has(credit.personKey) && {
      confirmedAt: confirmedAt.get(credit.personKey),
    }),
  }))
  const everyoneConfirmed = credits.every(
    (credit) => credit.confirmedAt !== undefined,
  )

  return {
    state:
      failures.length > 0
        ? 'failed'
        : everyoneConfirmed
          ? 'confirmed'
          : 'awaiting',
    tape: verifiedTape(tape),
    credits,
    assemblerCredited,
    failures,
    missing,
  }
}

function verifiedTape(tape: Tape): VerifiedTape {
  return {
    title: tape.title,
    ...(tape.notes !== undefined && { notes: tape.notes }),
    takes: [...tape.takes],
    assemblerKey: tape.personKey,
    assembledAt: tape.assembledAt,
  }
}
