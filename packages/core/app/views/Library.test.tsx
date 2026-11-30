import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  render,
  screen,
  cleanup,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AutomergeUrl } from '@automerge/automerge-repo'
import { AppContextProvider, type AppContextValue } from '@/context/AppContext'
import { BlobProvider } from '@/context/BlobContext'
import { PinProvider } from '@/context/PinContext'
import { PortalContainer, PortalsProvider } from '@/context/PortalsContext'
import type { BlobEndpoint } from '@/blobClient'
import type { IpcService } from '@/IpcService'
import type { Recording, RootDocument } from '@/types'
import { AggregatesProvider } from '@/context/AggregatesContext'
import {
  createDeviceCertificate,
  createDeviceRevocation,
  createDeviceVouch,
  createHostReceipt,
  createRecordingClaim,
  createSessionRecord,
  createTape,
  createTapeConfirmation,
  createVouchRequest,
  encodeSignedStatement,
  exportPublicKey,
  generateSigningKeyPair,
  keyFingerprint,
  statementAddress,
  statementBytes,
  type Signed,
} from '@tapes-monorepo/provenance'
import { clearStatementCache } from '@/recordingProvenance'
import { trustHost } from '@/trustedHosts'
import { Library } from './Library'

const REPO_URL = 'automerge:repo' as AutomergeUrl
const RECORDING_URL = 'automerge:recording' as AutomergeUrl

const HASH = 'a'.repeat(64)
const ENDPOINT: BlobEndpoint = {
  baseUrl: 'http://127.0.0.1:9001',
  token: 'pair-token',
}

/** This device's own embedded host: the bytes are already on its disk. */
const LOCAL_ENDPOINT: BlobEndpoint = {
  baseUrl: 'http://127.0.0.1:9001',
  token: 'host-token',
  local: true,
}

/** A server the desktop app syncs with but does not host. */
const REMOTE_ENDPOINT: BlobEndpoint = {
  baseUrl: 'https://sync.example.com',
  token: 'pair-token',
}

const baseRecording: Recording = {
  url: RECORDING_URL,
  filename: 'take-one.wav',
  filepath: '/recordings/take-one.wav',
  name: 'Take one',
  duration: 4,
  id: 'take-one',
}

// Reassigned per test so the mocked useDocument can serve different shapes.
let recording: Recording = baseRecording

const withBlob = (): Recording => ({
  ...baseRecording,
  blob: { hash: HASH, size: 1024, mimeType: 'audio/wav', ext: '.wav' },
})

const webContext: AppContextValue = {
  type: 'web-client',
  worker: {} as unknown as Worker,
}

const electronContext = (send = vi.fn()): AppContextValue => ({
  type: 'electron-client',
  ipc: { send } as unknown as IpcService,
})

/**
 * A storage worker that answers every request successfully, echoing the
 * request id core's callWorker tags messages with. Enough for the cache writes
 * that pinning performs; the OPFS behaviour itself is the worker's own.
 */
const respondingWorker = (): Worker => {
  const postMessage = vi.fn()
  return {
    postMessage,
    addEventListener: (
      _type: string,
      listener: (event: MessageEvent) => void,
    ) => {
      queueMicrotask(() => {
        const sent = postMessage.mock.calls.at(-1)?.[0]
        listener(
          new MessageEvent('message', {
            data: {
              type: `${sent?.type}:response`,
              requestId: sent?.payload?.requestId,
              success: true,
              payload: {},
            },
          }),
        )
      })
    },
    removeEventListener: vi.fn(),
  } as unknown as Worker
}

// isValidAutomergeUrl gates whether Library passes the url to useDocument; the
// stub urls above aren't real Automerge urls, so force it true.
vi.mock('@automerge/automerge-repo', () => ({
  isValidAutomergeUrl: () => true,
}))

// Shared by both call sites (Library + LibraryListItem) so a test can assert
// that nothing wrote to the synced document.
const changeDocument = vi.fn()

// One repo doc holding a single recording, and the recording doc itself.
// Branch on the url so both call sites resolve.
// Handles for the repo walk that lists a revocation on other recordings.
// Reassigned per test.
let repoHandles: Record<string, unknown> = {}
// The root document, reassigned per test so a test can list tapes on it.
let rootDoc: RootDocument = { recordings: [RECORDING_URL] }

vi.mock('@automerge/automerge-repo-react-hooks', () => ({
  useDocument: (url?: AutomergeUrl) => {
    if (url === REPO_URL) {
      return [rootDoc, changeDocument]
    }
    return [recording, changeDocument]
  },
  useRepo: () => ({
    find: (url: string) => {
      const handle = repoHandles[url]
      return handle
        ? Promise.resolve(handle)
        : Promise.reject(new Error(`No handle for ${url}`))
    },
  }),
}))

// The key this device signs with, as its backend reports it. Undefined unless
// a test sets it.
let localDeviceKey: string | undefined
vi.mock('@/localDeviceKey', () => ({
  readLocalDeviceKey: () => Promise.resolve(localDeviceKey),
}))

// The person key on this device, as its worker reports it. None unless a test
// sets it.
let localPersonKey: string | undefined
// The revocation the worker would sign, set by the tests that revoke.
let signedRevocation: string | undefined
// The tape confirmation the worker would sign, set by the tests that confirm.
let signedTapeConfirmation: string | undefined
// The tape the worker would sign, and the drafts core asked it to sign.
let signedTape: string | undefined
const signedDrafts: unknown[] = []
vi.mock('@/personKey', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/personKey')>()),
  signDeviceRevocation: () =>
    signedRevocation
      ? Promise.resolve(signedRevocation)
      : Promise.reject(new Error('No person key')),
  signTapeConfirmation: () =>
    signedTapeConfirmation
      ? Promise.resolve(signedTapeConfirmation)
      : Promise.reject(new Error('No person key')),
  // Records the draft core passed, so a test can check what was signed.
  signTape: (_context: unknown, draft: unknown) => {
    signedDrafts.push(draft)
    return signedTape
      ? Promise.resolve(signedTape)
      : Promise.reject(new Error('No person key'))
  },
  readPersonKeyStatus: () =>
    Promise.resolve(
      localPersonKey
        ? {
            exists: true,
            publicKey: localPersonKey,
            certificate: '',
            certificateAddress: '',
          }
        : { exists: false },
    ),
}))

