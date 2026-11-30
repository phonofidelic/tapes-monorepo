import {
  backupToFileText,
  backupToText,
  createDeviceRevocation,
  createJoinRequest,
  createPasskeyRecordWrite,
  createTape,
  createTapeConfirmation,
  createVouchRequest,
  decodeSignedStatement,
  encodeSignedStatement,
  exportPublicKey,
  parseBackupText,
  personKeyServiceToken,
  unwrapPersonKey,
  unwrapPersonKeyWithPasskey,
  wrapPersonKey,
  wrapPersonKeyWithPasskey,
  type PasskeySecret,
  type RevocationReason,
  type TapeCredit,
} from '@tapes-monorepo/provenance'
import { loadDeviceSigningKey } from './deviceSigningKey'
import {
  clearDeviceVouch,
  loadDeviceVouch,
  storeDeviceVouch,
  type StoredVouch,
  type VouchRejection,
} from './deviceVouch'
import { deriveArgon2id } from './passphrase'
import {
  createPersonIdentity,
  loadPersonIdentity,
  markPersonKeyBackedUp,
  markPersonKeyJoined,
  markPersonKeyRecorded,
  restorePersonIdentity,
  type PersonIdentity,
} from './personKey'

/**
 * What the worker answers to core's person key requests. The private key never
 * leaves the worker. Only public keys, the encoded certificate or vouch and
 * the backup text cross to the page.
 *
 * A guest with a person key reports its certificate. A guest that re-joined
 * without one reports the host's vouch in the same fields, since claims name
 * either one the same way.
 */

/** Mirrors core's `PersonKeyStatus`. */
export type PersonKeyStatus =
  | { exists: false }
  | {
      exists: true
      publicKey: string
      /** The encoded signed certificate or vouch for this device. */
      certificate: string
      certificateAddress: string
      backedUpAt?: string
      passkeyRecordedAt?: string
      joinedAt?: string
      /** The name of the host that vouched, when this device has no person key. */
      vouchedBy?: string
    }

function statusOf(
  identity: PersonIdentity | undefined,
  vouch?: StoredVouch,
): PersonKeyStatus {
  if (!identity) {
    return vouch ? vouchStatus(vouch) : { exists: false }
  }
  return {
    exists: true,
    publicKey: identity.publicKey,
    certificate: encodeSignedStatement(identity.certificate),
    certificateAddress: identity.certificateAddress,
    backedUpAt: identity.backedUpAt,
    passkeyRecordedAt: identity.passkeyRecordedAt,
    joinedAt: identity.joinedAt,
  }
}

function vouchStatus({ vouch, address }: StoredVouch): PersonKeyStatus {
  return {
    exists: true,
    publicKey: vouch.payload.personKey,
    certificate: encodeSignedStatement(vouch),
    certificateAddress: address,
    // The host vouched for a person on its roster.
    joinedAt: vouch.payload.vouchedAt,
    vouchedBy: vouch.payload.hostLabel,
  }
}

export async function personKeyStatus(): Promise<PersonKeyStatus> {
  const identity = await loadPersonIdentity()
  return statusOf(identity, identity ? undefined : await loadDeviceVouch())
}

/**
 * The address claims should name for this device: its certificate, or the
 * host's vouch when it has no person key. Undefined when it has neither.
 */
export async function deviceLinkAddress(): Promise<string | undefined> {
  const identity = await loadPersonIdentity()
  return identity?.certificateAddress ?? (await loadDeviceVouch())?.address
}

/**
 * Signs a statement that one of this person's devices should no longer be
 * trusted. Only the person key can sign this for a certificate it issued, or
 * for a vouch made in its name, so a device without one cannot.
 */
export async function signDeviceRevocation(details: {
  deviceKey: string
  deviceLink: string
  reason: RevocationReason
}): Promise<{ revocation: string }> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key to revoke a device with')
  }
  const revocation = await createDeviceRevocation(
    { signedBy: 'person', ...details },
    identity.keyPair,
  )
  return { revocation: encodeSignedStatement(revocation) }
}

/**
 * Signs a tape with this guest's person key. A device the host vouched for
 * holds no person key, so it cannot assemble a tape: a vouch is the host's
 * word about a device, not the person standing behind a set of credits.
 */
