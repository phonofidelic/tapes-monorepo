import crypto from 'crypto'
import http from 'http'
import path from 'path'
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  decodeSignedStatement,
  DEVICE_CERTIFICATE_HEADER,
  encodeSignedStatement,
  exportPublicKey,
  generateSigningKeyPair,
  RECORDING_CLAIM_HEADER,
  statementAddress,
  statementBytes,
  verifyStatement,
  type HostReceipt,
  type RecordingClaim,
  type Signed,
} from '@tapes-monorepo/provenance'
import { startSyncServer, stopSyncServer } from './syncServer'
import { createBlobStore } from './blobStore'
import { createBlobRequestHandler } from './blobHttp'

// Two people who get credited on the tapes below. Sam assembles them.
const samKeys = await generateSigningKeyPair()
const adaKeys = await generateSigningKeyPair()
const samKey = await exportPublicKey(samKeys.publicKey)
const adaKey = await exportPublicKey(adaKeys.publicKey)

const TOKEN = 'test-blob-token'
const DOC = 'automerge:doc-a'
const AUDIO = 'pretend this is a wav file'
const AUDIO_HASH = crypto.createHash('sha256').update(AUDIO).digest('hex')

const dirs: string[] = []
let extraServer: http.Server | undefined

async function tempDir(prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  await stopSyncServer()
  if (extraServer) {
    await new Promise<void>((resolve) => extraServer!.close(() => resolve()))
    extraServer = undefined
  }
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

type Host = { origin: string; blobRoot: string }

async function startHost(
  options: {
    withBundle?: boolean
    withStore?: boolean
    loadSigningKey?: () => Promise<CryptoKeyPair>
  } = {},
): Promise<Host> {
  const { withBundle = false, withStore = true, loadSigningKey } = options
  const storagePath = await tempDir('tapes-sync-')
  const blobRoot = await tempDir('tapes-blobs-')

  let webClientPath: string | undefined
  if (withBundle) {
    webClientPath = await tempDir('tapes-web-')
    await writeFile(
      path.join(webClientPath, 'index.html'),
      '<!doctype html><title>Tapes</title>',
    )
  }

  const info = await startSyncServer({
    storagePath,
    host: '127.0.0.1',
    port: 0,
    peerId: 'test-host',
    webClientPath,
    blobStorePath: withStore ? blobRoot : undefined,
    pairingToken: withStore ? TOKEN : undefined,
    loadSigningKey,
  })

  return { origin: `http://127.0.0.1:${info.port}`, blobRoot }
}

function upload(
  origin: string,
  body: string,
  init: {
    token?: string | null
    contentType?: string
    doc?: string
    claim?: string
    certificate?: string
    forClaim?: string
  } = {},
) {
  const {
    token = TOKEN,
    contentType = 'audio/wav',
    doc = DOC,
    claim,
    certificate,
    forClaim,
  } = init
  const params = new URLSearchParams({
    ...(doc ? { doc } : {}),
    ...(forClaim ? { for: forClaim } : {}),
  })
  const query = params.size > 0 ? `?${params}` : ''
  return fetch(`${origin}/blobs${query}`, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': contentType,
      ...(claim ? { [RECORDING_CLAIM_HEADER]: claim } : {}),
      ...(certificate ? { [DEVICE_CERTIFICATE_HEADER]: certificate } : {}),
    },
    body,
  })
}

const authed = (token: string | null = TOKEN) =>
  token ? { Authorization: `Bearer ${token}` } : undefined