vi.mock('@/utils', () => ({
  useRequiredAutomergeUrl: () => ({ automergeUrl: REPO_URL }),
}))

// Applies to every test in the file, so a tape listed by one does not leak.
beforeEach(() => {
  rootDoc = { recordings: [RECORDING_URL] }
})

vi.mock('@/context/AudioPlayerContext', () => ({
  useAudioPlayer: () => ({
    currentUrl: undefined,
    setCurrentSource: vi.fn(),
    setCurrentUrl: vi.fn(),
    setIsPlaying: vi.fn(),
  }),
}))

const renderLibrary = (
  appContext: AppContextValue = webContext,
  endpoints: readonly BlobEndpoint[] = [],
) =>
  render(
    <AppContextProvider value={appContext}>
      <BlobProvider endpoints={endpoints}>
        <PinProvider>
          <PortalsProvider>
            <div data-testid="editor-slot">
              <PortalContainer containerRefKey="editorPortal" />
            </div>
            <Library />
          </PortalsProvider>
        </PinProvider>
      </BlobProvider>
    </AppContextProvider>,
  )

describe('LibraryListItem controls visibility (touch vs mouse)', () => {
  beforeEach(() => {
    cleanup()
    recording = baseRecording
  })

  // Both controls the fix touched. On a fine-pointer (mouse) screen they stay
  // hidden until hover; on a screen with no fine pointer (touch) they must be
  // visible at rest — which is the bug the fix addresses.
  const controls = ['Options', 'Play recording'] as const

  it.each(controls)(
    'the %s button is forced visible where there is no fine pointer',
    (title) => {
      renderLibrary()
      expect(screen.getByTitle(title)).toHaveClass('pointer-none:opacity-100')
    },
  )

  it.each(controls)(
    'the %s button stays hover-revealed on fine-pointer devices',
    (title) => {
      renderLibrary()
      expect(screen.getByTitle(title)).toHaveClass('pointer-fine:opacity-0')
    },
  )

  it.each(controls)(
    'the %s button carries no unconditional opacity-0 (regression guard)',
    (title) => {
      renderLibrary()
      const classes = screen.getByTitle(title).className.split(/\s+/)
      expect(classes).not.toContain('opacity-0')
    },
  )
})

describe('offline pinning', () => {
  beforeEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllGlobals()
    recording = baseRecording
  })

  it('offers no pin control when the recording has no stored audio', async () => {
    renderLibrary(webContext, [ENDPOINT])
    await userEvent.click(screen.getByTitle('Options'))

    expect(screen.queryByText('Keep offline')).not.toBeInTheDocument()
  })

  it('offers no pin control when there is no host to fetch from', async () => {
    recording = withBlob()
    renderLibrary(webContext, [])
    await userEvent.click(screen.getByTitle('Options'))

    expect(screen.queryByText('Keep offline')).not.toBeInTheDocument()
  })

  // Every blob this device can fetch is already permanently on its own disk,
  // so a pin would promise nothing the desktop app doesn't already deliver.
  it('offers no pin control when the only host is this device itself', async () => {
    recording = withBlob()
    renderLibrary(electronContext(), [LOCAL_ENDPOINT])
    await userEvent.click(screen.getByTitle('Options'))

    expect(screen.queryByText('Keep offline')).not.toBeInTheDocument()
  })

  // But a desktop app syncing with a server it does not host can be looking at
  // bytes it does not have, which is a real reason to keep a copy.
  it('offers the pin control on the desktop app when a host other than this one holds the bytes', async () => {
    recording = withBlob()
    renderLibrary(electronContext(), [LOCAL_ENDPOINT, REMOTE_ENDPOINT])
    await userEvent.click(screen.getByTitle('Options'))

    expect(screen.getByText('Keep offline')).toBeInTheDocument()
  })

  it('downloads the audio and records the pin on this device', async () => {
    recording = withBlob()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('audio', { status: 200 })),
    )

    renderLibrary({ type: 'web-client', worker: respondingWorker() }, [
      ENDPOINT,
    ])
    await userEvent.click(screen.getByTitle('Options'))
    await userEvent.click(screen.getByText('Keep offline'))

    await waitFor(() => {
      const pins = JSON.parse(localStorage.getItem('tapes.pins') ?? '{}')
      expect(pins).toHaveProperty(RECORDING_URL)
      expect(pins[RECORDING_URL].hash).toBe(HASH)
    })
  })

  // Pins are a fact about this device, not about the root document. The
  // mocked useDocument hands every caller the same change fn, so if a pin ever
  // wrote to the doc it would show up here.
  it('never writes pin state into the synced document', async () => {
    recording = withBlob()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('audio', { status: 200 })),
    )

    renderLibrary({ type: 'web-client', worker: respondingWorker() }, [
      ENDPOINT,
    ])
    await userEvent.click(screen.getByTitle('Options'))
    await userEvent.click(screen.getByText('Keep offline'))

    await waitFor(() =>
      expect(localStorage.getItem('tapes.pins')).not.toBeNull(),
    )
    expect(changeDocument).not.toHaveBeenCalled()
  })
})

describe('deleting', () => {
  beforeEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllGlobals()
    recording = withBlob()
  })

  it('lets a web guest release the host copy of a recording it never made', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    renderLibrary(webContext, [ENDPOINT])
    await userEvent.click(screen.getByTitle('Options'))
    await userEvent.click(screen.getByText('Delete'))

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain(`/blobs/${HASH}`)
    expect(init.method).toBe('DELETE')
  })

  it('sends the hash alongside the filepath so electron can reclaim the bytes', async () => {
    const send = vi.fn().mockResolvedValue({ success: true })

    renderLibrary(electronContext(send), [LOCAL_ENDPOINT])
    await userEvent.click(screen.getByTitle('Options'))
    await userEvent.click(screen.getByText('Delete'))

    await waitFor(() => expect(send).toHaveBeenCalled())
    expect(send).toHaveBeenCalledWith('storage:delete-recording', {
      data: {
        filepath: '/recordings/take-one.wav',
        hash: HASH,
        statements: [],
        docUrl: RECORDING_URL,
      },
    })
  })

  it('releases the statements along with the audio', async () => {
    const claimHash = 'c'.repeat(64)
    const receiptHash = 'd'.repeat(64)
    recording = { ...withBlob(), statements: [claimHash, receiptHash] }
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    renderLibrary(webContext, [ENDPOINT])
    await userEvent.click(screen.getByTitle('Options'))
    await userEvent.click(screen.getByText('Delete'))

    // The row also fetches the statements to check them. Count only deletes.
    const deletes = () =>
      fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
      )
    await waitFor(() => expect(deletes()).toHaveLength(3))
    const released = deletes().map(([url]) => url as string)
    expect(released).toEqual([
      expect.stringContaining(`/blobs/${HASH}?`),
      expect.stringContaining(`/blobs/${claimHash}?`),
      expect.stringContaining(`/blobs/${receiptHash}?`),
    ])
  })

  // The IPC delete above reaches only the embedded store, so a desktop app in
  // remote mode would otherwise leave its claim standing on the other host.
  it('also releases the claim on a host the desktop app does not run', async () => {
    const send = vi.fn().mockResolvedValue({ success: true })
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    renderLibrary(electronContext(send), [LOCAL_ENDPOINT, REMOTE_ENDPOINT])
    await userEvent.click(screen.getByTitle('Options'))
    await userEvent.click(screen.getByText('Delete'))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain(`https://sync.example.com/blobs/${HASH}`)
    expect(init.method).toBe('DELETE')
  })
})