export async function signTape(details: {
  title: string
  notes?: string
  takes: string[]
  credits: TapeCredit[]
}): Promise<{ tape: string }> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key to assemble a tape with')
  }
  const tape = await createTape(details, identity.keyPair)
  return { tape: encodeSignedStatement(tape) }
}

/**
 * Signs a confirmation of one tape's credits. As with a tape, a vouched device
 * cannot: a host's vouch never counts as a person's confirmation.
 */
export async function signTapeConfirmation(
  tape: string,
): Promise<{ confirmation: string }> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key to confirm credits with')
  }
  const confirmation = await createTapeConfirmation({ tape }, identity.keyPair)
  return { confirmation: encodeSignedStatement(confirmation) }
}

/** Signs a request for the host to vouch for this device as `personKey`. */
export async function signVouchRequest(
  personKey: string,
  deviceLabel: string,
): Promise<{ request: string }> {
  const request = await createVouchRequest(
    { personKey, deviceLabel },
    await loadDeviceSigningKey(),
  )
  return { request: encodeSignedStatement(request) }
}

export type VouchAcceptance =
  { ok: true; status: PersonKeyStatus } | { ok: false; problem: VouchRejection }

/**
 * Stores the host's vouch for this device, if the pinned host signed it for
 * this device's key.
 */
export async function acceptVouch(
  encoded: string,
  pinnedHostKey: string | undefined,
): Promise<VouchAcceptance> {
  const signed = decodeSignedStatement(encoded)
  if (!signed) {
    return { ok: false, problem: 'bad-vouch' }
  }
  const deviceKey = await exportPublicKey(
    (await loadDeviceSigningKey()).publicKey,
  )
  const result = await storeDeviceVouch(signed, {
    hostKey: pinnedHostKey,
    deviceKey,
  })
  return result.ok
    ? { ok: true, status: vouchStatus(result.stored) }
    : { ok: false, problem: result.problem }
}

export async function createPersonKey(
  deviceLabel: string,
): Promise<PersonKeyStatus> {
  const keyPair = await loadDeviceSigningKey()
  return statusOf(await createPersonIdentity({ keyPair, label: deviceLabel }))
}

/** Locks the stored person key with the passphrase. Does not mark it saved. */
export async function backUpPersonKey(
  passphrase: string,
): Promise<{ text: string; fileText: string }> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key to back up')
  }
  const backup = await wrapPersonKey(
    identity.keyPair,
    passphrase,
    deriveArgon2id,
  )
  return { text: backupToText(backup), fileText: backupToFileText(backup) }
}

/**
 * Wraps the stored person key with what a passkey ceremony returned, and
 * signs the write that files it on the host. The page sends the three parts;
 * the PRF output and the person key stay in here.
 */
export async function recordPersonKeyWithPasskey(
  passkey: PasskeySecret,
  challenge: string,
): Promise<{ write: string; record: string; token: string }> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key to record')
  }
  const backup = await wrapPersonKeyWithPasskey(identity.keyPair, passkey)
  const record = backupToFileText(backup)
  const write = await createPasskeyRecordWrite(
    { credentialId: passkey.credentialId, record, challenge },
    identity.keyPair,
  )
  return {
    write: encodeSignedStatement(write),
    record,
    token: await personKeyServiceToken(passkey.prf),
  }
}

/** Notes that the host took the record, so Settings can say there is one. */
export async function markPersonKeyRecord(): Promise<{
  passkeyRecordedAt: string
}> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key a record was written for')
  }
  const at = new Date()
  await markPersonKeyRecorded(identity.publicKey, at)
  return { passkeyRecordedAt: at.toISOString() }
}

/**
 * Restores the person key from a record the host held, unlocked by the same
 * passkey. The person key then certifies this device, as a passphrase restore
 * does.
 */
export async function restorePersonKeyWithPasskey(
  record: string,
  prf: Uint8Array<ArrayBuffer>,
  deviceLabel: string,
): Promise<RestoreResult> {
  const parsed = parseBackupText(record)
  if (!parsed.ok) {
    return { ok: false, problem: 'unreadable' }
  }
  const unwrapped = await unwrapPersonKeyWithPasskey(parsed.backup, prf)
  if (!unwrapped.ok) {
    return { ok: false, problem: 'wrong-passkey' }
  }
  return takeUpPersonKey(unwrapped, 'passkey', deviceLabel)
}