describe('blob routes', () => {
  it('advertises its origin and token on the server info', async () => {
    const storagePath = await tempDir('tapes-sync-')
    const blobRoot = await tempDir('tapes-blobs-')

    const info = await startSyncServer({
      storagePath,
      host: '127.0.0.1',
      port: 0,
      peerId: 'test-host',
      blobStorePath: blobRoot,
      pairingToken: TOKEN,
    })

    expect(info.blobBaseUrl).toBe(`http://127.0.0.1:${info.port}`)
    expect(info.pairingToken).toBe(TOKEN)
  })

  it('rejects an upload with no token', async () => {
    const { origin } = await startHost()

    const response = await upload(origin, AUDIO, { token: null })

    expect(response.status).toBe(401)
  })

  it('stores an upload under the sha-256 of its bytes', async () => {
    const { origin } = await startHost()

    const response = await upload(origin, AUDIO)

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toMatchObject({
      hash: AUDIO_HASH,
      size: AUDIO.length,
      mimeType: 'audio/wav',
      ext: '.wav',
      deduped: false,
    })
  })

  it('dedups a re-upload of identical bytes', async () => {
    const { origin, blobRoot } = await startHost()
    await upload(origin, AUDIO)

    const response = await upload(origin, AUDIO, { doc: 'automerge:doc-b' })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ deduped: true })
    const shard = AUDIO_HASH.slice(0, 2)
    expect(await readdir(path.join(blobRoot, 'objects', shard))).toHaveLength(1)
  })

  it('rejects a non-audio content type', async () => {
    const { origin } = await startHost()

    const response = await upload(origin, AUDIO, { contentType: 'text/plain' })

    expect(response.status).toBe(415)
  })

  it('rejects an upload with no owning document', async () => {
    const { origin } = await startHost()

    const response = await upload(origin, AUDIO, { doc: '' })

    expect(response.status).toBe(400)
  })

  it('serves the stored bytes with cache and range headers', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)

    const response = await fetch(`${origin}/blobs/${AUDIO_HASH}`, {
      headers: authed(),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('audio/wav')
    expect(response.headers.get('content-length')).toBe(String(AUDIO.length))
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('etag')).toBe(`"${AUDIO_HASH}"`)
    await expect(response.text()).resolves.toBe(AUDIO)
  })

  it('accepts the token as a query parameter', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)

    const response = await fetch(`${origin}/blobs/${AUDIO_HASH}?t=${TOKEN}`)

    expect(response.status).toBe(200)
  })

  it('answers a range request with a partial body', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)

    const response = await fetch(`${origin}/blobs/${AUDIO_HASH}`, {
      headers: { ...authed(), Range: 'bytes=0-9' },
    })

    expect(response.status).toBe(206)
    expect(response.headers.get('content-length')).toBe('10')
    expect(response.headers.get('content-range')).toBe(
      `bytes 0-9/${AUDIO.length}`,
    )
    await expect(response.text()).resolves.toBe(AUDIO.slice(0, 10))
  })

  it('answers an unsatisfiable range with 416', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)

    const response = await fetch(`${origin}/blobs/${AUDIO_HASH}`, {
      headers: { ...authed(), Range: 'bytes=99999-' },
    })

    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe(
      `bytes */${AUDIO.length}`,
    )
  })

  it('answers HEAD with headers and no body', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)

    const response = await fetch(`${origin}/blobs/${AUDIO_HASH}`, {
      method: 'HEAD',
      headers: authed(),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(AUDIO.length))
    await expect(response.text()).resolves.toBe('')
  })

  it('404s an unknown hash and 400s a malformed one', async () => {
    const { origin } = await startHost()
    const unknown = 'a'.repeat(64)

    const missing = await fetch(`${origin}/blobs/${unknown}`, {
      headers: authed(),
    })
    const malformed = await fetch(`${origin}/blobs/not-a-hash`, {
      headers: authed(),
    })

    expect(missing.status).toBe(404)
    expect(malformed.status).toBe(400)
  })

  it('releases the bytes when the last owner deletes', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)

    const response = await fetch(
      `${origin}/blobs/${AUDIO_HASH}?doc=${encodeURIComponent(DOC)}`,
      { method: 'DELETE', headers: authed() },
    )

    expect(response.status).toBe(204)
    const after = await fetch(`${origin}/blobs/${AUDIO_HASH}`, {
      headers: authed(),
    })
    expect(after.status).toBe(404)
  })

  it('keeps the bytes while another document still references them', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    await upload(origin, AUDIO, { doc: 'automerge:doc-b' })

    await fetch(
      `${origin}/blobs/${AUDIO_HASH}?doc=${encodeURIComponent(DOC)}`,
      {
        method: 'DELETE',
        headers: authed(),
      },
    )

    const after = await fetch(`${origin}/blobs/${AUDIO_HASH}`, {
      headers: authed(),
    })
    expect(after.status).toBe(200)
  })

  it('answers 503 when the host has no blob store', async () => {
    const { origin } = await startHost({ withStore: false })

    const response = await fetch(`${origin}/blobs/${AUDIO_HASH}`)

    expect(response.status).toBe(503)
  })
})

describe('routing order', () => {
  // The static handler answers *any* unmatched path with index.html and a 200.
  // A blob route mounted after it would therefore hand an <audio> element a
  // page of HTML instead of returning 404, which surfaces as an opaque decode
  // error. These two assertions are the guard on that ordering.
  it('404s an unknown blob rather than falling through to the SPA shell', async () => {
    const { origin } = await startHost({ withBundle: true })

    const response = await fetch(`${origin}/blobs/${'b'.repeat(64)}`, {
      headers: authed(),
    })

    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/json')
  })

  it('still serves the SPA shell for ordinary deep links', async () => {
    const { origin } = await startHost({ withBundle: true })

    const response = await fetch(`${origin}/some/deep/route`)

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toContain('<title>Tapes</title>')
  })
})

