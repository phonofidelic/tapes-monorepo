import { useState } from 'react'
import type { AutomergeUrl } from '@automerge/automerge-repo'
import type { ConfirmedCredit, TapeCredit } from '@tapes-monorepo/provenance'
import { Button } from '@tapes-monorepo/ui'
import { useAppContext } from '@/context/AppContext'
import { useBlobEndpoints, useUploadEndpoint } from '@/context/BlobContext'
import { useKeyFingerprint } from '@/hooks/useKeyFingerprint'
import { useLocalName } from '@/hooks/useLocalNames'
import {
  useTapeProvenance,
  type TapeProvenanceState,
} from '@/hooks/useTapeProvenance'
import type { PersonKeyStatus } from '@/personKey'
import {
  confirmTapeCredits,
  reassembleTape,
  requestTapeChanges,
  TapeError,
  type ChangeRootDocument,
  type TapeDraft,
} from '@/tapes'
import type { ChangeRequest, TapeRecord } from '@/types'
import { AssembleTape } from './AssembleTape'
import { LocalNameControls } from './LocalNameControls'
import { RestoreFlow } from './RestoreFlow'

/**
 * The tapes in this library, each with its credits and whether the people
 * credited have co-signed them.
 *
 * Everything shown about a tape comes from its signed statement, never from the
 * document, which any peer can edit. The document only says which statement is
 * this tape. A take that is not in this library is said to be missing rather
 * than hidden: nothing binds a tape statement to one library, so a paired peer
 * can list a genuine tape from somewhere else.
 *
 * Only a person key can confirm. On a device the host merely vouched for, the
 * person is asked to restore their person key first; the vouch is the host's
 * word about the device, not the person's about these credits.
 */