export type BackupCheck =
  | { ok: true; backedUpAt: string }
  | {
      ok: false
      problem: 'unreadable' | 'wrong-passphrase' | 'other-person-key'
    }

/**
 * Unlocks a backup with the passphrase the person typed again. When it opens
 * to the stored person key, the key is marked as backed up.
 */
export async function checkPersonKeyBackup(
  text: string,
  passphrase: string,
): Promise<BackupCheck> {
  const parsed = parseBackupText(text)
  if (!parsed.ok) {
    return { ok: false, problem: 'unreadable' }
  }
  const unwrapped = await unwrapPersonKey(
    parsed.backup,
    passphrase,
    deriveArgon2id,
  )
  if (!unwrapped.ok) {
    return { ok: false, problem: 'wrong-passphrase' }
  }
  const identity = await loadPersonIdentity()
  if (identity?.publicKey !== unwrapped.publicKey) {
    return { ok: false, problem: 'other-person-key' }
  }
  const at = new Date()
  await markPersonKeyBackedUp(unwrapped.publicKey, at)
  return { ok: true, backedUpAt: at.toISOString() }
}

/**
 * Signs a request to join the host's roster over the host's challenge. The
 * page sends it, with the PIN, which never reaches this worker.
 */
export async function signJoinRequest(
  challenge: string,
  personName: string,
): Promise<{ join: string; certificate: string }> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key to join with')
  }
  const join = await createJoinRequest(
    {
      personName,
      certificate: identity.certificateAddress,
      challenge,
    },
    identity.keyPair,
  )
  return {
    join: encodeSignedStatement(join),
    certificate: encodeSignedStatement(identity.certificate),
  }
}

/** Notes the host's answer to a join. Returns when, for the page's status. */
export async function markJoined(): Promise<{ joinedAt: string }> {
  const identity = await loadPersonIdentity()
  if (!identity) {
    throw new Error('There is no person key that joined')
  }
  const at = new Date()
  await markPersonKeyJoined(identity.publicKey, at)
  return { joinedAt: at.toISOString() }
}

export type RestoreResult =
  | { ok: true; status: PersonKeyStatus }
  | {
      ok: false
      problem:
        'unreadable' | 'wrong-passphrase' | 'wrong-passkey' | 'other-person-key'
    }

/**
 * Restores the person key from its backup on this device. The person key then
 * signs a certificate for this device's key, which replaces the host's vouch.
 * Recordings made under either still name the same person key.
 */
export async function restorePersonKey(
  text: string,
  passphrase: string,
  deviceLabel: string,
): Promise<RestoreResult> {
  const parsed = parseBackupText(text)
  if (!parsed.ok) {
    return { ok: false, problem: 'unreadable' }
  }
  const unwrapped = await unwrapPersonKey(
    parsed.backup,
    passphrase,
    deriveArgon2id,
  )
  if (!unwrapped.ok) {
    return { ok: false, problem: 'wrong-passphrase' }
  }
  return takeUpPersonKey(unwrapped, 'passphrase', deviceLabel)
}

/** The half of a restore that is the same whichever way the record opened. */
async function takeUpPersonKey(
  unwrapped: { keyPair: CryptoKeyPair; publicKey: string },
  by: 'passphrase' | 'passkey',
  deviceLabel: string,
): Promise<RestoreResult> {
  const vouch = await loadDeviceVouch()
  // A vouch for another person is not this person's to replace.
  if (vouch && vouch.vouch.payload.personKey !== unwrapped.publicKey) {
    return { ok: false, problem: 'other-person-key' }
  }
  const result = await restorePersonIdentity(
    { keyPair: await loadDeviceSigningKey(), label: deviceLabel },
    {
      keyPair: unwrapped.keyPair,
      unlocked: { by, at: new Date() },
      // The host vouched for a person on its roster, so they have joined.
      joinedAt: vouch?.vouch.payload.vouchedAt,
    },
  )
  if (!result.ok) {
    return result
  }
  await clearDeviceVouch()
  return { ok: true, status: statusOf(result.identity) }
}
