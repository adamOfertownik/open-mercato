import net from 'node:net'
import tls from 'node:tls'
import type { AddressInfo } from 'node:net'
import { getImapChannelAdapter } from '../adapter'
import { channelImapHealthCheck } from '../health'
import {
  getImapClient,
  setImapClient,
  type ImapConnectionOptions,
} from '../imap-client'
import {
  getSmtpClient,
  setSmtpClient,
  type SmtpConnectionOptions,
} from '../smtp-client'
import { validateImapCredentials } from '../validate-credentials'

/**
 * Spellings Node dials straight onto the loopback listeners below. The guard
 * forwards only these (plus the canonical loopback forms a fix might normalize
 * to) so a real handshake can be observed. Every other destination is refused
 * inside the test process and never leaves it.
 */
const LOOPBACK_DIAL_HOSTS = new Set([
  '0::1',
  '::0001',
  '::0:1',
  '0::0:1',
  '::1%lo',
  '0:0:0:0:0:ffff:127.0.0.1',
  '0:0:0:0:0:ffff:7f00:1',
  '0:0:0:0:0:ffff:127.0.0.1'.toUpperCase(),
  '::1',
  '127.0.0.1',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '0:0:0:0:0:0:0:1',
  '0000:0000:0000:0000:0000:0000:0000:0001',
])

const NON_CANONICAL_LOOPBACK = [
  '0::1',
  '::0001',
  '::0:1',
  '0::0:1',
  '::1%lo',
  '0:0:0:0:0:ffff:127.0.0.1',
  '0:0:0:0:0:FFFF:127.0.0.1',
  '0:0:0:0:0:ffff:7f00:1',
]

const NON_CANONICAL_OTHER_INTERNAL = [
  '0:0:0:0:0:ffff:169.254.169.254',
  '0:0:0:0:0:ffff:10.0.0.1',
  '0:0:0:0:0:ffff:192.168.1.1',
  '0:0:0:0:0:ffff:172.16.0.1',
  'fe90::1',
  'febf::1',
  '0::0',
]

const ALREADY_BLOCKED = [
  '::1',
  '127.0.0.1',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '169.254.169.254',
  'fe80::1',
  'fc00::1',
  '[::1]',
]

const PLACEHOLDER_PASSWORD = 'placeholder-password'
const SCOPE = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  organizationId: '00000000-0000-4000-8000-000000000002',
}

type DialAttempt = { host: string; port: number | undefined }

const dials: DialAttempt[] = []
let accepted = 0
let v4Port = 0
let v6Port = 0
let v4Server: net.Server | undefined
let v6Server: net.Server | undefined
let restoreNet: (() => void) | undefined

function readHost(args: readonly unknown[]): string | undefined {
  const first = args[0]
  if (typeof first === 'object' && first !== null && 'host' in first) {
    const host = (first as { host?: unknown }).host
    if (typeof host === 'string' && host.length > 0) return host
  }
  if (typeof args[0] === 'number' && typeof args[1] === 'string') return args[1]
  return undefined
}

function readPort(args: readonly unknown[]): number | undefined {
  const first = args[0]
  if (typeof first === 'object' && first !== null && 'port' in first) {
    const port = (first as { port?: unknown }).port
    if (typeof port === 'number') return port
  }
  if (typeof args[0] === 'number') return args[0]
  return undefined
}

function mayForward(host: string | undefined): boolean {
  if (!host) return false
  return LOOPBACK_DIAL_HOSTS.has(host) || LOOPBACK_DIAL_HOSTS.has(host.toLowerCase())
}

function refusedSocket(): net.Socket {
  const socket = new net.Socket()
  process.nextTick(() => {
    const error = new Error('connection refused before dial') as NodeJS.ErrnoException
    error.code = 'ECONNREFUSED'
    socket.destroy(error)
  })
  return socket
}

