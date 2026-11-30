import React, {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { clsx } from 'clsx'
import { AutomergeUrl } from '@automerge/automerge-repo'
import { useDocument, useRepo } from '@automerge/automerge-repo-react-hooks'
import {
  MdEdit,
  MdOutlineMoreVert,
  MdOutlineRemoveCircleOutline,
  MdCheck,
  MdPlayArrow,
  MdDownload,
  MdFileDownloadOff,
} from 'react-icons/md'
import { Button } from '@tapes-monorepo/ui'
import { Recording, RootDocument } from '@/types'
import { useAppContext } from '@/context/AppContext'
import { EditRecordingResponse, IpcResponse } from '@/IpcService'
import { useAudioPlayer } from '@/context/AudioPlayerContext'
import { useBlobEndpoints } from '@/context/BlobContext'
import { usePins } from '@/context/PinContext'
import { deleteBlobEverywhere } from '@/blobClient'
import { revokeDevice, type RevokedDevice } from '@/deviceRevocation'
import { AssembleTape } from '@/components/AssembleTape'
import { FormattedTime } from '@/components/FormattedTime'
import { PlaybackSummary } from '@/components/PlaybackSummary'
import { ProvenanceSummary } from '@/components/ProvenanceSummary'
import { TapesSection } from '@/components/TapesSection'
import { usePersonKey } from '@/hooks/usePersonKey'
import { useRecordingProvenance } from '@/hooks/useRecordingProvenance'
import { assembleTape } from '@/tapes'
import { useRequiredAutomergeUrl } from '@/utils'
import { createPortal } from 'react-dom'
import { usePortals } from '@/context/PortalsContext'

export function Library() {
  const { automergeUrl } = useRequiredAutomergeUrl()
  const [docState, changeDocState] = useDocument<RootDocument>(automergeUrl, {
    suspense: true,
  })
  const { container: editorPortal } = usePortals('editorPortal')
  const appContext = useAppContext()
  const blobEndpoints = useBlobEndpoints()
  const { status: personKey, update: updatePersonKey } = usePersonKey()

  const [editingUrl, setEditingUrl] = useState<AutomergeUrl | null>(null)
  const handleCloseEditor = useCallback(() => setEditingUrl(null), [])

  // Picking takes for a tape. The order they were picked in is the running
  // order, so this is a list and not a set. A take is named by its claim
  // address: that is what a tape points at, and the only part of a recording
  // a signature covers.
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [assembling, setAssembling] = useState(false)
  const togglePicked = useCallback(
    (claimAddress: string) =>
      setPicked((held) =>
        held.includes(claimAddress)
          ? held.filter((each) => each !== claimAddress)
          : [...held, claimAddress],
      ),
    [],
  )
  const stopPicking = () => {
    setPicking(false)
    setPicked([])
    setAssembling(false)
  }
  // Only a guest holds a person key, and only a person key can sign a tape.
  const canAssemble = appContext.type === 'web-client' && personKey?.exists

  // Which takes this library holds, so a tape can say when one of its takes is
  // not here. Filled in by the rows as their statements check out.
  const [takesHere, setTakesHere] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const noteTakeHere = useCallback(
    (claimAddress: string) =>
      setTakesHere((held) =>
        held.has(claimAddress) ? held : new Set(held).add(claimAddress),
      ),
    [],
  )

  const deleteRecording = (url: AutomergeUrl) => {
    changeDocState((doc) => {
      doc.recordings = doc.recordings.filter(
        (recordingUrl) => recordingUrl !== url,
      )
    })
  }

  return (
    <>
      <div className="flex touch-pan-y flex-col overscroll-contain">
        <TapesSection
          tapes={docState?.tapes}
          changeDoc={changeDocState}
          docUrl={automergeUrl}
          personKey={personKey}
          onPersonKeyRestored={updatePersonKey}
          takesHere={takesHere}
        />
        {canAssemble && (
          <div className="border-b-subtle flex flex-wrap items-center gap-2 border-b p-4">
            {!picking ? (
              <Button
                className="w-fit p-2 ring-1 ring-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                onClick={() => setPicking(true)}
              >
                Make a tape
              </Button>
            ) : (
              <>
                <p className="text-xs text-zinc-400" role="status">
                  {picked.length === 0
                    ? 'Pick the takes for this tape, in the order you want them.'
                    : `${picked.length} picked, in the order you picked them.`}
                </p>
                <Button
                  className="w-fit p-2 ring-1 ring-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  disabled={picked.length === 0}
                  onClick={() => setAssembling(true)}
                >
                  Next
                </Button>
                <Button
                  className="w-fit p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  onClick={stopPicking}
                >
                  Cancel
                </Button>
              </>
            )}
          </div>
        )}
        <Suspense>
          <ul>
            {docState?.recordings.map((url) => {
              return (
                <Suspense key={url} fallback={<LibraryListItemSkeleton />}>
                  <LibraryListItem
                    automergeUrl={url}
                    onDelete={deleteRecording}
                    onOpenEditor={() => {
                      setEditingUrl(url)
                    }}
                    picking={picking}
                    picked={picked}
                    onTogglePicked={togglePicked}
                    onTakeHere={noteTakeHere}
                  />
                </Suspense>
              )
            })}
          </ul>
        </Suspense>
      </div>
      {assembling && appContext.type === 'web-client' && (
        <AssembleTape
          takes={picked}
          personKey={personKey?.exists ? personKey.publicKey : undefined}
          onAssemble={async (draft) => {
            await assembleTape(appContext, changeDocState, {
              endpoints: blobEndpoints,
              docUrl: automergeUrl,
              draft,
            })
            stopPicking()
          }}
          onCancel={() => setAssembling(false)}
        />
      )}
      {editorPortal &&
        createPortal(
          <div
            className={clsx(
              'bg-surface bottom-0 z-50 mt-px -mb-px h-fit w-full touch-none transition-transform',
              {
                'translate-y-full': !editingUrl,
                'border-subtle -translate-y-px p-5': editingUrl,
              },
            )}
          >
            <Editor automergeUrl={editingUrl} onClose={handleCloseEditor} />
          </div>,
          editorPortal,
        )}
      <Backdrop
        title="Close editor"
        isOpen={editingUrl !== null}
        onClose={handleCloseEditor}
      />
    </>
  )
}

/**
 * The checkbox for putting this take on a tape, and the running-order number
 * once it is picked.
 *
 * A tape points at a take's signed claim, so a take with no claim that passed
 * cannot go on one: there is nothing for the tape to name. That is said here
 * rather than leaving an unexplained gap. The claim address comes from the
 * verifier, never from the document, which any peer can edit.
 */
function TakePicker({
  recording,
  picking,
  picked,
  onTogglePicked,
  onTakeHere,
}: {
  recording: Recording
  picking: boolean
  picked: string[]
  onTogglePicked: (claimAddress: string) => void
  onTakeHere: (claimAddress: string) => void
}) {
  const provenance = useRecordingProvenance(recording)
  const claimAddress =
    provenance.state === 'verified' || provenance.state === 'device-only'
      ? provenance.claimAddress
      : undefined

  useEffect(() => {
    if (claimAddress) {
      onTakeHere(claimAddress)
    }
  }, [claimAddress, onTakeHere])

  if (!picking) {
    return null
  }
  if (!claimAddress) {
    return (
      <p className="p-1 text-xs text-zinc-400">
        Not signed, so it cannot go on a tape.
      </p>
    )
  }
  const order = picked.indexOf(claimAddress)
  return (
    <label className="flex items-center gap-2 p-1 text-xs text-zinc-400">
      <input
        type="checkbox"
        checked={order !== -1}
        onChange={() => onTogglePicked(claimAddress)}
      />
      {order === -1 ? 'Put on this tape' : `Track ${order + 1}`}
    </label>
  )
}

function LibraryListItem({
  automergeUrl,
  onDelete,
  onOpenEditor,
  picking,
  picked,
  onTogglePicked,
  onTakeHere,
}: {
  automergeUrl: AutomergeUrl
  onDelete: (url: AutomergeUrl) => void
  onOpenEditor: () => void
  /** Whether takes are being picked for a tape. */
  picking: boolean
  /** Claim addresses already picked, in running order. */
  picked: string[]
  onTogglePicked: (claimAddress: string) => void
  onTakeHere: (claimAddress: string) => void
}) {
  const appContext = useAppContext()
  const [recording] = useDocument<Recording>(automergeUrl, {
    suspense: true,
  })
  const { setCurrentSource, setCurrentUrl, setIsPlaying } = useAudioPlayer()
  const blobEndpoints = useBlobEndpoints()
  const repo = useRepo()
  const { automergeUrl: rootUrl } = useRequiredAutomergeUrl()
  // A revocation covers a device, not one take, so it goes on every recording
  // that names the certificate or vouch it withdraws. Only a guest holding the
  // person key can sign one.
  const revokeDeviceKey =
    appContext.type === 'web-client'
      ? async (device: RevokedDevice) => {
          await revokeDevice(appContext, repo, {
            endpoints: blobEndpoints,
            docUrl: rootUrl,
            device,
          })
        }
      : undefined
  // Pinning is only meaningful for bytes that live somewhere other than this
  // device's own disk. On the desktop app that is usually nowhere, since its
  // embedded host already keeps every fetchable blob permanently. A desktop
  // paired with a remote server has a real reason to keep a copy.
  const canPin = blobEndpoints.some((endpoint) => !endpoint.local)
  const { pinState: readPinState, pin, unpin } = usePins()
  const pinState = readPinState(automergeUrl)

  const [isOptionsMenuOpen, setIsOptionsMenuOpen] = useState(false)
  const handleCloseMenu = useCallback(() => setIsOptionsMenuOpen(false), [])

  if (!recording) {
    return null
  }

  return (
    <>
      <div className="group flex w-full justify-between p-4">
        <div>
          <TakePicker
            recording={recording}
            picking={picking}
            picked={picked}
            onTogglePicked={onTogglePicked}
            onTakeHere={onTakeHere}
          />
          <span className="has-[button]:hover:shadow-xs">
            <Button
              className="p-1"
              title="Edit recording name"
              onClick={() => onOpenEditor()}
            >
              <p className="max-w-52 overflow-hidden text-nowrap text-ellipsis">
                {recording.name}
              </p>
              <MdEdit
                className={clsx('ml-2 transition-opacity ease-in', {
                  'opacity-0 group-hover:opacity-0 hover:opacity-0':
                    isOptionsMenuOpen,
                  'opacity-0 group-hover:opacity-100': !isOptionsMenuOpen,
                })}
              />
            </Button>
          </span>
          <p className="flex items-center gap-2 p-1 text-xs text-zinc-400">
            <FormattedTime time={recording.duration} />
            <span aria-hidden="true">·</span>
            <PlaybackSummary recordingUrl={recording.url} />
          </p>
          <ProvenanceSummary
            recording={recording}
            onRevokeDevice={revokeDeviceKey}
          />
        </div>
        <div className="flex gap-2">
          <div className="relative flex items-center gap-2">
            <Button
              title="Options"
              className={clsx(
                'rounded-full bg-none p-2 transition-opacity ease-in group-hover:opacity-100 hover:bg-none hover:shadow-xs pointer-none:opacity-100 pointer-fine:opacity-0',
                {
                  'opacity-100': isOptionsMenuOpen,
                },
              )}
              onClick={() => setIsOptionsMenuOpen(!isOptionsMenuOpen)}
            >
              <MdOutlineMoreVert />
            </Button>
            <Button
              title="Play recording"
              className={clsx(
                'rounded-full bg-none p-2 transition-opacity ease-in group-hover:opacity-100 hover:bg-none hover:shadow-xs pointer-none:opacity-100 pointer-fine:opacity-0',
                {
                  'opacity-100': isOptionsMenuOpen,
                },
              )}
              onClick={() => {
                setCurrentSource(recording.filepath)
                setCurrentUrl(recording.url)
                setIsPlaying(true)
              }}
            >
              <MdPlayArrow />
            </Button>
            <div
              className={clsx('absolute top-0 right-full z-50', {
                'hidden opacity-0': !isOptionsMenuOpen,
                'flex opacity-100': isOptionsMenuOpen,
              })}
            >
              <ul
                className={clsx(
                  'relative size-full flex-col gap-2 rounded-md bg-white p-1 text-left shadow-lg transition-opacity ease-out dark:bg-zinc-900',
                  {
                    'opacity-0': !isOptionsMenuOpen,
                    'opacity-100': isOptionsMenuOpen,
                  },
                )}
              >
                <li>
                  <Button
                    className="flex size-full gap-2 rounded-sm p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    onClick={() => {
                      setIsOptionsMenuOpen(false)
                      onOpenEditor()
                    }}
                  >
                    <MdEdit /> Edit
                  </Button>
                </li>
                {recording.blob && canPin && (
                  <li>
                    <Button
                      className="flex size-full gap-2 rounded-sm p-2 whitespace-nowrap hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      title={
                        pinState === 'pinned'
                          ? 'Stop keeping this recording on this device'
                          : 'Keep this recording playable with the host offline'
                      }
                      disabled={pinState === 'pinning'}
                      onClick={async () => {
                        setIsOptionsMenuOpen(false)
                        if (pinState === 'pinned') {
                          await unpin(automergeUrl)
                          return
                        }
                        if (recording.blob) {
                          await pin(
                            automergeUrl,
                            recording.blob,
                            recording.statements,
                          )
                        }
                      }}
                    >
                      {pinState === 'pinned' ? (
                        <>
                          <MdFileDownloadOff /> Clear from cache
                        </>
                      ) : (
                        <>
                          <MdDownload />{' '}
                          {pinState === 'pinning'
                            ? 'Downloading…'
                            : 'Keep offline'}
                        </>
                      )}
                    </Button>
                  </li>
                )}
                {(appContext.type === 'electron-client' ||
                  blobEndpoints.length > 0) && (
                  <li>
                    <Button
                      className="flex size-full gap-2 rounded-sm p-2 hover:bg-zinc-100 hover:text-rose-500 dark:hover:bg-zinc-800"
                      onClick={async () => {
                        if (appContext.type === 'electron-client') {
                          const deleteRecordingResponse =
                            await appContext.ipc.send<IpcResponse>(
                              'storage:delete-recording',
                              {
                                data: {
                                  filepath: recording.filepath,
                                  hash: recording.blob?.hash,
                                  statements: recording.statements ?? [],
                                  docUrl: recording.url,
                                },
                              },
                            )
                          if (!deleteRecordingResponse.success) {
                            console.error(deleteRecordingResponse.error)
                            if (
                              !deleteRecordingResponse.error.message.includes(
                                'ENOENT',
                              )
                            ) {
                              setIsOptionsMenuOpen(false)
                              return
                            }
                            // If the file doesn't exist, remove it from the list
                          }
                        }
                        if (recording.blob) {
                          // Release the claim on every host that is not this
                          // device's own store. The electron delete above
                          // reaches only the embedded one, and a desktop in
                          // remote mode can be holding a claim on a second
                          // host. A guest deliberately cannot delete the host
                          // user's own audio file. The host unlinks the bytes
                          // once no document references them.
                          const remoteEndpoints = blobEndpoints.filter(
                            (endpoint) => !endpoint.local,
                          )
                          // Statements are stored next to the audio and
                          // released with it.
                          for (const hash of [
                            recording.blob.hash,
                            ...(recording.statements ?? []),
                          ]) {
                            await deleteBlobEverywhere(
                              remoteEndpoints,
                              hash,
                              recording.url,
                            )
                          }
                          await unpin(automergeUrl)
                        }
                        onDelete(automergeUrl)
                        setIsOptionsMenuOpen(false)
                      }}
                    >
                      <MdOutlineRemoveCircleOutline /> Delete
                    </Button>
                  </li>
                )}
              </ul>
            </div>
          </div>
        </div>
      </div>
      <Backdrop
        title="Close menu"
        isOpen={isOptionsMenuOpen}
        onClose={handleCloseMenu}
      />
    </>
  )
}

