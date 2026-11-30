import type { AutomergeUrl } from '@automerge/automerge-repo'
import {
  decodeSignedStatement,
  MAX_STATEMENT_BYTES,
  STATEMENT_MIME_TYPE,
  statementAddress,
  statementBytes,
  type Signed,
  type TapeCredit,
} from '@tapes-monorepo/provenance'
import {
  BlobRequestError,
  deleteBlobEverywhere,
  uploadBlob,
  type BlobEndpoint,
} from './blobClient'
import type { AppContextValue } from './context/AppContext'
import { randomId } from './eventQueue'
import { signTape, signTapeConfirmation } from './personKey'
import { readVerifiedStatement } from './statementFetch'
import type { RootDocument, TapeRecord } from './types'

/**
 * Assembling a tape, and co-signing its credits.
 *
 * The person key signs in the worker. This module puts the statement where
 * readers will find it: uploaded to every host the device is paired with, then
 * listed in the root document. The document entry is only a pointer, so it is
 * written after a host has taken the bytes. A record naming a statement nobody
 * can serve would read as "can't check right now" to every peer, for ever,
 * with no way to retry.
 *
 * Editing a tape makes a new statement at a new address, which is what drops
 * the confirmations of the version that was changed.
 */

/**
 * Changes the root document, as `useDocument`'s second value does. A function
 * rather than a `DocHandle`, so a view can pass what the hook already gave it.
 */
export type ChangeRootDocument = (mutate: (doc: RootDocument) => void) => void

/** Why a tape could not be assembled or confirmed. */
export type TapeProblem =
  /** The title, notes or a name holds characters that cannot be signed. */
  | 'cannot-sign'
  /** The statement is over the size any host will take. */
  | 'too-large'
  /** No host took the statement, so nothing would be able to read it. */
  | 'no-host'

export class TapeError extends Error {
  constructor(
    readonly problem: TapeProblem,
    message: string,
  ) {
    super(message)
    this.name = 'TapeError'
  }
}

/** What the assembler chose: the takes, in order, and who played on them. */
export type TapeDraft = {
  title: string
  notes?: string
  /** Claim addresses of the takes, in running order. */
  takes: string[]
  credits: TapeCredit[]
}

export type AssembledTape = {
  /** The id the record is keyed by, which survives an edit. */
  id: string
  /** The new tape statement's address. */
  tape: string
}

/** Signs a draft and returns the statement with its address and bytes. */
async function sign(
  appContext: AppContextValue,
  draft: TapeDraft,
): Promise<{ address: string; bytes: Uint8Array<ArrayBuffer> }> {
  let signed: Signed<unknown> | undefined
  try {
    signed = decodeSignedStatement(await signTape(appContext, draft))
  } catch (cause) {
    // Canonical JSON refuses a lone surrogate, which free text from an input
    // field can hold. No other statement type carries free text.
    console.warn('Could not sign a tape:', cause)
    throw new TapeError(
      'cannot-sign',
      'This tape has characters in it that cannot be signed. Check the title, the notes and the names.',
    )
  }
  if (!signed) {
    throw new Error('The signed tape could not be read back')
  }
  return bytesOf(signed)
}

type StatementBytes = { address: string; bytes: Uint8Array<ArrayBuffer> }

async function bytesOf(signed: Signed<unknown>): Promise<StatementBytes> {
  const bytes = statementBytes(signed)
  if (bytes.length > MAX_STATEMENT_BYTES) {
    throw new TapeError(
      'too-large',
      'This tape is too big to sign. Shorten the notes or take some credits off.',
    )
  }
  return { address: await statementAddress(signed), bytes }
}

/**
 * Assembles the takes into a signed tape and lists it in the root document.
 *
 * Only a guest holding a person key can do this. The assembler signs the
 * credits by signing the tape, so if they credited themselves they have already
 * confirmed.
 */
export async function assembleTape(
  appContext: AppContextValue,
  changeDoc: ChangeRootDocument,
  details: { endpoints: readonly BlobEndpoint[]; docUrl: AutomergeUrl } & {
    draft: TapeDraft
  },
): Promise<AssembledTape> {
  const { address, bytes } = await sign(appContext, details.draft)
  await requireAHost(details.endpoints, [{ address, bytes }], details.docUrl)

  const id = randomId()
  changeDoc((doc) => {
    // Read `tapes` back after creating it: the value `??=` returns is the
    // plain object, not the document's proxy. Documents made before tapes
    // existed have no such key.
    doc.tapes ??= {}
    doc.tapes[id] = { tape: address, statements: [address] }
  })
  return { id, tape: address }
}

/**
 * Replaces a tape with a re-signed one, keeping its place in the library.
 *
 * The new statement has a new address, so every confirmation of the old one
 * stops applying: that is the whole mechanism, not an inconvenience to work
 * around. The superseded statements are released from each host, best effort,
 * so the ones no reader will ask for again do not pile up.
 */