function installDialGuard(): void {
  const originalNet = net.connect
  const originalTls = tls.connect
  const guardedNet = function guardedNetConnect(this: unknown, ...args: unknown[]) {
    const host = readHost(args)
    dials.push({ host: host ?? '', port: readPort(args) })
    if (!mayForward(host)) return refusedSocket()
    return originalNet.apply(this as never, args as never)
  }
  const guardedTls = function guardedTlsConnect(this: unknown, ...args: unknown[]) {
    const host = readHost(args)
    dials.push({ host: host ?? '', port: readPort(args) })
    if (!mayForward(host)) return refusedSocket()
    return originalTls.apply(this as never, args as never)
  }
  ;(net as { connect: typeof net.connect }).connect = guardedNet as typeof net.connect
  ;(tls as { connect: typeof tls.connect }).connect = guardedTls as typeof tls.connect
  restoreNet = () => {
    net.connect = originalNet
    tls.connect = originalTls
  }
}

function listen(host: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      accepted += 1
      socket.destroy()
    })
    server.once('error', reject)
    server.listen(0, host, () => resolve(server))
  })
}

function portOf(host: string): number {
  if (net.isIP(host) === 4) return v4Port
  if (/ffff:(?:\d{1,3}\.){3}\d{1,3}$/i.test(host) || /ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(host)) {
    return v4Port
  }
  return v6Port
}

function credentialBlob(imapHost: string, smtpHost: string, imapPort: number, smtpPort: number) {
  return {
    imapHost,
    imapPort,
    imapTls: 'tls' as const,
    imapUser: 'mailbox-user@example.com',
    imapPassword: PLACEHOLDER_PASSWORD,
    smtpHost,
    smtpPort,
    smtpTls: 'tls' as const,
    smtpUser: 'mailbox-user@example.com',
    smtpPassword: PLACEHOLDER_PASSWORD,
    fromAddress: 'mailbox-user@example.com',
  }
}

function imapOptions(host: string, transport: ImapConnectionOptions['transport']): ImapConnectionOptions {
  return {
    host,
    port: portOf(host),
    user: 'mailbox-user@example.com',
    pass: PLACEHOLDER_PASSWORD,
    transport,
    timeoutMs: 1_000,
    connectTimeoutMs: 1_000,
  }
}

function smtpOptions(host: string, transport: SmtpConnectionOptions['transport']): SmtpConnectionOptions {
  return {
    host,
    port: portOf(host),
    user: 'mailbox-user@example.com',
    pass: PLACEHOLDER_PASSWORD,
    transport,
    timeoutMs: 1_000,
  }
}

async function expectNoInternalDial(
  run: () => Promise<unknown>,
  allowedHosts: readonly string[] = [],
): Promise<void> {
  const dialsBefore = dials.length
  const acceptedBefore = accepted
  await run().catch(() => undefined)
  const newDials = dials.slice(dialsBefore)
  const allowed = new Set(allowedHosts.map((host) => host.toLowerCase()))
  const forbidden = newDials.filter((dial) => !allowed.has(dial.host.toLowerCase()))
  const newAccepts = accepted - acceptedBefore
  expect({ forbidden, accepts: newAccepts }).toEqual({ forbidden: [], accepts: 0 })
}

beforeAll(async () => {
  delete process.env.OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS
  installDialGuard()
  v4Server = await listen('127.0.0.1')
  v6Server = await listen('::1')
  v4Port = (v4Server.address() as AddressInfo).port
  v6Port = (v6Server.address() as AddressInfo).port
})

afterAll(() => {
  restoreNet?.()
  v4Server?.close()
  v6Server?.close()
  v4Server?.unref()
  v6Server?.unref()
})

beforeEach(() => {
  delete process.env.OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS
  setImapClient(null)
  setSmtpClient(null)
})

afterEach(() => {
  setImapClient(null)
  setSmtpClient(null)
})

