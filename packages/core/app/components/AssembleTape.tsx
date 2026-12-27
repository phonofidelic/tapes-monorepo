import { useState } from 'react'
import type { TapeCredit } from '@tapes-monorepo/provenance'
import type { RosterPerson } from '@tapes-monorepo/sync-protocol'
import { Button } from '@tapes-monorepo/ui'
import { useRoster } from '@/hooks/useRoster'
import { useUploadEndpoint } from '@/context/BlobContext'
import { TapeError, type TapeDraft } from '@/tapes'
import { PromptFrame } from './PromptFrame'

/**
 * The prompt for putting a tape together: a title, notes, and who played on
 * what. The takes were already chosen in the Library and arrive as claim
 * addresses, in running order.
 *
 * The people to credit come from the host's roster, whose names nobody signed.
 * Each credit carries the name anyway, because signing the tape and confirming
 * it is what puts a name behind a person key. The assembler can correct a name
 * before signing, and the person who confirms is the one standing behind it.
 */

/** Long enough for a real title and real notes, short of the 64 KiB limit. */
const MAX_TITLE = 200
const MAX_NOTES = 2_000
const MAX_ROLE = 60

/** One row of the credits editor, before it becomes a `TapeCredit`. */
type DraftCredit = { personKey: string; personName: string; roles: string }

const toCredits = (drafts: DraftCredit[]): TapeCredit[] =>
  drafts.map(({ personKey, personName, roles }) => ({
    personKey,
    personName: personName.trim(),
    roles: roles
      .split(',')
      .map((role) => role.trim())
      .filter((role) => role.length > 0),
  }))

/** What stops the draft being signed, in the order worth saying it. */
function draftProblem(
  title: string,
  credits: TapeCredit[],
): string | undefined {
  if (title.trim().length === 0) {
    return 'Give the tape a title.'
  }
  if (credits.length === 0) {
    return 'Credit at least one person. A tape with no credits has nobody to confirm it.'
  }
  if (credits.some((credit) => credit.personName.length === 0)) {
    return 'Every credit needs a name, since confirming the tape confirms the name on it.'
  }
  if (credits.some((credit) => credit.roles.length === 0)) {
    return 'Say what each person did, such as vocals or drums.'
  }
  return undefined
}

export function AssembleTape({
  takes,
  /** The person key on this device, so the assembler can credit themselves. */
  personKey,
  existing,
  onAssemble,
  onCancel,
}: {
  /** Claim addresses of the chosen takes, in running order. */
  takes: string[]
  personKey: string | undefined
  /** The tape being re-signed, when this is an edit rather than a new tape. */
  existing?: { title: string; notes?: string; credits: TapeCredit[] }
  onAssemble: (draft: TapeDraft) => Promise<void>
  onCancel: () => void
}) {
  const endpoint = useUploadEndpoint()
  const roster = useRoster(endpoint)
  const [title, setTitle] = useState(existing?.title ?? '')
  const [notes, setNotes] = useState(existing?.notes ?? '')
  const [drafts, setDrafts] = useState<DraftCredit[]>(
    existing?.credits.map((credit) => ({
      personKey: credit.personKey,
      personName: credit.personName,
      roles: credit.roles.join(', '),
    })) ?? [],
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const credits = toCredits(drafts)
  const problem = draftProblem(title, credits)
  const credited = new Set(drafts.map((draft) => draft.personKey))
  const uncredited = roster.filter((person) => !credited.has(person.personKey))

  const addCredit = (person: RosterPerson) =>
    setDrafts((held) => [
      ...held,
      { personKey: person.personKey, personName: person.name, roles: '' },
    ])

  const editCredit = (index: number, changes: Partial<DraftCredit>) =>
    setDrafts((held) =>
      held.map((draft, each) =>
        each === index ? { ...draft, ...changes } : draft,
      ),
    )

  const sign = async () => {
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      await onAssemble({
        title: title.trim(),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        takes,
        credits,
      })
    } catch (cause) {
      console.error('Could not assemble the tape:', cause)
      setError(
        cause instanceof TapeError
          ? cause.message
          : 'The tape could not be signed. Try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <PromptFrame title={existing ? 'Change this tape' : 'Make a tape'}>
      <p className="text-zinc-300">
        {takes.length === 1 ? '1 take' : `${takes.length} takes`}, in the order
        you picked them.
      </p>
      {existing && (
        <p className="text-zinc-300">
          Changing a tape signs a new one, so everyone credited has to confirm
          it again.
        </p>
      )}
      <label className="flex flex-col gap-1">
        Title
        <input
          className="rounded-sm bg-transparent p-1 ring-1 ring-zinc-400"
          value={title}
          maxLength={MAX_TITLE}
          autoFocus
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1">
        Notes
        <textarea
          className="rounded-sm bg-transparent p-1 ring-1 ring-zinc-400"
          value={notes}
          rows={3}
          maxLength={MAX_NOTES}
          onChange={(event) => setNotes(event.target.value)}
        />
      </label>

      <h3 className="font-medium">Credits</h3>
      <p className="text-xs text-zinc-400">
        Everyone credited here signs these credits, the names included.
      </p>
      {drafts.length === 0 && (
        <p className="text-xs text-zinc-400">Nobody credited yet.</p>
      )}
      <ul className="flex flex-col gap-2">
        {drafts.map((draft, index) => (
          <li key={draft.personKey} className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <input
                aria-label="Name on the tape"
                className="w-full rounded-sm bg-transparent p-1 ring-1 ring-zinc-400"
                value={draft.personName}
                maxLength={MAX_TITLE}
                onChange={(event) =>
                  editCredit(index, { personName: event.target.value })
                }
              />
              <Button
                className="w-fit p-1 text-zinc-300 hover:bg-zinc-800"
                title={`Take ${draft.personName || 'this person'} off the tape`}
                onClick={() =>
                  setDrafts((held) => held.filter((_, each) => each !== index))
                }
              >
                Remove
              </Button>
            </div>
            <input
              aria-label={`What ${draft.personName || 'they'} did`}
              placeholder="vocals, drums"
              className="rounded-sm bg-transparent p-1 ring-1 ring-zinc-400"
              value={draft.roles}
              maxLength={MAX_ROLE}
              onChange={(event) =>
                editCredit(index, { roles: event.target.value })
              }
            />
          </li>
        ))}
      </ul>
      {uncredited.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-zinc-400">Add someone the host knows:</p>
          <ul className="flex flex-wrap gap-2">
            {uncredited.map((person) => (
              <li key={person.personKey}>
                <Button
                  className="w-fit p-1 ring-1 ring-zinc-600 hover:bg-zinc-800"
                  onClick={() => addCredit(person)}
                >
                  {person.personKey === personKey
                    ? `${person.name} (you)`
                    : person.name}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {roster.length === 0 && (
        <p role="status" className="text-xs text-zinc-400">
          The host has nobody on its roster yet, so there is nobody to credit.
        </p>
      )}
      {error && (
        <p role="alert" className="text-rose-300">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          className="w-fit p-2 ring-1 ring-zinc-600 hover:bg-zinc-800"
          disabled={busy || problem !== undefined}
          title={problem}
          onClick={() => void sign()}
        >
          {busy ? 'Signing…' : 'Sign this tape'}
        </Button>
        <Button
          className="w-fit p-2 hover:bg-zinc-800"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </PromptFrame>
  )
}