describe('playback numbers on a row', () => {
  beforeEach(() => {
    cleanup()
    recording = baseRecording
    vi.unstubAllGlobals()
  })

  const renderWithHost = (fetchImpl: () => Promise<Response>) => {
    vi.stubGlobal('fetch', fetchImpl)
    return render(
      <AppContextProvider value={webContext}>
        <BlobProvider endpoints={[]}>
          <PinProvider>
            <AggregatesProvider
              target={{ kind: 'http', baseUrl: 'http://127.0.0.1:9001' }}
            >
              <PortalsProvider>
                <Library />
              </PortalsProvider>
            </AggregatesProvider>
          </PinProvider>
        </BlobProvider>
      </AppContextProvider>,
    )
  }

  const answering = (plays: number, averageCompletion: number) => () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          aggregates: [
            { recordingUrl: RECORDING_URL, plays, averageCompletion },
          ],
          generatedAt: '2026-09-05T10:00:00.000Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

  it('shows the numbers next to the duration once the host answers', async () => {
    renderWithHost(answering(12, 0.625))

    expect(
      await screen.findByText('12 plays · 63% complete on average'),
    ).toBeInTheDocument()
  })

  it('shows nothing rather than a zero when no host has answered', () => {
    renderLibrary()

    expect(screen.getByText('Plays unknown')).toBeInTheDocument()
  })
})

// The backdrop behind the name editor. It is a click target, not a control:
// it carries no label of its own and duplicates the editor's own close button,
// so exposing it as a button puts an unnamed stop in the tab order.
describe('the editor backdrop', () => {
  beforeEach(() => {
    recording = baseRecording
    cleanup()
  })

  const openEditor = async () => {
    const user = userEvent.setup()
    renderLibrary()
    // The editor panel carries a field by the same name. The row's control
    // is the button, and its accessible name is the recording's.
    const openControl = screen
      .getAllByTitle('Edit recording name')
      .find((element) => element.tagName === 'BUTTON')!
    await user.click(openControl)
    await screen.findByTitle('Close editor')
    return user
  }

  // The panel sits in App's bottom dock, above the player, rather than
  // floating over the list, so it goes into the slot App registers.
  it('opens the editor panel in the editor slot', async () => {
    await openEditor()

    const slot = screen.getByTestId('editor-slot')
    expect(within(slot).getByTitle('Save changes')).toBeInTheDocument()
  })

  it('is not offered as a control of its own', async () => {
    await openEditor()

    expect(
      screen.queryByRole('button', { name: 'Close editor' }),
    ).not.toBeInTheDocument()
    expect(screen.getByTitle('Close editor')).toBeInTheDocument()
  })

  it('closes the editor when clicked', async () => {
    const user = await openEditor()

    await user.click(screen.getByTitle('Close editor'))

    await waitFor(() =>
      expect(screen.queryByTitle('Close editor')).not.toBeInTheDocument(),
    )
  })

  // Clicking away is the mouse gesture. Escape is the one a keyboard has, and
  // it is the only way out now that the backdrop takes no focus.
  it('closes the editor on Escape', async () => {
    const user = await openEditor()

    await user.keyboard('{Escape}')

    await waitFor(() =>
      expect(screen.queryByTitle('Close editor')).not.toBeInTheDocument(),
    )
  })
})