export async function reassembleTape(
  appContext: AppContextValue,
  changeDoc: ChangeRootDocument,
  details: {
    endpoints: readonly BlobEndpoint[]
    docUrl: AutomergeUrl
    id: string
    draft: TapeDraft
  },
): Promise<AssembledTape> {
  const { address, bytes } = await sign(appContext, details.draft)
  await requireAHost(details.endpoints, [{ address, bytes }], details.docUrl)

  let superseded: string[] = []
  changeDoc((doc) => {
    const record = doc.tapes?.[details.id]
    if (!record) {
      return
    }
    superseded = [...record.statements].filter((hash) => hash !== address)
    record.tape = address
    record.statements = [address]
    delete record.changesRequested
  })

  // Best effort: `deleteBlobEverywhere` reports its own failures. A host that
  // keeps the old bytes wastes a few hundred of them.
  await Promise.all(
    superseded.map((hash) =>
      deleteBlobEverywhere(details.endpoints, hash, details.docUrl),
    ),
  )
  return { id: details.id, tape: address }
}

/**
 * Co-signs one tape's credits with this device's person key, and lists the
 * confirmation on the tape.
 *
 * The tape statement goes up first, and in order: a host refuses a confirmation
 * until it holds the tape it names, and the confirmer's hosts need not be the
 * ones the assembler uploaded to. Its bytes come from whatever the verifier
 * already fetched, so this costs no extra round trip in the usual case.
 */
export async function confirmTapeCredits(
  appContext: AppContextValue,
  changeDoc: ChangeRootDocument,
  details: {
    endpoints: readonly BlobEndpoint[]
    docUrl: AutomergeUrl
    id: string
    /** Address of the tape statement being confirmed. */
    tape: string
  },
): Promise<{ confirmation: string }> {
  const signed = decodeSignedStatement(
    await signTapeConfirmation(appContext, details.tape),
  )
  if (!signed) {
    throw new Error('The signed confirmation could not be read back')
  }
  const confirmation = await bytesOf(signed)

  const tapeBytes = readVerifiedStatement(details.tape)
  await requireAHost(
    details.endpoints,
    [
      ...(tapeBytes ? [{ address: details.tape, bytes: tapeBytes }] : []),
      confirmation,
    ],
    details.docUrl,
  )

  changeDoc((doc) => {
    const record = doc.tapes?.[details.id]
    if (!record || record.statements.includes(confirmation.address)) {
      return
    }
    record.statements.push(confirmation.address)
  })
  return { confirmation: confirmation.address }
}

/**
 * Notes that someone wants the tape changed before they will confirm it.
 *
 * Nothing about this is signed, and any peer can write it. It is a message to
 * the assembler, not evidence about the tape, and the UI says so.
 */
export function requestTapeChanges(
  changeDoc: ChangeRootDocument,
  details: { id: string; personKey: string; note?: string },
): void {
  changeDoc((doc) => {
    const record = doc.tapes?.[details.id]
    if (!record) {
      return
    }
    const asked: NonNullable<TapeRecord['changesRequested']>[number] = {
      personKey: details.personKey,
      ...(details.note ? { note: details.note } : {}),
      requestedAt: new Date().toISOString(),
    }
    record.changesRequested ??= []
    const held = record.changesRequested.findIndex(
      (request) => request.personKey === details.personKey,
    )
    if (held === -1) {
      record.changesRequested.push(asked)
    } else {
      record.changesRequested[held] = asked
    }
  })
}

/**
 * Uploads the statements to every paired host, in the order given, and fails
 * when no host took them all. Each is refused until the one it depends on is
 * stored, so the order matters.
 */
async function requireAHost(
  endpoints: readonly BlobEndpoint[],
  statements: StatementBytes[],
  docUrl: AutomergeUrl,
): Promise<void> {
  if (endpoints.length === 0) {
    throw new TapeError(
      'no-host',
      'This device is not paired with a host, so there is nowhere to keep the tape.',
    )
  }
  const stored = await Promise.all(
    endpoints.map(async (endpoint) => {
      for (const statement of statements) {
        try {
          await uploadBlob(endpoint, new Blob([statement.bytes]), {
            mimeType: STATEMENT_MIME_TYPE,
            docUrl,
          })
        } catch (error) {
          // A host holding none of the takes refuses the tape. That is its
          // answer, not a fault, as with a revocation it cannot place.
          if (!(error instanceof BlobRequestError) || error.status !== 422) {
            console.warn('Could not send a tape statement to a host:', error)
          }
          return false
        }
      }
      return true
    }),
  )
  if (!stored.some(Boolean)) {
    throw new TapeError(
      'no-host',
      'No host would keep this tape. The hosts may be offline, or they may not hold these takes.',
    )
  }
}
