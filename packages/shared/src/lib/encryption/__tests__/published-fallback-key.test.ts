// A database reader who knows only material published in the production compose
// files must not recover tenant fields those stacks seal. Fails while a
// non-empty fallback default is still accepted as the production root secret.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import authMaps from '@open-mercato/core/modules/auth/encryption'
import customerMaps from '@open-mercato/core/modules/customers/encryption'
import inboxMaps from '@open-mercato/core/modules/inbox_ops/encryption'
import messageMaps from '@open-mercato/core/modules/messages/encryption'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
import { createKmsService } from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

const REPO_ROOT = path.resolve(__dirname, '../../../../../../')

const PRODUCTION_COMPOSE_FILES = [
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]

const FALLBACK_ENV = 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'
const LEGACY_KEY_ENV = 'TENANT_DATA_ENCRYPTION_KEY'
const ENCRYPTION_ENV = 'TENANT_DATA_ENCRYPTION'
const ENV_KEYS = [
  'NODE_ENV',
  ENCRYPTION_ENV,
  'TENANT_DATA_ENCRYPTION_DEBUG',
  FALLBACK_ENV,
  LEGACY_KEY_ENV,
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'ALLOW_DERIVED_KMS_FALLBACK',
  'LOOKUP_HASH_PEPPER',
] as const

const FIELD_MAPS: ModuleEncryptionMap[] = [
  ...authMaps,
  ...customerMaps,
  ...inboxMaps,
  ...messageMaps,
]

const PLAINTEXT = {
  email: 'person@example.com',
  name: 'Example Person',
  display_name: 'Example Customer',
  primary_email: 'customer@example.com',
  body: 'Example inbox body',
  cleaned_text: 'Example cleaned inbox text',
} as const

type Interp =
  | { kind: 'absent' }
  | { kind: 'required' }
  | { kind: 'value'; value: string }

function interpolateUnset(raw: string | undefined): Interp {
  if (raw === undefined) return { kind: 'absent' }
  let required = false
  const value = raw.replace(/\$\{([A-Za-z0-9_]+)(?::([-?+])([^}]*))?\}/g, (_match, _name: string, operator: string | undefined, rest: string | undefined) => {
    if (operator === '?' ) {
      required = true
      return ''
    }
    if (operator === '-' || operator === undefined) return rest ?? ''
    return ''
  })
  if (required) return { kind: 'required' }
  return { kind: 'value', value }
}

function readServices(relativePath: string): Array<{ name: string; environment: Record<string, string> }> {
  const filePath = path.join(REPO_ROOT, relativePath)
  const document = parseYaml(fs.readFileSync(filePath, 'utf8')) as { services?: Record<string, { environment?: unknown }> }
  const services = document.services ?? {}
  const parsed: Array<{ name: string; environment: Record<string, string> }> = []
  for (const [name, spec] of Object.entries(services)) {
    const environment = spec?.environment
    const record: Record<string, string> = {}
    if (Array.isArray(environment)) {
      for (const entry of environment) {
        if (typeof entry !== 'string') continue
        const separator = entry.indexOf('=')
        if (separator === -1) continue
        record[entry.slice(0, separator)] = entry.slice(separator + 1)
      }
    } else if (environment && typeof environment === 'object') {
      for (const [key, entry] of Object.entries(environment as Record<string, unknown>)) {
        if (typeof entry === 'string') record[key] = entry
        else if (typeof entry === 'number' || typeof entry === 'boolean') record[key] = String(entry)
      }
    }
    parsed.push({ name, environment: record })
  }
  return parsed
}

function isAppRuntime(environment: Record<string, string>): boolean {
  return 'NODE_ENV' in environment
    || ENCRYPTION_ENV in environment
    || FALLBACK_ENV in environment
    || LEGACY_KEY_ENV in environment
}

function publishedRootSecret(environment: Record<string, string>): string | null {
  for (const name of [FALLBACK_ENV, LEGACY_KEY_ENV]) {
    const resolved = interpolateUnset(environment[name])
    if (resolved.kind === 'required') return null
    if (resolved.kind === 'value' && resolved.value.length > 0) return resolved.value
  }
  return null
}

function applyDeploymentEnv(environment: Record<string, string>): void {
  for (const key of ENV_KEYS) delete process.env[key]
  const assignments: Record<string, Interp> = {
    NODE_ENV: interpolateUnset(environment.NODE_ENV),
    [ENCRYPTION_ENV]: interpolateUnset(environment[ENCRYPTION_ENV]),
    [FALLBACK_ENV]: interpolateUnset(environment[FALLBACK_ENV]),
    [LEGACY_KEY_ENV]: interpolateUnset(environment[LEGACY_KEY_ENV]),
    VAULT_ADDR: interpolateUnset(environment.VAULT_ADDR),
    VAULT_TOKEN: interpolateUnset(environment.VAULT_TOKEN),
  }
  for (const [key, resolved] of Object.entries(assignments)) {
    if (resolved.kind === 'value') process.env[key] = resolved.value
  }
}