// The wording for each provenance state. The statements are really signed and
// really checked. Only the host serving them is faked.
describe('provenance on a row', () => {
  const STARTED_AT = '2026-10-05T12:00:00.000Z'
  const ENDED_AT = '2026-10-05T12:03:00.000Z'
  const RECEIVED_AT = '2026-10-05T12:03:02.000Z'
  const audio = { hash: HASH, size: 1024, mimeType: 'audio/wav' }

  let deviceKeys: CryptoKeyPair
  let hostKeys: CryptoKeyPair

  beforeEach(async () => {
    cleanup()
    clearStatementCache()
    localStorage.clear()
    vi.unstubAllGlobals()
    localDeviceKey = undefined
    localPersonKey = undefined
    signedRevocation = undefined
    repoHandles = {}
    deviceKeys = await generateSigningKeyPair()
    hostKeys = await generateSigningKeyPair()
  })

  const claimFor = (
    keys: CryptoKeyPair,
    details: {
      sessionId?: string
      blob?: typeof audio
      deviceCert?: string
    } = {},
  ) =>
    createRecordingClaim(
      {
        blob: details.blob ?? audio,
        startedAt: STARTED_AT,
        endedAt: ENDED_AT,
        sessionId: details.sessionId,
        deviceCert: details.deviceCert,
      },
      keys,
    )

  /** A claim by `deviceKeys`, certified by a new person key. */
  const certifiedClaim = async () => {
    const personKeys = await generateSigningKeyPair()
    const certificate = await createDeviceCertificate(
      {
        deviceKey: await exportPublicKey(deviceKeys.publicKey),
        deviceLabel: 'Pixel · Chrome',
        issuedAt: new Date('2026-10-01T09:00:00.000Z'),
      },
      personKeys,
    )
    const claim = await claimFor(deviceKeys, {
      deviceCert: await statementAddress(certificate),
    })
    return {
      claim,
      certificate,
      personKey: await exportPublicKey(personKeys.publicKey),
    }
  }

  /** A claim by `deviceKeys`, vouched for as Sam by `hostKeys`. */
  const vouchedClaim = async () => {
    const personKeys = await generateSigningKeyPair()
    const request = await createVouchRequest(
      {
        personKey: await exportPublicKey(personKeys.publicKey),
        deviceLabel: 'Pixel · Chrome',
      },
      deviceKeys,
    )
    const vouch = await createDeviceVouch(
      {
        request: request.payload,
        hostLabel: 'Studio Mac',
        personName: 'Sam',
        method: 'operator',
        firstCertificate: 'c'.repeat(64),
        vouchedAt: new Date('2026-10-05T11:50:00.000Z'),
      },
      hostKeys,
    )
    const claim = await claimFor(deviceKeys, {
      deviceCert: await statementAddress(vouch),
    })
    return {
      claim,
      vouch,
      receipt: await createHostReceipt(claim, hostKeys, new Date(RECEIVED_AT)),
      hostKey: await exportPublicKey(hostKeys.publicKey),
    }
  }

  /** Serves these statements from the host, and a 404 for anything else. */
  const showRow = async (
    statements: Signed<unknown>[],
    listed: string[] = [],
    appContext: AppContextValue = webContext,
  ) => {
    const served = new Map<string, Uint8Array>()
    for (const statement of statements) {
      served.set(await statementAddress(statement), statementBytes(statement))
    }
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        // A copied statement. The caller reads the address off its own bytes.
        if (init?.method === 'POST') {
          return Promise.resolve(
            Response.json(
              {
                hash: '0'.repeat(64),
                size: 0,
                mimeType: 'application/json',
                ext: '.json',
                statements: [],
              },
              { status: 201 },
            ),
          )
        }
        const hash = String(url).split('/').at(-1) ?? ''
        const bytes = served.get(hash)
        return Promise.resolve(
          bytes
            ? new Response(bytes.slice(), { status: 200 })
            : new Response(null, { status: 404 }),
        )
      }),
    )
    recording = {
      ...withBlob(),
      statements: [...served.keys(), ...listed],
    }
    renderLibrary(appContext, [ENDPOINT])
  }

  const details = () => document.querySelector('details')

  it('says so when a recording was never signed', async () => {
    recording = withBlob()
    renderLibrary(webContext, [ENDPOINT])

    expect(
      await screen.findByText(
        'Not signed. There is no record of which device made it.',
      ),
    ).toBeInTheDocument()
  })

  it('names the device by fingerprint and the host by its receipt time', async () => {
    const claim = await claimFor(deviceKeys)
    const receipt = await createHostReceipt(
      claim,
      hostKeys,
      new Date(RECEIVED_AT),
    )
    const fingerprint = await keyFingerprint(claim.payload.deviceKey)

    await showRow([claim, receipt])

    expect(
      await screen.findByText(`Recorded on device ${fingerprint}`, {
        exact: false,
      }),
    ).toHaveTextContent(/received by the host/)
    expect(details()).toHaveTextContent(
      /Started .* and ended .*, by the recording device's clock\./,
    )
    expect(details()).toHaveTextContent(/Received .*, by the host's clock\./)
    expect(details()).toHaveTextContent(
      'Which host signed the receipt is not checked yet.',
    )
    const times = [...details()!.querySelectorAll('time')].map((time) =>
      time.getAttribute('dateTime'),
    )
    expect(times).toEqual(
      expect.arrayContaining([STARTED_AT, ENDED_AT, RECEIVED_AT]),
    )
  })

  it('says "this device" for a claim signed with the local key', async () => {
    const claim = await claimFor(deviceKeys)
    const receipt = await createHostReceipt(
      claim,
      hostKeys,
      new Date(RECEIVED_AT),
    )
    localDeviceKey = claim.payload.deviceKey

    await showRow([claim, receipt])

    expect(
      await screen.findByText('Recorded on this device', { exact: false }),
    ).toBeInTheDocument()
  })

  it('does not present a self-signed receipt as separate confirmation', async () => {
    const claim = await claimFor(hostKeys)
    const receipt = await createHostReceipt(
      claim,
      hostKeys,
      new Date(RECEIVED_AT),
    )
    localDeviceKey = claim.payload.deviceKey

    await showRow([claim, receipt])

    expect(
      await screen.findByText('Recorded by the host, on this device.'),
    ).toBeInTheDocument()
    expect(details()).toHaveTextContent(
      'The host recorded this itself and signed its own receipt, so the receipt is not separate confirmation.',
    )
    expect(details()).toHaveTextContent(/by the host's clock/)
  })

  it('names the person and the certified device label', async () => {
    const { claim, certificate, personKey } = await certifiedClaim()
    const receipt = await createHostReceipt(
      claim,
      hostKeys,
      new Date(RECEIVED_AT),
    )
    const fingerprint = await keyFingerprint(personKey)

    await showRow([claim, receipt, certificate])

    expect(
      await screen.findByText(
        `Recorded by person ${fingerprint} on “Pixel · Chrome”`,
        { exact: false },
      ),
    ).toHaveTextContent(/received by the host/)
    expect(details()).toHaveTextContent(
      `The key of person ${fingerprint} certified the recording device as “Pixel · Chrome”`,
    )
  })

  it('names a vouched person together with the host that vouched', async () => {
    const { claim, vouch, receipt } = await vouchedClaim()

    await showRow([claim, receipt, vouch])

    expect(
      await screen.findByText(
        'Recorded by Sam, vouched by Studio Mac on “Pixel · Chrome”',
        { exact: false },
      ),
    ).toBeInTheDocument()
    expect(details()).toHaveTextContent(
      'The host “Studio Mac” vouched for the recording device “Pixel · Chrome” as Sam, confirmed in person',
    )
    expect(details()).toHaveTextContent(
      "The person's own key has not certified this device.",
    )
  })

  describe('a vouch from a host this reader trusts', () => {
    it('names the person without the host that vouched', async () => {
      const { claim, vouch, receipt, hostKey } = await vouchedClaim()
      trustHost({ hostKey, hostLabel: 'Studio Mac' })

      await showRow([claim, receipt, vouch])

      expect(
        await screen.findByText('Recorded by Sam on “Pixel · Chrome”', {
          exact: false,
        }),
      ).toBeInTheDocument()
      expect(details()).toHaveTextContent(
        'You trust that host, so this counts as Sam.',
      )
      // The vouch is still a vouch. What changed is who is believed.
      expect(details()).toHaveTextContent(
        "The person's own key has not certified this device.",
      )
    })

    it('offers no way to trust it twice', async () => {
      const { claim, vouch, receipt, hostKey } = await vouchedClaim()
      trustHost({ hostKey, hostLabel: 'Studio Mac' })

      await showRow([claim, receipt, vouch], [], electronContext())
      await screen.findByText('Recorded by Sam on “Pixel · Chrome”', {
        exact: false,
      })

      expect(screen.queryByText('Trust this host')).not.toBeInTheDocument()
    })
  })

  describe('trusting the host that vouched', () => {
    it('counts the vouch as the person once the operator trusts the host', async () => {
      const { claim, vouch, receipt, hostKey } = await vouchedClaim()

      await showRow([claim, receipt, vouch], [], electronContext())
      await userEvent.click(await screen.findByText('Trust this host'))

      expect(
        await screen.findByText('Recorded by Sam on “Pixel · Chrome”', {
          exact: false,
        }),
      ).toBeInTheDocument()
      expect(
        JSON.parse(localStorage.getItem('tapes.trustedHosts') ?? '{}'),
      ).toHaveProperty(hostKey)
    })

    // Which hosts count decides what the recordings a host holds say about
    // people. A guest reads the vouch but does not make that call.
    it('is not offered to a guest', async () => {
      const { claim, vouch, receipt } = await vouchedClaim()

      await showRow([claim, receipt, vouch])
      await screen.findByText('Recorded by Sam, vouched by Studio Mac', {
        exact: false,
      })

      expect(screen.queryByText('Trust this host')).not.toBeInTheDocument()
    })

    // A certificate is the person's own signature, so there is no host in it
    // for the operator to trust.
    it('is not offered for a certified device', async () => {
      const { claim, certificate } = await certifiedClaim()

      await showRow([claim, certificate], [], electronContext())
      await screen.findByText(/^Signed by/)

      expect(screen.queryByText('Trust this host')).not.toBeInTheDocument()
    })
  })

  it('says "you" for the person key on this device', async () => {
    const { claim, certificate, personKey } = await certifiedClaim()
    localDeviceKey = claim.payload.deviceKey
    localPersonKey = personKey

    await showRow([claim, certificate])

    expect(
      await screen.findByText(
        'Signed by you on this device. The host did not confirm when it arrived.',
      ),
    ).toBeInTheDocument()
    expect(details()).toHaveTextContent(
      /Your person key certified the recording device as “Pixel · Chrome”/,
    )
  })

  it('marks a claim without a receipt as signed on the device only', async () => {
    const claim = await claimFor(deviceKeys)
    localDeviceKey = claim.payload.deviceKey

    await showRow([claim])

    expect(
      await screen.findByText(
        'Signed on this device. The host did not confirm when it arrived.',
      ),
    ).toBeInTheDocument()
    expect(details()).toHaveTextContent(/by the recording device's clock/)
    expect(details()).not.toHaveTextContent(/host's clock/)
  })

  it('shows the session from the claim', async () => {
    await showRow([await claimFor(deviceKeys, { sessionId: 'session-42' })])

    await screen.findByText(/^Signed on/)
    expect(details()).toHaveTextContent('Session session-42.')
  })

  it('shows the signed session record with its devices', async () => {
    const claim = await claimFor(deviceKeys, { sessionId: 'session-42' })
    const guestKey = await exportPublicKey(
      (await generateSigningKeyPair()).publicKey,
    )
    const record = await createSessionRecord(
      {
        sessionId: 'session-42',
        openedAt: new Date('2026-10-05T11:55:00.000Z'),
        closedAt: new Date('2026-10-05T12:10:00.000Z'),
        devices: [
          {
            deviceKey: claim.payload.deviceKey,
            spans: [
              {
                joinedAt: '2026-10-05T11:56:00.000Z',
                leftAt: '2026-10-05T12:10:00.000Z',
              },
            ],
          },
          {
            deviceKey: guestKey,
            label: 'Studio phone',
            spans: [
              {
                joinedAt: '2026-10-05T11:58:00.000Z',
                leftAt: '2026-10-05T12:01:00.000Z',
              },
            ],
          },
        ],
        claims: [await statementAddress(claim)],
      },
      hostKeys,
    )
    localDeviceKey = claim.payload.deviceKey

    await showRow([claim, record])

    await screen.findByText(/^Signed on/)
    expect(details()).toHaveTextContent(
      /Session session-42, open from .* to .*, by the host's clock\./,
    )
    const guestFingerprint = await keyFingerprint(guestKey)
    const devices = [...details()!.querySelectorAll('li')]
    await waitFor(() =>
      expect(devices.map((device) => device.textContent)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^Connected: this device, joined .* left .*\.$/,
          ),
          expect.stringMatching(
            new RegExp(`^Connected: device ${guestFingerprint},`),
          ),
        ]),
      ),
    )
    // The label is the device's own word for itself.
    expect(details()).not.toHaveTextContent(/Studio phone/)
    expect(details()).toHaveTextContent(
      'Which host signed the session record is not checked yet.',
    )
  })

  it('reports a session record for another session as a failed check', async () => {
    const claim = await claimFor(deviceKeys, { sessionId: 'session-42' })
    const record = await createSessionRecord(
      {
        sessionId: 'session-7',
        openedAt: new Date('2026-10-05T11:55:00.000Z'),
        closedAt: new Date('2026-10-05T12:10:00.000Z'),
        devices: [],
        claims: [await statementAddress(claim)],
      },
      hostKeys,
    )

    await showRow([claim, record])

    expect(
      await screen.findByText(
        "The signature check failed. This recording's record may have been changed.",
      ),
    ).toBeInTheDocument()
  })

  it('hides the session while the recording has none', async () => {
    await showRow([await claimFor(deviceKeys)])

    await screen.findByText(/^Signed on/)
    expect(details()).not.toHaveTextContent(/Session/)
  })

  it('reports a claim about other audio as a failed check', async () => {
    const otherAudio = { ...audio, hash: 'b'.repeat(64) }

    await showRow([await claimFor(deviceKeys, { blob: otherAudio })])

    expect(
      await screen.findByText(
        "The signature check failed. This recording's record may have been changed.",
      ),
    ).toBeInTheDocument()
    expect(details()).toHaveTextContent(
      '1 signed statement listed for this recording did not pass.',
    )
  })

  it('says it cannot check right now when no host has a statement', async () => {
    await showRow([await claimFor(deviceKeys)], ['c'.repeat(64)])

    expect(
      await screen.findByText("Can't check where this was recorded right now."),
    ).toBeInTheDocument()
    expect(details()).toHaveTextContent(
      'No host could send 1 statement for this recording.',
    )
  })

  describe('revoking a device key', () => {
    /** A certified claim plus a revocation of that certificate. */
    const revokedClaim = async (
      revokedAt = '2026-10-20T08:00:00.000Z',
      personKeys?: CryptoKeyPair,
    ) => {
      const keys = personKeys ?? (await generateSigningKeyPair())
      const certificate = await createDeviceCertificate(
        {
          deviceKey: await exportPublicKey(deviceKeys.publicKey),
          deviceLabel: 'Pixel · Chrome',
          issuedAt: new Date('2026-10-01T09:00:00.000Z'),
        },
        keys,
      )
      const deviceLink = await statementAddress(certificate)
      const claim = await claimFor(deviceKeys, { deviceCert: deviceLink })
      const revocation = await createDeviceRevocation(
        {
          signedBy: 'person',
          deviceKey: claim.payload.deviceKey,
          deviceLink,
          reason: 'lost',
          revokedAt: new Date(revokedAt),
        },
        keys,
      )
      return {
        claim,
        certificate,
        revocation,
        deviceLink,
        personKeys: keys,
        personKey: await exportPublicKey(keys.publicKey),
      }
    }

    it('keeps a recording the host had before the key was revoked', async () => {
      const { claim, certificate, revocation } = await revokedClaim()
      const receipt = await createHostReceipt(
        claim,
        hostKeys,
        new Date(RECEIVED_AT),
      )

      await showRow([claim, receipt, certificate, revocation])

      expect(
        await screen.findByText(/The device key was revoked later\./),
      ).toBeInTheDocument()
      expect(details()).toHaveTextContent(
        'The person key behind the recording device marked it as lost or stolen',
      )
      expect(details()).toHaveTextContent(
        'A host already had this recording by then, so it stands.',
      )
    })

    it('doubts a recording the host got after the key was revoked', async () => {
      const { claim, certificate, revocation } = await revokedClaim(
        '2026-10-05T11:00:00.000Z',
      )
      const receipt = await createHostReceipt(
        claim,
        hostKeys,
        new Date(RECEIVED_AT),
      )

      await showRow([claim, receipt, certificate, revocation])

      expect(
        await screen.findByText(
          /The device key was revoked before this arrived\./,
        ),
      ).toBeInTheDocument()
      expect(details()).toHaveTextContent(
        'No host had this recording before that, so who made it is in doubt.',
      )
    })

    it('offers no revocation for another person key', async () => {
      const { claim, certificate } = await revokedClaim()

      await showRow([claim, certificate])

      await screen.findByText(/^Signed by person/)
      expect(details()).not.toHaveTextContent('Stop trusting')
    })

    it('lists a signed revocation on the recordings that name the certificate', async () => {
      const { claim, certificate, revocation, deviceLink, personKey } =
        await revokedClaim()
      localPersonKey = personKey
      signedRevocation = encodeSignedStatement(revocation)
      const change = vi.fn()
      const listed = [await statementAddress(claim), deviceLink]
      repoHandles = {
        [REPO_URL]: { doc: () => ({ recordings: [RECORDING_URL] }) },
        [RECORDING_URL]: { doc: () => ({ statements: listed }), change },
      }

      await showRow([claim, certificate])
      await screen.findByText(/^Signed by you/)
      details()!.open = true

      await userEvent.click(
        await screen.findByRole('button', { name: 'Lost or stolen' }),
      )

      await waitFor(() => expect(change).toHaveBeenCalled())
      const doc: { statements: string[] } = {
        statements: [deviceLink],
      }
      change.mock.calls[0][0](doc)
      expect(doc.statements).toContain(await statementAddress(revocation))
    })
  })
})