function LibraryListItemSkeleton() {
  return (
    <div className="flex w-full p-4">
      <div className="flex w-full flex-col gap-4">
        <div className="bg-subtle mb-1 h-5 w-40 animate-pulse rounded p-1" />
        <div className="flex gap-4">
          <div className="bg-subtle h-3 w-12 animate-pulse rounded" />
          <div className="bg-subtle h-3 w-40 animate-pulse rounded" />
        </div>
        <div className="bg-subtle h-3 w-64 animate-pulse rounded" />
      </div>
      <div className="p-2 not-pointer-coarse:hidden">
        <MdPlayArrow className="fill-subtle animate-pulse" />
      </div>
    </div>
  )
}

function Editor({
  automergeUrl,
  onClose,
}: {
  automergeUrl: AutomergeUrl | null
  onClose: () => void
}) {
  const appContext = useAppContext()
  const [recording, changeRecording] = useDocument<Recording>(
    automergeUrl ?? undefined,
  )
  const [hasErrors, setHasErrors] = useState(false)

  if (!recording) {
    return <div className="" />
  }

  return (
    <div className="flex size-full flex-col gap-2">
      <div className="flex justify-between">
        <EditableText
          text={recording.name}
          inputType="text"
          id="recording-name"
          name="recording-name"
          title="Edit recording name"
          onEdit={(newName) => {
            changeRecording((recording) => {
              recording.name = newName
            })
          }}
        >
          <p className="max-w-52 overflow-x-hidden p-1 text-nowrap text-ellipsis">
            {recording.name}
          </p>
        </EditableText>
        <Button
          className="rounded-full p-2 hover:text-green-500 disabled:text-zinc-400 disabled:hover:bg-transparent"
          title="Save changes"
          disabled={hasErrors}
          onClick={() => !hasErrors && onClose()}
        >
          <MdCheck />
        </Button>
      </div>
      <div className="flex w-full flex-col gap-2 text-xs">
        <EditableText
          text={recording.filename}
          inputType="text"
          id="recording-filename"
          name="recording-filename"
          title="Edit recording filename"
          onEdit={async (newName) => {
            if (appContext.type !== 'electron-client') {
              return
            }
            const editFilenameResponse =
              await appContext.ipc.send<EditRecordingResponse>(
                'storage:edit-recording',
                { data: { filename: newName, filepath: recording.filepath } },
              )
            if (!editFilenameResponse.success) {
              console.error(editFilenameResponse.error)
              return
            }
            changeRecording((recording) => {
              recording.filename = newName
              recording.filepath = editFilenameResponse.data.filepath
            })
          }}
          validate={(value) => {
            const hasErrors = /[^a-z0-9\s_@()-]/i.test(value)
            setHasErrors(hasErrors)
            return hasErrors ? 'Invalid characters' : undefined
          }}
          hasErrors={hasErrors}
        >
          <p className="w-fit p-1">{recording.filepath}</p>
        </EditableText>
      </div>
      <div className="flex flex-col gap-2 text-xs">
        <EditableText
          text={recording.description ?? ''}
          inputType="textarea"
          id="recording-description"
          name="recording-description"
          title="Edit recording description"
          onEdit={(value) =>
            changeRecording((recording) => {
              recording.description = value
            })
          }
        >
          <p className="size-full h-20 overflow-y-auto p-1 whitespace-pre-line">
            {(recording.description &&
              recording.description?.length > 0 &&
              recording.description) ||
              'Add a description'}
          </p>
        </EditableText>
      </div>
    </div>
  )
}