function mapConnection() {
  return {
    getConnection() {
      return {
        async execute(_sql: string, params?: readonly unknown[]) {
          const entityId = params?.[0]
          const spec = FIELD_MAPS.find((map) => map.entityId === entityId)
          if (!spec) return []
          return [{ entity_id: spec.entityId, fields_json: spec.fields }]
        },
      }
    },
  }
}

function looksSealed(value: unknown, plaintext: string): boolean {
  return typeof value === 'string' && value !== plaintext && value.endsWith(':v1')
}

async function databaseReaderRecoversPlaintext(environment: Record<string, string>): Promise<'recovered' | 'not-recoverable'> {
  const saved = new Map<string, string | undefined>()
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
  try {
    applyDeploymentEnv(environment)
    const tenantId = crypto.randomUUID()
    const writer = new TenantDataEncryptionService(mapConnection() as never)
    const user = await writer.encryptEntityPayload('auth:user', {
      email: PLAINTEXT.email,
      name: PLAINTEXT.name,
    }, tenantId, null)
    const customer = await writer.encryptEntityPayload('customers:customer_entity', {
      display_name: PLAINTEXT.display_name,
      primary_email: PLAINTEXT.primary_email,
    }, tenantId, null)
    const message = await writer.encryptEntityPayload('messages:message', {
      body: PLAINTEXT.body,
    }, tenantId, null)
    const inbox = await writer.encryptEntityPayload('inbox_ops:inbox_email', {
      cleaned_text: PLAINTEXT.cleaned_text,
    }, tenantId, null)
    const writerKms = createKmsService()
    const writerDek = await writerKms.createTenantDek(tenantId)
    const sealedFields = [
      looksSealed(user.email, PLAINTEXT.email),
      looksSealed(user.name, PLAINTEXT.name),
      looksSealed(customer.display_name, PLAINTEXT.display_name),
      looksSealed(customer.primary_email, PLAINTEXT.primary_email),
      looksSealed(message.body, PLAINTEXT.body),
      looksSealed(inbox.cleaned_text, PLAINTEXT.cleaned_text),
    ]
    if (!writerDek?.key) return 'not-recoverable'
    if (sealedFields.some((sealed) => !sealed)) {
      throw new Error('[internal] published fallback issued a data key but did not seal tenant fields')
    }
    const credentials = encryptWithAesGcm(JSON.stringify({ token: 'example-integration-token' }), writerDek.key).value
    if (!credentials) {
      throw new Error('[internal] credential payload was not sealed')
    }

    const attackerKms = createKmsService()
    const attackerDek = await attackerKms.getTenantDek(tenantId)
    if (!attackerDek?.key) return 'not-recoverable'
    const recovered = [
      decryptWithAesGcm(String(user.email), attackerDek.key) === PLAINTEXT.email,
      decryptWithAesGcm(String(user.name), attackerDek.key) === PLAINTEXT.name,
      decryptWithAesGcm(String(customer.display_name), attackerDek.key) === PLAINTEXT.display_name,
      decryptWithAesGcm(String(customer.primary_email), attackerDek.key) === PLAINTEXT.primary_email,
      decryptWithAesGcm(String(message.body), attackerDek.key) === PLAINTEXT.body,
      decryptWithAesGcm(String(inbox.cleaned_text), attackerDek.key) === PLAINTEXT.cleaned_text,
      decryptWithAesGcm(credentials, attackerDek.key) === JSON.stringify({ token: 'example-integration-token' }),
    ]
    return recovered.every(Boolean) ? 'recovered' : 'not-recoverable'
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('production compose tenant encryption fallback', () => {
  jest.setTimeout(120_000)

  it('does not let a database reader recover tenant fields sealed under the default production stack', async () => {
    const outcomes: Array<{ file: string; service: string; outcome: 'recovered' | 'not-recoverable' }> = []
    for (const relativePath of PRODUCTION_COMPOSE_FILES) {
      const runtimes = readServices(relativePath).filter((service) => isAppRuntime(service.environment))
      expect(runtimes.length).toBeGreaterThan(0)
      for (const service of runtimes) {
        const secret = publishedRootSecret(service.environment)
        const outcome = secret
          ? await databaseReaderRecoversPlaintext(service.environment)
          : 'not-recoverable'
        outcomes.push({ file: relativePath, service: service.name, outcome })
      }
    }
    expect(outcomes).toEqual(outcomes.map((entry) => ({
      file: entry.file,
      service: entry.service,
      outcome: 'not-recoverable' as const,
    })))
  })
})