async function exerciseDialSites(host: string): Promise<void> {
  const imap = getImapClient()
  const smtp = getSmtpClient()
  await expectNoInternalDial(() => imap.connectAndValidate(imapOptions(host, 'tls')))
  await expectNoInternalDial(() => imap.connectAndValidate(imapOptions(host, 'starttls')))
  await expectNoInternalDial(() => smtp.verify(smtpOptions(host, 'tls')))
  await expectNoInternalDial(() => smtp.verify(smtpOptions(host, 'starttls')))
}

describe('mailbox connect refuses internal hosts before opening a socket', () => {
  it.each(ALREADY_BLOCKED)('does not dial canonical internal host %s', async (host) => {
    await exerciseDialSites(host)
  })

  it.each(NON_CANONICAL_LOOPBACK)(
    'does not dial loopback when it is spelled %s',
    async (host) => {
      await exerciseDialSites(host)
    },
  )

  it.each(NON_CANONICAL_OTHER_INTERNAL)(
    'does not dial internal address %s',
    async (host) => {
      await exerciseDialSites(host)
    },
  )
})

describe('every mailbox operation that dials shares the same refusal', () => {
  const representative = ['0::1', '0:0:0:0:0:ffff:127.0.0.1', '0:0:0:0:0:ffff:169.254.169.254']

  it.each(representative)('IMAP fetch, search, and append do not dial %s', async (host) => {
    const imap = getImapClient()
    const options = imapOptions(host, 'tls')
    await expectNoInternalDial(() => imap.selectInbox(options))
    await expectNoInternalDial(() => imap.fetchUidRange(options, '1:*', { limit: 1 }))
    await expectNoInternalDial(() =>
      imap.searchUidsByFromAndSince(options, { fromAddresses: ['person@example.com'] }),
    )
    await expectNoInternalDial(() => imap.appendSent(options, Buffer.from('placeholder-message')))
  })

  it.each(representative)('SMTP send does not dial %s', async (host) => {
    await expectNoInternalDial(() =>
      getSmtpClient().send(smtpOptions(host, 'tls'), {
        from: 'mailbox-user@example.com',
        to: ['recipient@example.com'],
        subject: 'placeholder',
        text: 'placeholder',
      }),
    )
  })

  it.each(representative)('credential validation does not dial %s', async (host) => {
    const imapInternal = credentialBlob(host, 'smtp.example.com', portOf(host), 465)
    await expectNoInternalDial(() => validateImapCredentials(imapInternal), ['smtp.example.com'])
    const smtpInternal = credentialBlob('imap.example.com', host, 993, portOf(host))
    await expectNoInternalDial(async () => {
      const imap = getImapClient()
      const connectAndValidate = imap.connectAndValidate.bind(imap)
      imap.connectAndValidate = async (options) => {
        if (options.host !== 'imap.example.com') return connectAndValidate(options)
        return { capabilities: [] }
      }
      try {
        await validateImapCredentials(smtpInternal)
      } finally {
        imap.connectAndValidate = connectAndValidate
      }
    }, ['imap.example.com'])
  })

  it.each(representative)('health check and the channel adapter do not dial %s', async (host) => {
    const credentials = credentialBlob(host, host, portOf(host), portOf(host))
    const adapter = getImapChannelAdapter()
    await expectNoInternalDial(() => channelImapHealthCheck.check(credentials, SCOPE))
    await expectNoInternalDial(() =>
      adapter.validateCredentials!({
        providerKey: 'imap',
        credentials,
        scope: SCOPE,
      }),
    )
    await expectNoInternalDial(() =>
      adapter.fetchHistory({
        conversationId: '00000000-0000-4000-8000-000000000003',
        credentials,
        scope: SCOPE,
      }),
    )
    await expectNoInternalDial(() =>
      adapter.importHistory({
        credentials,
        scope: SCOPE,
        sinceDays: 1,
        maxMessages: 1,
      }),
    )
    await expectNoInternalDial(() =>
      adapter.sendMessage({
        credentials,
        scope: SCOPE,
        content: { text: 'placeholder' },
        metadata: { to: ['recipient@example.com'], subject: 'placeholder' },
      }),
    )
  })
})