describe('upload limits', () => {
  // Driven through a bare server so the caps can be set to something a test
  // can reach without moving hundreds of megabytes.
  async function startCappedHost(caps: {
    maxBlobBytes?: number
    maxStoreBytes?: number
  }) {
    const blobRoot = await tempDir('tapes-blobs-')
    const handle = createBlobRequestHandler({
      store: createBlobStore(blobRoot),
      token: TOKEN,
      ...caps,
    })
    extraServer = http.createServer((request, response) => {
      void handle(request, response).then((handled) => {
        if (!handled) {
          response.writeHead(404)
          response.end()
        }
      })
    })
    const port = await new Promise<number>((resolve) => {
      extraServer!.listen(0, '127.0.0.1', () => {
        const address = extraServer!.address()
        resolve(typeof address === 'object' && address ? address.port : 0)
      })
    })
    return { origin: `http://127.0.0.1:${port}`, blobRoot }
  }

  it('rejects an oversized upload and leaves no temp file', async () => {
    const { origin, blobRoot } = await startCappedHost({ maxBlobBytes: 8 })

    const response = await upload(origin, 'far more than eight bytes')

    expect(response.status).toBe(413)
    expect(await readdir(path.join(blobRoot, 'tmp'))).toEqual([])
  })

  it('refuses uploads once the store budget is spent', async () => {
    const { origin } = await startCappedHost({ maxStoreBytes: 4 })

    const response = await upload(origin, AUDIO)
    expect(response.status).toBe(201)

    const second = await upload(origin, 'different audio bytes', {
      doc: 'automerge:doc-b',
    })
    expect(second.status).toBe(507)
  })
})

describe('recording claims on upload', () => {
  const claimOver = async (
    bytes: string,
    device: CryptoKeyPair,
  ): Promise<string> =>
    encodeSignedStatement(
      await createRecordingClaim(
        {
          blob: {
            hash: crypto.createHash('sha256').update(bytes).digest('hex'),
            size: bytes.length,
            mimeType: 'audio/wav',
          },
          startedAt: '2026-10-05T12:00:00.000Z',
          endedAt: '2026-10-05T12:03:00.000Z',
        },
        device,
      ),
    )

  it('reports an upload without a claim as unsigned', async () => {
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })

    const response = await upload(origin, AUDIO)

    await expect(response.json()).resolves.toMatchObject({
      claim: { status: 'unsigned' },
    })
  })

  it('answers a valid claim with a receipt signed by the host', async () => {
    const hostKey = await generateSigningKeyPair()
    const { origin } = await startHost({ loadSigningKey: async () => hostKey })
    const claim = await claimOver(AUDIO, await generateSigningKeyPair())

    const response = await upload(origin, AUDIO, { claim })

    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      claim: { status: string; receipt: string }
    }
    expect(body.claim.status).toBe('verified')
    const receipt = decodeSignedStatement(
      body.claim.receipt,
    ) as Signed<HostReceipt>
    expect(await verifyStatement(receipt, hostKey.publicKey)).toBe(true)
    expect(receipt.payload).toMatchObject({
      type: 'tapes/receipt@1',
      claim: await statementAddress(decodeSignedStatement(claim)!),
      hostKey: await exportPublicKey(hostKey.publicKey),
    })
  })

  it('keeps the audio when the claim covers other bytes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })
    const claim = await claimOver(
      'different audio',
      await generateSigningKeyPair(),
    )

    const response = await upload(origin, AUDIO, { claim })

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toMatchObject({
      hash: AUDIO_HASH,
      claim: { status: 'unverified', problem: 'hash-mismatch' },
    })
    const stored = await fetch(`${origin}/blobs/${AUDIO_HASH}`, {
      headers: authed(),
    })
    expect(await stored.text()).toBe(AUDIO)
  })

  it('reports a header that is not a claim as malformed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })

    const response = await upload(origin, AUDIO, { claim: 'not-a-claim' })

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toMatchObject({
      claim: { status: 'unverified', problem: 'malformed' },
    })
  })

  it('stores the claim and receipt so a guest can fetch and verify them', async () => {
    const hostKey = await generateSigningKeyPair()
    const { origin } = await startHost({ loadSigningKey: async () => hostKey })
    const claim = await claimOver(AUDIO, await generateSigningKeyPair())

    const response = await upload(origin, AUDIO, { claim })
    const body = (await response.json()) as {
      claim: { receipt: string }
      statements: string[]
    }

    const signedClaim = decodeSignedStatement(claim)!
    const receipt = decodeSignedStatement(body.claim.receipt)!
    expect(body.statements).toEqual([
      await statementAddress(signedClaim),
      await statementAddress(receipt),
    ])

    const fetched = await fetch(`${origin}/blobs/${body.statements[1]}`, {
      headers: authed(),
    })
    expect(fetched.status).toBe(200)
    expect(fetched.headers.get('content-type')).toBe('application/json')
    const stored = (await fetched.json()) as Signed<HostReceipt>
    expect(stored).toEqual(receipt)
    expect(await verifyStatement(stored, hostKey.publicKey)).toBe(true)
  })

  it('stores nothing for a claim that does not verify', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })
    const claim = await claimOver(
      'different audio',
      await generateSigningKeyPair(),
    )

    const response = await upload(origin, AUDIO, { claim })

    await expect(response.json()).resolves.toMatchObject({ statements: [] })
  })

  it('verifies the claim without a receipt when the host key fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { origin } = await startHost({
      loadSigningKey: () =>
        Promise.reject(new Error('safeStorage unavailable')),
    })
    const claim = await claimOver(AUDIO, await generateSigningKeyPair())

    const response = await upload(origin, AUDIO, { claim })

    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      claim: { status: string }
      statements: string[]
    }
    expect(body.claim.status).toBe('verified')
    // The claim alone is still worth keeping.
    expect(body.statements).toEqual([
      await statementAddress(decodeSignedStatement(claim)!),
    ])
  })
})