describe('tapes', () => {
  const audio = { hash: HASH, size: 1024, mimeType: 'audio/wav' }

  let samKeys: CryptoKeyPair
  let adaKeys: CryptoKeyPair
  let sam: string
  let ada: string

  beforeEach(async () => {
    cleanup()
    clearStatementCache()
    localStorage.clear()
    vi.unstubAllGlobals()
    localDeviceKey = undefined
    localPersonKey = undefined
    signedTapeConfirmation = undefined
    repoHandles = {}
    samKeys = await generateSigningKeyPair()
    adaKeys = await generateSigningKeyPair()
    sam = await exportPublicKey(samKeys.publicKey)
    ada = await exportPublicKey(adaKeys.publicKey)
  })

  /** A claim for the one recording in this library, by a throwaway device. */
  const claimForTake = async () =>
    createRecordingClaim(
      {
        blob: audio,
        startedAt: '2026-11-20T17:00:00.000Z',
        endedAt: '2026-11-20T17:04:00.000Z',
      },
      await generateSigningKeyPair(),
    )

  /** A tape Sam signed over one take, crediting Sam on drums and Ada on bass. */
  const tapeOverTake = async (take: Signed<unknown>) =>
    createTape(
      {
        title: 'Two clocks, no master',
        notes: 'Rehearsal room, one afternoon.',
        takes: [await statementAddress(take)],
        credits: [
          { personKey: sam, personName: 'Sam', roles: ['drums'] },
          { personKey: ada, personName: 'Ada', roles: ['bass'] },
        ],
        assembledAt: new Date('2026-11-20T18:00:00.000Z'),
      },
      samKeys,
    )

  /**
   * Lists a tape in the root document and serves the statements given, as the
   * hosts would. The recording's own claim is listed on it too, so a take
   * resolves to this library.
   */
  const showTape = async (
    statements: Signed<unknown>[],
    tape: Signed<unknown>,
    appContext: AppContextValue = webContext,
  ) => {
    const served = new Map<string, Uint8Array>()
    for (const statement of [...statements, tape]) {
      served.set(await statementAddress(statement), statementBytes(statement))
    }
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return Promise.resolve(
            Response.json(
              {
                hash: '0'.repeat(64),
                size: 0,
                mimeType: 'application/json',
                ext: '.json',
              },
              { status: 201 },
            ),
          )
        }
        if (String(url).includes('/people')) {
          return Promise.resolve(
            Response.json({
              people: [
                {
                  personKey: sam,
                  name: 'Sam',
                  hasPin: false,
                  pinLocked: false,
                },
                {
                  personKey: ada,
                  name: 'Ada',
                  hasPin: false,
                  pinLocked: false,
                },
              ],
            }),
          )
        }
        const hash = String(url).split('/').at(-1) ?? ''
        const bytes = served.get(hash)
        return Promise.resolve(
          bytes
            ? new Response(bytes.slice(), { status: 200 })
            : new Response(null, { status: 404 }),
        )
      }),
    )
    const tapeAddress = await statementAddress(tape)
    const claim = statements[0]
    recording = {
      ...withBlob(),
      statements: claim ? [await statementAddress(claim)] : [],
    }
    rootDoc = {
      recordings: [RECORDING_URL],
      tapes: {
        'tape-one': { tape: tapeAddress, statements: [...served.keys()] },
      },
    }
    renderLibrary(appContext, [ENDPOINT])
    return { tapeAddress }
  }

  it('shows a tape’s title, its takes and who has confirmed', async () => {
    const take = await claimForTake()
    const tape = await tapeOverTake(take)
    const confirmation = await createTapeConfirmation(
      {
        tape: await statementAddress(tape),
        confirmedAt: new Date('2026-11-21T09:00:00.000Z'),
      },
      adaKeys,
    )
    await showTape([take, confirmation], tape)

    expect(await screen.findByText('Two clocks, no master')).toBeVisible()
    const tapes = screen.getByRole('region', { name: 'Tapes' })
    expect(tapes).toHaveTextContent('1 take')
    expect(tapes).toHaveTextContent('everyone credited has confirmed')
    // A confirmed name is the person's own word for it, so it is not quoted.
    expect(tapes).toHaveTextContent('Sam · drums · confirmed')
    expect(tapes).toHaveTextContent('Ada · bass · confirmed')
  })

  it('shows an unconfirmed credit as unconfirmed, and quotes the name', async () => {
    const take = await claimForTake()
    const tape = await tapeOverTake(take)
    await showTape([take], tape)

    const tapes = await screen.findByRole('region', { name: 'Tapes' })
    // Sam signed the tape, so Sam has confirmed. Ada has not.
    await waitFor(() => expect(tapes).toHaveTextContent('waiting on 1 person'))
    expect(tapes).toHaveTextContent('“Ada” · bass · not confirmed yet')
  })

  it('offers to confirm to a credited person on this device', async () => {
    localPersonKey = ada
    const take = await claimForTake()
    const tape = await tapeOverTake(take)
    await showTape([take], tape)

    expect(
      await screen.findByRole('button', { name: 'Confirm these credits' }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Ask for changes' }),
    ).toBeVisible()
  })

  it('does not offer to confirm to someone who is not credited', async () => {
    localPersonKey = await exportPublicKey(
      (await generateSigningKeyPair()).publicKey,
    )
    const take = await claimForTake()
    const tape = await tapeOverTake(take)
    await showTape([take], tape)

    await screen.findByText('Two clocks, no master')
    expect(
      screen.queryByRole('button', { name: 'Confirm these credits' }),
    ).toBeNull()
  })

  it('does not offer to confirm on the desktop host, which has no person key', async () => {
    const take = await claimForTake()
    const tape = await tapeOverTake(take)
    await showTape([take], tape, electronContext())

    await screen.findByText('Two clocks, no master')
    expect(
      screen.queryByRole('button', { name: 'Confirm these credits' }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'Make a tape' })).toBeNull()
  })

  it('says a request for changes is unsigned', async () => {
    const take = await claimForTake()
    const tape = await tapeOverTake(take)
    const tapeAddress = await statementAddress(tape)
    const served = [take]
    const addresses = await Promise.all(
      [...served, tape].map((statement) => statementAddress(statement)),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const hash = String(url).split('/').at(-1) ?? ''
        const index = addresses.indexOf(hash)
        return index === -1
          ? new Response(null, { status: 404 })
          : new Response(statementBytes([...served, tape][index]).slice(), {
              status: 200,
            })
      }),
    )
    recording = { ...withBlob(), statements: [addresses[0]] }
    rootDoc = {
      recordings: [RECORDING_URL],
      tapes: {
        'tape-one': {
          tape: tapeAddress,
          statements: addresses,
          changesRequested: [
            {
              personKey: ada,
              note: 'My name is spelled Ada.',
              requestedAt: '2026-11-21T09:00:00.000Z',
            },
          ],
        },
      },
    }
    renderLibrary(webContext, [ENDPOINT])

    const tapes = await screen.findByRole('region', { name: 'Tapes' })
    await waitFor(() =>
      expect(tapes).toHaveTextContent(
        'Nobody signs a request, so this is a message, not evidence.',
      ),
    )
    expect(tapes).toHaveTextContent('My name is spelled Ada.')
  })

  it('says so when no host can serve the tape statement', async () => {
    const take = await claimForTake()
    const tape = await tapeOverTake(take)
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 404 }))),
    )
    recording = withBlob()
    rootDoc = {
      recordings: [RECORDING_URL],
      tapes: {
        'tape-one': { tape: await statementAddress(tape), statements: [] },
      },
    }
    renderLibrary(webContext, [ENDPOINT])

    expect(
      await screen.findByText(
        'A tape is listed here, but no host could serve it. The host may be offline.',
      ),
    ).toBeVisible()
  })

  describe('picking takes', () => {
    it('lets a guest with a person key pick takes and open the prompt', async () => {
      localPersonKey = sam
      const take = await claimForTake()
      const tape = await tapeOverTake(take)
      await showTape([take], tape)

      await userEvent.click(
        await screen.findByRole('button', { name: 'Make a tape' }),
      )
      expect(
        screen.getByText(
          'Pick the takes for this tape, in the order you want them.',
        ),
      ).toBeVisible()

      await userEvent.click(
        await screen.findByRole('checkbox', { name: /Put on this tape/ }),
      )
      expect(screen.getByText('Track 1')).toBeVisible()

      await userEvent.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByRole('dialog', { name: 'Make a tape' })).toBeVisible()
      expect(
        screen.getByText('1 take, in the order you picked them.'),
      ).toBeVisible()
    })

    it('will not let an unsigned take go on a tape', async () => {
      localPersonKey = sam
      // No statements, so nothing for a tape to point at.
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response(null, { status: 404 }))),
      )
      recording = withBlob()
      renderLibrary(webContext, [ENDPOINT])

      await userEvent.click(
        await screen.findByRole('button', { name: 'Make a tape' }),
      )

      expect(
        await screen.findByText('Not signed, so it cannot go on a tape.'),
      ).toBeVisible()
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    })
  })
})