const DATE = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? '' : 's'}`

const people = (count: number) =>
  `${count} ${count === 1 ? 'person' : 'people'}`

export function TapesSection({
  tapes,
  changeDoc,
  docUrl,
  personKey,
  onPersonKeyRestored,
  /** Claim addresses of the takes this library holds, for naming the missing. */
  takesHere,
}: {
  tapes: { [id: string]: TapeRecord } | undefined
  changeDoc: ChangeRootDocument
  docUrl: AutomergeUrl
  personKey: PersonKeyStatus | undefined
  onPersonKeyRestored: (status: PersonKeyStatus) => void
  takesHere: ReadonlySet<string>
}) {
  const entries = Object.entries(tapes ?? {})
  if (entries.length === 0) {
    return null
  }
  return (
    <section
      aria-labelledby="tapes-title"
      className="border-b-subtle flex flex-col gap-2 border-b p-4"
    >
      <h2 id="tapes-title" className="font-medium">
        Tapes
      </h2>
      <ul className="flex flex-col gap-4">
        {entries.map(([id, record]) => (
          <TapeRow
            key={id}
            id={id}
            record={record}
            changeDoc={changeDoc}
            docUrl={docUrl}
            personKey={personKey}
            onPersonKeyRestored={onPersonKeyRestored}
            takesHere={takesHere}
          />
        ))}
      </ul>
    </section>
  )
}

function TapeRow({
  id,
  record,
  changeDoc,
  docUrl,
  personKey,
  onPersonKeyRestored,
  takesHere,
}: {
  id: string
  record: TapeRecord
  changeDoc: ChangeRootDocument
  docUrl: AutomergeUrl
  personKey: PersonKeyStatus | undefined
  onPersonKeyRestored: (status: PersonKeyStatus) => void
  takesHere: ReadonlySet<string>
}) {
  const provenance = useTapeProvenance({
    tape: record.tape,
    statements: record.statements,
  })

  return (
    <li className="flex flex-col gap-1">
      <TapeHeading provenance={provenance} takesHere={takesHere} />
      {provenance.state !== 'checking' && provenance.tape && (
        <>
          <Credits credits={provenance.credits} mine={personKeyOf(personKey)} />
          <ChangesAsked asked={record.changesRequested} />
          <TapeControls
            id={id}
            record={record}
            provenance={provenance}
            changeDoc={changeDoc}
            docUrl={docUrl}
            personKey={personKey}
            onPersonKeyRestored={onPersonKeyRestored}
          />
        </>
      )}
    </li>
  )
}

/** The title and running order, in a line, with the state of the checks. */
function TapeHeading({
  provenance,
  takesHere,
}: {
  provenance: TapeProvenanceState
  takesHere: ReadonlySet<string>
}) {
  if (provenance.state === 'checking') {
    return <p className="text-xs text-zinc-400">Checking a tape…</p>
  }
  if (!provenance.tape) {
    return (
      <p className="text-xs text-zinc-400">
        {provenance.state === 'unavailable'
          ? 'A tape is listed here, but no host could serve it. The host may be offline.'
          : 'A tape is listed here, but its signature did not check out.'}
      </p>
    )
  }
  const { title, takes } = provenance.tape
  const elsewhere = takes.filter((take) => !takesHere.has(take)).length
  return (
    <>
      <p className="font-medium">{title}</p>
      {provenance.tape.notes && (
        <p className="text-xs text-zinc-400">{provenance.tape.notes}</p>
      )}
      <p className="text-xs text-zinc-400">
        {plural(takes.length, 'take')}
        {elsewhere > 0 && `, ${elsewhere} of them not in this library`}
        {' · '}
        {confirmationWords(provenance)}
      </p>
    </>
  )
}

function confirmationWords(provenance: TapeProvenanceState): string {
  if (provenance.state === 'confirmed') {
    return 'everyone credited has confirmed'
  }
  if (provenance.state === 'failed') {
    return 'a statement listed for this tape did not pass'
  }
  if (provenance.state === 'checking' || provenance.state === 'unavailable') {
    return 'credits not checked yet'
  }
  const waiting = provenance.credits.filter(
    (credit) => credit.confirmedAt === undefined,
  ).length
  return `waiting on ${people(waiting)}`
}

function Credits({
  credits,
  mine,
}: {
  credits: ConfirmedCredit[]
  mine: string | undefined
}) {
  return (
    <ul className="flex flex-col gap-1 pt-1 pl-3">
      {credits.map((credit) => (
        <CreditRow key={credit.personKey} credit={credit} mine={mine} />
      ))}
    </ul>
  )
}

function CreditRow({
  credit,
  mine,
}: {
  credit: ConfirmedCredit
  mine: string | undefined
}) {
  const named = useLocalName(credit.personKey)
  const fingerprint = useKeyFingerprint(credit.personKey)
  const confirmed = credit.confirmedAt !== undefined

  return (
    <li className="text-xs text-zinc-400">
      <span>
        {named ??
          // A confirmed name is the person's own word for it: they signed a
          // statement over these exact bytes. An unconfirmed one is a claim
          // the assembler made about them, so it is quoted like any other.
          (confirmed ? credit.personName : `“${credit.personName}”`)}
        {credit.personKey === mine && ' (you)'}
      </span>
      {' · '}
      <span>{credit.roles.join(', ')}</span>
      {' · '}
      {confirmed ? (
        <span>
          confirmed <Clock iso={credit.confirmedAt!} />
        </span>
      ) : (
        <span>not confirmed yet</span>
      )}
      {!named && fingerprint && (
        <>
          {' · '}
          <span>person {fingerprint}</span>
        </>
      )}
      <LocalNameControls
        publicKey={credit.personKey}
        kind="person"
        what="person"
      />
    </li>
  )
}

/** The unsigned requests for changes, said to be unsigned. */
function ChangesAsked({ asked }: { asked: ChangeRequest[] | undefined }) {
  if (!asked || asked.length === 0) {
    return null
  }
  return (
    <div className="flex flex-col gap-1 pt-1 pl-3">
      <p className="text-xs text-zinc-400">
        {people(asked.length)} asked for changes. Nobody signs a request, so
        this is a message, not evidence.
      </p>
      <ul className="flex flex-col gap-1">
        {asked.map((request) => (
          <AskedRow key={request.personKey} request={request} />
        ))}
      </ul>
    </div>
  )
}

function AskedRow({ request }: { request: ChangeRequest }) {
  const named = useLocalName(request.personKey)
  const fingerprint = useKeyFingerprint(request.personKey)
  return (
    <li className="text-xs text-zinc-400">
      {named ?? `person ${fingerprint ?? 'unknown'}`}
      {request.note ? `: “${request.note}”` : ''} ·{' '}
      <Clock iso={request.requestedAt} />
    </li>
  )
}

function TapeControls({
  id,
  record,
  provenance,
  changeDoc,
  docUrl,
  personKey,
  onPersonKeyRestored,
}: {
  id: string
  record: TapeRecord
  provenance: TapeProvenanceState
  changeDoc: ChangeRootDocument
  docUrl: AutomergeUrl
  personKey: PersonKeyStatus | undefined
  onPersonKeyRestored: (status: PersonKeyStatus) => void
}) {
  const appContext = useAppContext()
  const endpoints = useBlobEndpoints()
  const endpoint = useUploadEndpoint()
  const [state, setState] = useState<
    'ready' | 'confirming' | 'asking' | 'editing'
  >('ready')
  const [restoring, setRestoring] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string>()

  // The desktop host has a host key, not a person key, so it cannot sign a
  // tape or confirm one. It shows tapes and leaves it at that.
  if (appContext.type !== 'web-client' || provenance.state === 'checking') {
    return null
  }
  const mine = personKeyOf(personKey)
  const credit = provenance.credits.find((each) => each.personKey === mine)
  const assembler = provenance.tape?.assemblerKey === mine
  const canConfirm = credit !== undefined && credit.confirmedAt === undefined
  if (!canConfirm && !assembler) {
    return null
  }
  // A vouched device reports the person it is for but holds no person key.
  const needsRestore =
    personKey?.exists === true && personKey.vouchedBy !== undefined

  const run = async (step: 'confirming', work: () => Promise<void>) => {
    setState(step)
    setError(undefined)
    try {
      await work()
      setState('ready')
    } catch (cause) {
      console.error('Could not act on a tape:', cause)
      setError(
        cause instanceof TapeError
          ? cause.message
          : 'That did not go through. Try again.',
      )
      setState('ready')
    }
  }

  const confirm = () =>
    run('confirming', async () => {
      await confirmTapeCredits(appContext, changeDoc, {
        endpoints,
        docUrl,
        id,
        tape: record.tape,
      })
    })

  const edit = (draft: TapeDraft) =>
    reassembleTape(appContext, changeDoc, {
      endpoints,
      docUrl,
      id,
      draft,
    }).then(() => setState('ready'))

  return (
    <div className="flex flex-col gap-2 pt-1 pl-3">
      {needsRestore && canConfirm && (
        <p className="text-xs text-zinc-400">
          Only your person key can confirm credits. This device is signed in on
          your host’s word about it, so bring your person key back first.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {canConfirm && !needsRestore && (
          <Button
            className="w-fit p-1 ring-1 ring-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            disabled={state === 'confirming'}
            onClick={() => void confirm()}
          >
            {state === 'confirming' ? 'Signing…' : 'Confirm these credits'}
          </Button>
        )}
        {canConfirm && needsRestore && (
          <Button
            className="w-fit p-1 ring-1 ring-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            onClick={() => setRestoring(true)}
          >
            Bring back my person key
          </Button>
        )}
        {canConfirm && (
          <Button
            className="w-fit p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            disabled={state === 'confirming'}
            onClick={() => setState(state === 'asking' ? 'ready' : 'asking')}
          >
            Ask for changes
          </Button>
        )}
        {assembler && (
          <Button
            className="w-fit p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            disabled={state === 'confirming'}
            onClick={() => setState('editing')}
          >
            Change this tape
          </Button>
        )}
      </div>
      {state === 'asking' && mine && (
        <form
          className="flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault()
            requestTapeChanges(changeDoc, {
              id,
              personKey: mine,
              note: note.trim(),
            })
            setNote('')
            setState('ready')
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            What should change? Nobody signs this.
            <input
              className="rounded-sm bg-transparent p-1 ring-1 ring-zinc-400"
              value={note}
              maxLength={300}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="flex w-fit items-center rounded-sm p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            Send the request
          </button>
        </form>
      )}
      {state === 'editing' && assembler && provenance.tape && (
        <AssembleTape
          takes={provenance.tape.takes}
          personKey={mine}
          existing={{
            title: provenance.tape.title,
            notes: provenance.tape.notes,
            credits: provenance.credits.map(toCredit),
          }}
          onAssemble={edit}
          onCancel={() => setState('ready')}
        />
      )}
      {restoring && appContext.type === 'web-client' && (
        <RestoreFlow
          worker={appContext.worker}
          endpoint={endpoint}
          hostName={window.location.host}
          onCancel={() => setRestoring(false)}
          onRestored={(next) => {
            onPersonKeyRestored(next)
            setRestoring(false)
          }}
        />
      )}
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
    </div>
  )
}

const toCredit = (credit: ConfirmedCredit): TapeCredit => ({
  personKey: credit.personKey,
  personName: credit.personName,
  roles: [...credit.roles],
})

/** The person key this device signs with, when it holds one. */
function personKeyOf(status: PersonKeyStatus | undefined): string | undefined {
  return status?.exists ? status.publicKey : undefined
}

function Clock({ iso }: { iso: string }) {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) {
    return <span>at a time that cannot be read</span>
  }
  return <time dateTime={iso}>{DATE.format(at)}</time>
}