describe('device certificates on upload', () => {
  async function certifiedUpload(certifiedKey?: string) {
    const device = await generateSigningKeyPair()
    const certificate = await createDeviceCertificate(
      {
        deviceKey: certifiedKey ?? (await exportPublicKey(device.publicKey)),
        deviceLabel: 'Pixel · Chrome',
      },
      await generateSigningKeyPair(),
    )
    const claim = await createRecordingClaim(
      {
        blob: { hash: AUDIO_HASH, size: AUDIO.length, mimeType: 'audio/wav' },
        startedAt: '2026-10-05T12:00:00.000Z',
        endedAt: '2026-10-05T12:03:00.000Z',
        deviceCert: await statementAddress(certificate),
      },
      device,
    )
    return { claim, certificate }
  }

  it('stores the certificate the claim names after its receipt', async () => {
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })
    const { claim, certificate } = await certifiedUpload()

    const response = await upload(origin, AUDIO, {
      claim: encodeSignedStatement(claim),
      certificate: encodeSignedStatement(certificate),
    })
    const body = (await response.json()) as { statements: string[] }

    expect(body.statements).toHaveLength(3)
    expect(body.statements[0]).toBe(await statementAddress(claim))
    expect(body.statements[2]).toBe(await statementAddress(certificate))
    const fetched = await fetch(`${origin}/blobs/${body.statements[2]}`, {
      headers: authed(),
    })
    expect(await fetched.json()).toEqual(certificate)
  })

  it('stores a host vouch the claim names in place of a certificate', async () => {
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })
    const device = await generateSigningKeyPair()
    const request = await createVouchRequest(
      {
        personKey: await exportPublicKey(
          (await generateSigningKeyPair()).publicKey,
        ),
        deviceLabel: 'New phone',
      },
      device,
    )
    // Signed by some other host. Whether to trust it is for readers to judge.
    const vouch = await createDeviceVouch(
      {
        request: request.payload,
        hostLabel: 'Other Mac',
        personName: 'Sam',
        method: 'operator',
        firstCertificate: 'c'.repeat(64),
      },
      await generateSigningKeyPair(),
    )
    const claim = await createRecordingClaim(
      {
        blob: { hash: AUDIO_HASH, size: AUDIO.length, mimeType: 'audio/wav' },
        startedAt: '2026-10-05T12:00:00.000Z',
        endedAt: '2026-10-05T12:03:00.000Z',
        deviceCert: await statementAddress(vouch),
      },
      device,
    )

    const response = await upload(origin, AUDIO, {
      claim: encodeSignedStatement(claim),
      certificate: encodeSignedStatement(vouch),
    })
    const body = (await response.json()) as { statements: string[] }

    expect(body.statements[2]).toBe(await statementAddress(vouch))
  })

  it('drops a certificate the claim does not name', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })
    const { claim } = await certifiedUpload()
    const { certificate: other } = await certifiedUpload()

    const response = await upload(origin, AUDIO, {
      claim: encodeSignedStatement(claim),
      certificate: encodeSignedStatement(other),
    })
    const body = (await response.json()) as {
      claim: { status: string }
      statements: string[]
    }

    expect(body.claim.status).toBe('verified')
    expect(body.statements).toHaveLength(2)
    expect(body.statements).not.toContain(await statementAddress(other))
  })

  it('drops a certificate for another device key', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { origin } = await startHost({
      loadSigningKey: generateSigningKeyPair,
    })
    const elsewhere = await exportPublicKey(
      (await generateSigningKeyPair()).publicKey,
    )
    const { claim, certificate } = await certifiedUpload(elsewhere)

    const response = await upload(origin, AUDIO, {
      claim: encodeSignedStatement(claim),
      certificate: encodeSignedStatement(certificate),
    })
    const body = (await response.json()) as { statements: string[] }

    expect(body.statements).toHaveLength(2)
  })

  it('accepts the certificate header across origins', async () => {
    const { origin } = await startHost()

    const response = await fetch(`${origin}/blobs`, { method: 'OPTIONS' })

    expect(response.headers.get('access-control-allow-headers')).toContain(
      'x-tapes-device-certificate',
    )
  })
})