describe('confirming a tape’s credits', () => {
  it('sends the tape before the confirmation, and lists the confirmation', async () => {
    // Clicking Confirm is the whole point of the feature, so it is worth
    // driving end to end: the host refuses a confirmation until it holds the
    // tape it names, so the order of the two uploads matters.
    const samKeys = await generateSigningKeyPair()
    const adaKeys = await generateSigningKeyPair()
    const sam = await exportPublicKey(samKeys.publicKey)
    const ada = await exportPublicKey(adaKeys.publicKey)
    cleanup()
    clearStatementCache()
    vi.unstubAllGlobals()
    localStorage.clear()
    localPersonKey = ada

    const take = await createRecordingClaim(
      {
        blob: { hash: HASH, size: 1024, mimeType: 'audio/wav' },
        startedAt: '2026-11-20T17:00:00.000Z',
        endedAt: '2026-11-20T17:04:00.000Z',
      },
      await generateSigningKeyPair(),
    )
    const tape = await createTape(
      {
        title: 'Two clocks, no master',
        takes: [await statementAddress(take)],
        credits: [
          { personKey: sam, personName: 'Sam', roles: ['drums'] },
          { personKey: ada, personName: 'Ada', roles: ['bass'] },
        ],
        assembledAt: new Date('2026-11-20T18:00:00.000Z'),
      },
      samKeys,
    )
    const tapeAddress = await statementAddress(tape)
    const confirmation = await createTapeConfirmation(
      { tape: tapeAddress },
      adaKeys,
    )
    signedTapeConfirmation = encodeSignedStatement(confirmation)

    const served = new Map<string, Uint8Array>([
      [await statementAddress(take), statementBytes(take)],
      [tapeAddress, statementBytes(tape)],
    ])
    const posted: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body =
            init.body instanceof Blob
              ? await init.body.text()
              : String(init.body)
          posted.push(
            (JSON.parse(body) as { payload: { type: string } }).payload.type,
          )
          return Response.json(
            {
              hash: '0'.repeat(64),
              size: 0,
              mimeType: 'application/json',
              ext: '.json',
            },
            { status: 201 },
          )
        }
        const bytes = served.get(String(url).split('/').at(-1) ?? '')
        return bytes
          ? new Response(bytes.slice(), { status: 200 })
          : new Response(null, { status: 404 })
      }),
    )
    recording = { ...withBlob(), statements: [await statementAddress(take)] }
    rootDoc = {
      recordings: [RECORDING_URL],
      tapes: { 'tape-one': { tape: tapeAddress, statements: [tapeAddress] } },
    }
    changeDocument.mockClear()
    renderLibrary(webContext, [ENDPOINT])

    await userEvent.click(
      await screen.findByRole('button', { name: 'Confirm these credits' }),
    )

    await waitFor(() =>
      expect(posted).toEqual(['tapes/tape@1', 'tapes/tape-confirm@1']),
    )
    expect(changeDocument).toHaveBeenCalled()
  })
})