function EditableText({
  text,
  id,
  name,
  label,
  title,
  inputType,
  onEdit,
  hasErrors,
  validate,
  children,
}: {
  text: string
  id: string
  name: string
  inputType: 'text' | 'textarea'
  label?: string
  title?: string
  onEdit: (text: string) => void
  hasErrors?: boolean
  validate?: (text: string) => string | undefined
  children: React.ReactNode
}) {
  const previousTextRef = useRef(text)
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null)
  const [isEditing, setIsEditing] = useState(false)
  const [editedText, setEditedText] = useState(text)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!textAreaRef.current || !isEditing) {
      return
    }

    const cursorPosition = textAreaRef.current.value.length
    textAreaRef.current.setSelectionRange(cursorPosition, cursorPosition)
    textAreaRef.current.scrollBy(0, textAreaRef.current.scrollHeight)
  }, [isEditing])

  const handleChange = (
    event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    setError(undefined)

    if (typeof validate !== 'function') {
      setEditedText(event.target.value)
      onEdit(event.target.value)
      return
    }

    const error = validate(event.target.value)

    if (!error) {
      setEditedText(event.target.value)
      onEdit(event.target.value)
      return
    }

    setError(error)
    setEditedText(event.target.value)
  }

  return isEditing ? (
    <div className="flex w-full flex-col justify-center">
      <label
        htmlFor={id}
        className={clsx(
          'bg-white text-sm transition-all peer-placeholder-shown:text-black dark:bg-zinc-900',
          {
            'text-zinc-400 peer-focus:text-zinc-400':
              error === undefined && label !== undefined,
            'h-0 translate-y-full opacity-0':
              error === undefined && label === undefined,
            'h-4 translate-y-0 text-rose-500 opacity-100 peer-focus:text-rose-500':
              error !== undefined,
          },
        )}
      >
        {error ?? label}
      </label>
      {inputType === 'text' ? (
        <input
          type="text"
          className="peer w-full p-1 text-zinc-800 placeholder-transparent outline-hidden dark:bg-zinc-900 dark:text-white"
          name={name}
          id={id}
          defaultValue={editedText}
          autoFocus={true}
          onChange={handleChange}
          onBlur={() => {
            if (!editedText) {
              setEditedText(previousTextRef.current)
            }
            if (!hasErrors && editedText && editedText.length > 0) {
              onEdit(editedText)
              setIsEditing(false)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              if (!hasErrors && editedText && editedText.length > 0) {
                setIsEditing(false)
              }
            }
          }}
        />
      ) : (
        <textarea
          ref={textAreaRef}
          className="size-full h-20 p-1 text-zinc-800 outline-hidden dark:bg-zinc-900 dark:text-white"
          autoFocus={true}
          id="description"
          name="description"
          defaultValue={text}
          rows={5}
          onChange={handleChange}
          onBlur={() => {
            if (!editedText) {
              setEditedText(previousTextRef.current)
            }
            if (!hasErrors) {
              onEdit(editedText)
            }
            setIsEditing(false)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              if (!hasErrors && editedText && editedText.length > 0) {
                onEdit(editedText)
              }
              setIsEditing(false)
            }
          }}
        />
      )}
    </div>
  ) : (
    <Button
      className="justify-start text-left"
      title={title}
      onClick={() => setIsEditing(true)}
    >
      {children}
    </Button>
  )
}

function Backdrop({
  isOpen,
  title = 'Close',
  onClose,
}: {
  isOpen: boolean
  title?: string
  onClose: () => void
}) {
  useEffect(() => {
    if (!isOpen) {
      return
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose()
      }
    }
    document.addEventListener('keydown', onEscape)

    return () => {
      document.removeEventListener('keydown', onEscape)
    }
  }, [isOpen, onClose])

  return (
    <div
      role="presentation"
      title={isOpen ? title : ''}
      className={clsx(
        'bg-scrim fixed top-0 left-0 flex h-full w-screen touch-none transition-opacity ease-in-out',
        {
          'hidden opacity-0': !isOpen,
          'z-40 opacity-100': isOpen,
        },
      )}
      onClick={() => onClose()}
    />
  )
}