describe('repeat uploads of one claim', () => {
  type ClaimAnswer = {
    claim: { status: string; receipt: string }
    statements: string[]
  }

  const claimOverAudio = async () =>
    encodeSignedStatement(
      await createRecordingClaim(
        {
          blob: { hash: AUDIO_HASH, size: AUDIO.length, mimeType: 'audio/wav' },
          startedAt: '2026-10-05T12:00:00.000Z',
          endedAt: '2026-10-05T12:03:00.000Z',
        },
        await generateSigningKeyPair(),
      ),
    )

  // A later upload must read a later clock, or a fresh receipt would come out
  // byte-identical to the first and the test could not tell them apart.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

  const send = async (
    origin: string,
    claim: string,
    doc = DOC,
  ): Promise<ClaimAnswer> =>
    (await (await upload(origin, AUDIO, { claim, doc })).json()) as ClaimAnswer

  it('answers a retry with the first receipt', async () => {
    const hostKey = await generateSigningKeyPair()
    const { origin } = await startHost({ loadSigningKey: async () => hostKey })
    const claim = await claimOverAudio()

    const first = await send(origin, claim)
    await tick()
    const retry = await send(origin, claim)

    expect(retry.claim.receipt).toBe(first.claim.receipt)
    expect(retry.statements).toEqual(first.statements)
  })

  it('answers concurrent uploads with one receipt', async () => {
    const hostKey = await generateSigningKeyPair()
    const { origin } = await startHost({ loadSigningKey: async () => hostKey })
    const claim = await claimOverAudio()

    const [a, b] = await Promise.all([send(origin, claim), send(origin, claim)])

    expect(a.claim.receipt).toBe(b.claim.receipt)
  })

  it('adds a second document as an owner of the reused receipt', async () => {
    const hostKey = await generateSigningKeyPair()
    const { origin, blobRoot } = await startHost({
      loadSigningKey: async () => hostKey,
    })
    const claim = await claimOverAudio()

    const first = await send(origin, claim, DOC)
    await tick()
    const second = await send(origin, claim, 'automerge:doc-b')

    expect(second.statements).toEqual(first.statements)
    const store = createBlobStore(blobRoot)
    expect(await store.refs(first.statements[1])).toEqual([
      DOC,
      'automerge:doc-b',
    ])
  })

  it('signs a new receipt after the host key changes', async () => {
    const keys = [
      await generateSigningKeyPair(),
      await generateSigningKeyPair(),
    ]
    let current = 0
    const { origin } = await startHost({
      loadSigningKey: async () => keys[current],
    })
    const claim = await claimOverAudio()

    const first = await send(origin, claim)
    current = 1
    await tick()
    const second = await send(origin, claim)

    expect(second.claim.receipt).not.toBe(first.claim.receipt)
    const receipt = decodeSignedStatement(second.claim.receipt)!
    expect(await verifyStatement(receipt, keys[1].publicKey)).toBe(true)
  })

  it('signs a new receipt when the first was removed from the store', async () => {
    const hostKey = await generateSigningKeyPair()
    const { origin, blobRoot } = await startHost({
      loadSigningKey: async () => hostKey,
    })
    const claim = await claimOverAudio()

    const first = await send(origin, claim)
    await createBlobStore(blobRoot).remove(first.statements[1])
    await tick()
    const second = await send(origin, claim)

    expect(second.claim.receipt).not.toBe(first.claim.receipt)
    const fetched = await fetch(`${origin}/blobs/${second.statements[1]}`, {
      headers: authed(),
    })
    expect(fetched.status).toBe(200)
  })
})