describe('assembling a tape', () => {
  it('signs the draft the assembler filled in and sends it to the host', async () => {
    const samKeys = await generateSigningKeyPair()
    const sam = await exportPublicKey(samKeys.publicKey)
    cleanup()
    clearStatementCache()
    vi.unstubAllGlobals()
    localStorage.clear()
    localPersonKey = sam
    signedDrafts.length = 0

    const take = await createRecordingClaim(
      {
        blob: { hash: HASH, size: 1024, mimeType: 'audio/wav' },
        startedAt: '2026-11-20T17:00:00.000Z',
        endedAt: '2026-11-20T17:04:00.000Z',
      },
      await generateSigningKeyPair(),
    )
    const takeAddress = await statementAddress(take)
    const tape = await createTape(
      {
        title: 'Two clocks, no master',
        takes: [takeAddress],
        credits: [{ personKey: sam, personName: 'Sam', roles: ['drums'] }],
        assembledAt: new Date('2026-11-20T18:00:00.000Z'),
      },
      samKeys,
    )
    signedTape = encodeSignedStatement(tape)

    const posted: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body =
            init.body instanceof Blob
              ? await init.body.text()
              : String(init.body)
          posted.push(
            (JSON.parse(body) as { payload: { type: string } }).payload.type,
          )
          return Response.json(
            {
              hash: '0'.repeat(64),
              size: 0,
              mimeType: 'application/json',
              ext: '.json',
            },
            { status: 201 },
          )
        }
        if (String(url).includes('/people')) {
          return Response.json({
            people: [
              { personKey: sam, name: 'Sam', hasPin: false, pinLocked: false },
            ],
          })
        }
        return String(url).endsWith(takeAddress)
          ? new Response(statementBytes(take).slice(), { status: 200 })
          : new Response(null, { status: 404 })
      }),
    )
    recording = { ...withBlob(), statements: [takeAddress] }
    changeDocument.mockClear()
    renderLibrary(webContext, [ENDPOINT])

    await userEvent.click(
      await screen.findByRole('button', { name: 'Make a tape' }),
    )
    await userEvent.click(
      await screen.findByRole('checkbox', { name: /Put on this tape/ }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))

    const prompt = screen.getByRole('dialog', { name: 'Make a tape' })
    await userEvent.type(
      within(prompt).getByLabelText('Title'),
      'Two clocks, no master',
    )
    // Nobody is credited until the assembler says so, and a tape needs one.
    expect(
      within(prompt).getByRole('button', { name: 'Sign this tape' }),
    ).toBeDisabled()
    await userEvent.click(
      await within(prompt).findByRole('button', { name: 'Sam (you)' }),
    )
    await userEvent.type(within(prompt).getByLabelText('What Sam did'), 'drums')
    await userEvent.click(
      within(prompt).getByRole('button', { name: 'Sign this tape' }),
    )

    await waitFor(() => expect(posted).toEqual(['tapes/tape@1']))
    expect(signedDrafts.at(-1)).toEqual({
      title: 'Two clocks, no master',
      takes: [takeAddress],
      credits: [{ personKey: sam, personName: 'Sam', roles: ['drums'] }],
    })
    expect(changeDocument).toHaveBeenCalled()
  })
})