describe('signed statements on upload', () => {
  const asText = (signed: Signed<unknown>) =>
    new TextDecoder().decode(statementBytes(signed))

  const sendStatement = (origin: string, body: string) =>
    upload(origin, body, { contentType: 'application/json' })

  async function signedClaim() {
    return createRecordingClaim(
      {
        blob: { hash: AUDIO_HASH, size: AUDIO.length, mimeType: 'audio/wav' },
        startedAt: '2026-10-05T12:00:00.000Z',
        endedAt: '2026-10-05T12:03:00.000Z',
      },
      await generateSigningKeyPair(),
    )
  }

  async function receiptFor(claim: Signed<RecordingClaim>) {
    return createHostReceipt(
      claim,
      await generateSigningKeyPair(),
      new Date('2026-10-05T12:03:01.000Z'),
    )
  }

  async function sessionListing(claims: string[]) {
    return createSessionRecord(
      {
        sessionId: 'session-one',
        openedAt: new Date('2026-10-05T11:59:00.000Z'),
        closedAt: new Date('2026-10-05T12:05:00.000Z'),
        devices: [],
        claims,
      },
      await generateSigningKeyPair(),
    )
  }

  async function problemOf(response: Response) {
    expect(response.status).toBe(422)
    return ((await response.json()) as { problem: string }).problem
  }

  it('stores a claim on audio it holds, under the claim address', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()

    const response = await sendStatement(origin, asText(claim))

    expect(response.status).toBe(201)
    const body = (await response.json()) as { hash: string; ext: string }
    expect(body.hash).toBe(await statementAddress(claim))
    expect(body.ext).toBe('.json')
    const fetched = await fetch(`${origin}/blobs/${body.hash}`, {
      headers: authed(),
    })
    expect(fetched.headers.get('content-type')).toBe('application/json')
    expect(await fetched.json()).toEqual(claim)
  })

  it('refuses a claim on audio it does not hold', async () => {
    const { origin } = await startHost()

    const response = await sendStatement(origin, asText(await signedClaim()))

    expect(await problemOf(response)).toBe('audio-missing')
  })

  it('refuses a claim whose signature does not verify', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    const tampered = {
      ...claim,
      payload: { ...claim.payload, startedAt: '2020-01-01T00:00:00.000Z' },
    }

    const response = await sendStatement(origin, asText(tampered))

    expect(await problemOf(response)).toBe('bad-signature')
  })

  it('refuses a statement that is not in canonical form', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)

    const response = await sendStatement(
      origin,
      JSON.stringify(await signedClaim(), null, 2),
    )

    expect(await problemOf(response)).toBe('not-canonical')
  })

  it('refuses bytes that are not a known statement', async () => {
    const { origin } = await startHost()

    expect(await problemOf(await sendStatement(origin, 'not json'))).toBe(
      'malformed',
    )
    expect(
      await problemOf(
        await sendStatement(origin, '{"payload":{"type":"x"},"signature":""}'),
      ),
    ).toBe('unknown-type')
  })

  it('stores a device certificate for the stored claim that names it', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const device = await generateSigningKeyPair()
    const certificate = await createDeviceCertificate(
      {
        deviceKey: await exportPublicKey(device.publicKey),
        deviceLabel: 'Pixel · Chrome',
      },
      await generateSigningKeyPair(),
    )
    const claim = await createRecordingClaim(
      {
        blob: { hash: AUDIO_HASH, size: AUDIO.length, mimeType: 'audio/wav' },
        startedAt: '2026-10-05T12:00:00.000Z',
        endedAt: '2026-10-05T12:03:00.000Z',
        deviceCert: await statementAddress(certificate),
      },
      device,
    )
    const forClaim = await statementAddress(claim)
    const send = (init: { forClaim?: string }) =>
      upload(origin, asText(certificate), {
        contentType: 'application/json',
        ...init,
      })

    expect(await problemOf(await send({ forClaim }))).toBe('claim-missing')
    expect(await problemOf(await send({}))).toBe('claim-missing')

    await sendStatement(origin, asText(claim))
    const stored = await send({ forClaim })
    expect(stored.status).toBe(201)
    await expect(stored.json()).resolves.toMatchObject({
      hash: await statementAddress(certificate),
    })
  })

  it('refuses a device certificate the named claim does not name', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    await sendStatement(origin, asText(claim))
    const certificate = await createDeviceCertificate(
      { deviceKey: claim.payload.deviceKey, deviceLabel: 'Phone' },
      await generateSigningKeyPair(),
    )

    const response = await upload(origin, asText(certificate), {
      contentType: 'application/json',
      forClaim: await statementAddress(claim),
    })

    expect(await problemOf(response)).toBe('certificate-mismatch')
  })

  describe('revocations', () => {
    /** A stored claim naming a stored certificate, ready to be withdrawn. */
    async function certifiedClaim(origin: string) {
      const device = await generateSigningKeyPair()
      const person = await generateSigningKeyPair()
      const deviceKey = await exportPublicKey(device.publicKey)
      const certificate = await createDeviceCertificate(
        { deviceKey, deviceLabel: 'Lost phone' },
        person,
      )
      const address = await statementAddress(certificate)
      const claim = await createRecordingClaim(
        {
          blob: { hash: AUDIO_HASH, size: AUDIO.length, mimeType: 'audio/wav' },
          startedAt: '2026-10-05T12:00:00.000Z',
          endedAt: '2026-10-05T12:03:00.000Z',
          deviceCert: address,
        },
        device,
      )
      await sendStatement(origin, asText(claim))
      return { person, deviceKey, certificate, address, claim }
    }

    it('stores a revocation only once the certificate is stored', async () => {
      const { origin } = await startHost()
      await upload(origin, AUDIO)
      const { person, deviceKey, certificate, address, claim } =
        await certifiedClaim(origin)
      const revocation = await createDeviceRevocation(
        { signedBy: 'person', deviceKey, deviceLink: address, reason: 'lost' },
        person,
      )

      const early = await sendStatement(origin, asText(revocation))
      expect(await problemOf(early)).toBe('certificate-missing')

      await upload(origin, asText(certificate), {
        contentType: 'application/json',
        forClaim: await statementAddress(claim),
      })
      const late = await sendStatement(origin, asText(revocation))
      expect(late.status).toBe(201)
      await expect(late.json()).resolves.toMatchObject({
        hash: await statementAddress(revocation),
      })
    })

    it('refuses a revocation signed by a key the certificate does not name', async () => {
      const { origin } = await startHost()
      await upload(origin, AUDIO)
      const { deviceKey, certificate, address, claim } =
        await certifiedClaim(origin)
      await upload(origin, asText(certificate), {
        contentType: 'application/json',
        forClaim: await statementAddress(claim),
      })
      const revocation = await createDeviceRevocation(
        { signedBy: 'person', deviceKey, deviceLink: address, reason: 'lost' },
        await generateSigningKeyPair(),
      )

      const response = await sendStatement(origin, asText(revocation))

      expect(await problemOf(response)).toBe('revocation-not-permitted')
    })
  })

  it('stores a receipt only once its claim is stored', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    const receipt = await receiptFor(claim)

    const early = await sendStatement(origin, asText(receipt))
    expect(await problemOf(early)).toBe('claim-missing')

    await sendStatement(origin, asText(claim))
    const late = await sendStatement(origin, asText(receipt))
    expect(late.status).toBe(201)
    await expect(late.json()).resolves.toMatchObject({
      hash: await statementAddress(receipt),
    })
  })

  it('refuses a receipt naming a claim that was stored as audio', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    await upload(origin, asText(claim))

    const response = await sendStatement(
      origin,
      asText(await receiptFor(claim)),
    )

    expect(await problemOf(response)).toBe('claim-missing')
  })

  it('refuses a receipt whose signature does not verify', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    await sendStatement(origin, asText(claim))
    const receipt = await receiptFor(claim)
    const tampered = {
      ...receipt,
      payload: { ...receipt.payload, receivedAt: '2020-01-01T00:00:00.000Z' },
    }

    const response = await sendStatement(origin, asText(tampered))

    expect(await problemOf(response)).toBe('bad-signature')
  })

  it('stores a session record once a claim it lists is stored', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    // The other claim is from a recording this host was never sent.
    const record = await sessionListing([
      await statementAddress(claim),
      'f'.repeat(64),
    ])

    const early = await sendStatement(origin, asText(record))
    expect(await problemOf(early)).toBe('claim-missing')

    await sendStatement(origin, asText(claim))
    const late = await sendStatement(origin, asText(record))
    expect(late.status).toBe(201)
    await expect(late.json()).resolves.toMatchObject({
      hash: await statementAddress(record),
    })
  })

  it('refuses a session record whose claim was stored as audio', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    await upload(origin, asText(claim))

    const response = await sendStatement(
      origin,
      asText(await sessionListing([await statementAddress(claim)])),
    )

    expect(await problemOf(response)).toBe('claim-missing')
  })

  it('refuses a session record whose signature does not verify', async () => {
    const { origin } = await startHost()
    await upload(origin, AUDIO)
    const claim = await signedClaim()
    await sendStatement(origin, asText(claim))
    const record = await sessionListing([await statementAddress(claim)])
    const tampered = {
      ...record,
      payload: { ...record.payload, closedAt: '2030-01-01T00:00:00.000Z' },
    }

    const response = await sendStatement(origin, asText(tampered))

    expect(await problemOf(response)).toBe('bad-signature')
  })

  it('rejects an oversized statement', async () => {
    const { origin } = await startHost()

    const response = await sendStatement(origin, 'x'.repeat(70 * 1024))

    expect(response.status).toBe(413)
  })

  describe('tapes and their confirmations', () => {
    /**
     * A host of its own, for copying statements to somewhere that took no part
     * in making them. `startSyncServer` is a singleton, so a second one has to
     * be built from the handler, as `startCappedHost` does.
     */
    async function startSecondHost() {
      const blobRoot = await tempDir('tapes-blobs-')
      const handle = createBlobRequestHandler({
        store: createBlobStore(blobRoot),
        token: TOKEN,
      })
      extraServer = http.createServer((request, response) => {
        void handle(request, response).then((handled) => {
          if (!handled) {
            response.writeHead(404)
            response.end()
          }
        })
      })
      const port = await new Promise<number>((resolve) => {
        extraServer!.listen(0, '127.0.0.1', () => {
          const address = extraServer!.address()
          resolve(typeof address === 'object' && address ? address.port : 0)
        })
      })
      return { origin: `http://127.0.0.1:${port}`, blobRoot }
    }

    /** A tape over `takes`, crediting Sam and Ada. */
    async function signedTape(takes: string[], keys?: CryptoKeyPair) {
      return createTape(
        {
          title: 'Two clocks, no master',
          takes,
          credits: [
            { personKey: samKey, personName: 'Sam', roles: ['drums'] },
            { personKey: adaKey, personName: 'Ada', roles: ['bass'] },
          ],
          assembledAt: new Date('2026-11-20T18:00:00.000Z'),
        },
        keys ?? samKeys,
      )
    }

    /** A host holding the audio and one claim over it, plus that tape. */
    async function hostWithTape() {
      const { origin } = await startHost()
      await upload(origin, AUDIO)
      const claim = await signedClaim()
      await sendStatement(origin, asText(claim))
      const tape = await signedTape([await statementAddress(claim)])
      return { origin, claim, tape }
    }

    it('stores a tape once it holds one of the takes it lists', async () => {
      const { origin } = await startHost()
      await upload(origin, AUDIO)
      const claim = await signedClaim()
      await sendStatement(origin, asText(claim))
      // A take this host was never sent, listed alongside one it holds.
      const tape = await signedTape([
        'cd'.repeat(32),
        await statementAddress(claim),
      ])

      const response = await sendStatement(origin, asText(tape))

      expect(response.status).toBe(201)
      expect(((await response.json()) as { hash: string }).hash).toBe(
        await statementAddress(tape),
      )
    })

    it('refuses a tape listing no take it holds', async () => {
      const { origin } = await startHost()
      await upload(origin, AUDIO)
      const tape = await signedTape(['cd'.repeat(32)])

      expect(await problemOf(await sendStatement(origin, asText(tape)))).toBe(
        'claim-missing',
      )
    })

    it('refuses a tape naming a take that was stored as audio', async () => {
      const { origin } = await startHost()
      await upload(origin, AUDIO)
      const claim = await signedClaim()
      // Stored under an audio MIME type, so nothing checked it as a claim.
      await upload(origin, asText(claim), { contentType: 'audio/wav' })
      const tape = await signedTape([await statementAddress(claim)])

      expect(await problemOf(await sendStatement(origin, asText(tape)))).toBe(
        'claim-missing',
      )
    })

    it('refuses a tape whose signature does not verify', async () => {
      const { origin, tape } = await hostWithTape()
      const retitled = {
        ...tape,
        payload: { ...tape.payload, title: 'Renamed by a peer' },
      }

      expect(
        await problemOf(await sendStatement(origin, asText(retitled))),
      ).toBe('bad-signature')
    })

    it('refuses a tape that is not in canonical form', async () => {
      const { origin, tape } = await hostWithTape()

      expect(
        await problemOf(
          await sendStatement(origin, JSON.stringify(tape, null, 2)),
        ),
      ).toBe('not-canonical')
    })

    it('stores a confirmation once it holds the tape it names', async () => {
      const { origin, tape } = await hostWithTape()
      await sendStatement(origin, asText(tape))
      const confirmation = await createTapeConfirmation(
        { tape: await statementAddress(tape) },
        adaKeys,
      )

      const response = await sendStatement(origin, asText(confirmation))

      expect(response.status).toBe(201)
      expect(((await response.json()) as { hash: string }).hash).toBe(
        await statementAddress(confirmation),
      )
    })

    it('refuses a confirmation for a tape it does not hold', async () => {
      const { origin, tape } = await hostWithTape()
      const confirmation = await createTapeConfirmation(
        { tape: await statementAddress(tape) },
        adaKeys,
      )

      expect(
        await problemOf(await sendStatement(origin, asText(confirmation))),
      ).toBe('tape-missing')
    })

    it('refuses a confirmation naming a tape that was stored as audio', async () => {
      const { origin, tape } = await hostWithTape()
      await upload(origin, asText(tape), { contentType: 'audio/wav' })
      const confirmation = await createTapeConfirmation(
        { tape: await statementAddress(tape) },
        adaKeys,
      )

      expect(
        await problemOf(await sendStatement(origin, asText(confirmation))),
      ).toBe('tape-missing')
    })

    it('refuses a confirmation from someone the tape does not credit', async () => {
      const { origin, tape } = await hostWithTape()
      await sendStatement(origin, asText(tape))
      const uninvited = await createTapeConfirmation(
        { tape: await statementAddress(tape) },
        await generateSigningKeyPair(),
      )

      expect(
        await problemOf(await sendStatement(origin, asText(uninvited))),
      ).toBe('not-credited')
    })

    it('refuses a confirmation whose signature does not verify', async () => {
      const { origin, tape } = await hostWithTape()
      await sendStatement(origin, asText(tape))
      const confirmation = await createTapeConfirmation(
        { tape: await statementAddress(tape) },
        adaKeys,
      )
      const reassigned = {
        ...confirmation,
        payload: { ...confirmation.payload, personKey: samKey },
      }

      expect(
        await problemOf(await sendStatement(origin, asText(reassigned))),
      ).toBe('bad-signature')
    })

    it('takes a tape and its confirmations copied to another host', async () => {
      // This host holds the audio and the claim but took no part in the
      // assembling. It is the shape of the problem TAP-212 fixed for session
      // records, so it is covered here for tapes too.
      const { origin } = await startSecondHost()
      await upload(origin, AUDIO)
      const claim = await signedClaim()
      const tape = await signedTape([await statementAddress(claim)])
      const confirmation = await createTapeConfirmation(
        { tape: await statementAddress(tape) },
        adaKeys,
      )

      // In order: each statement is refused until the one it depends on is
      // stored.
      for (const signed of [claim, tape, confirmation]) {
        expect((await sendStatement(origin, asText(signed))).status).toBe(201)
      }

      for (const signed of [claim, tape, confirmation]) {
        const address = await statementAddress(signed)
        const fetched = await fetch(`${origin}/blobs/${address}`, {
          headers: authed(),
        })
        expect(fetched.headers.get('content-type')).toBe('application/json')
        expect(await fetched.json()).toEqual(signed)
      }
    })

    it('refuses a confirmation sent before the tape it names', async () => {
      const { origin, tape } = await hostWithTape()
      const confirmation = await createTapeConfirmation(
        { tape: await statementAddress(tape) },
        adaKeys,
      )

      expect(
        await problemOf(await sendStatement(origin, asText(confirmation))),
      ).toBe('tape-missing')
      expect((await sendStatement(origin, asText(tape))).status).toBe(201)
      expect((await sendStatement(origin, asText(confirmation))).status).toBe(
        201,
      )
    })
  })
})
