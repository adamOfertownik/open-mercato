import type {
  SystemStatusCategory,
  SystemStatusCategoryKey,
  SystemStatusItem,
  SystemStatusSnapshot,
  SystemStatusVariableKind,
  SystemStatusState,
  SystemStatusRuntimeMode,
} from './system-status.types'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

type SystemStatusVariableDefinition = {
  key: string
  category: SystemStatusCategoryKey
  kind: SystemStatusVariableKind
  labelKey: string
  descriptionKey: string
  docUrl: string | null
  defaultValue: string | null
  valueTransform?: (raw: string | undefined) => string | undefined
}

const CATEGORY_ORDER: SystemStatusCategoryKey[] = [
  'profiling',
  'logging',
  'security',
  'caching',
  'query_index',
  'entities',
]

const CATEGORY_METADATA: Record<
  SystemStatusCategoryKey,
  { labelKey: string; descriptionKey: string | null }
> = {
  profiling: {
    labelKey: 'configs.systemStatus.categories.profiling',
    descriptionKey: 'configs.systemStatus.categories.profilingDescription',
  },
  logging: {
    labelKey: 'configs.systemStatus.categories.logging',
    descriptionKey: 'configs.systemStatus.categories.loggingDescription',
  },
  security: {
    labelKey: 'configs.systemStatus.categories.security',
    descriptionKey: 'configs.systemStatus.categories.securityDescription',
  },
  caching: {
    labelKey: 'configs.systemStatus.categories.caching',
    descriptionKey: 'configs.systemStatus.categories.cachingDescription',
  },
  query_index: {
    labelKey: 'configs.systemStatus.categories.queryIndex',
    descriptionKey: 'configs.systemStatus.categories.queryIndexDescription',
  },
  entities: {
    labelKey: 'configs.systemStatus.categories.entities',
    descriptionKey: 'configs.systemStatus.categories.entitiesDescription',
  },
}

const SYSTEM_STATUS_DOC_BASE = 'https://docs.openmercato.com/docs/framework/operations/system-status'
const DEFAULT_SQLITE_CACHE_PATH = './.mercato/cache/cache.db'

const FULLY_MASKED_CONNECTION_VALUE = '********'
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//
const CONNINFO_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const DISPLAYABLE_URL_HOST_PATTERN = /^[A-Za-z0-9._~%,:[\]-]*$/
// Allowlist, not denylist: any other parameter (password, sslpassword, passfile, sslkey, options, ...) may carry a secret.
const DISPLAYABLE_CONNECTION_PARAMS = new Set([
  'host',
  'hostaddr',
  'port',
  'dbname',
  'sslmode',
  'connect_timeout',
  'target_session_attrs',
  'application_name',
])

function filterDisplayableQuery(query: string): string {
  const source = new URLSearchParams(query)
  const kept = new URLSearchParams()
  for (const [key, value] of source) {
    if (DISPLAYABLE_CONNECTION_PARAMS.has(key)) kept.append(key, value)
  }
  const serialized = kept.toString()
  return serialized ? `?${serialized}` : ''
}

function buildDisplayableUrl(scheme: string, remainder: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(`${scheme}${remainder}`)
  } catch {
    return null
  }
  if (!DISPLAYABLE_URL_HOST_PATTERN.test(parsed.host) || parsed.pathname.includes('@')) return null
  return `${scheme}${parsed.host}${parsed.pathname}${filterDisplayableQuery(parsed.search)}`
}

function maskUrlConnectionString(value: string): string {
  const schemeEnd = value.indexOf('://') + 3
  const scheme = value.slice(0, schemeEnd)
  const rest = value.slice(schemeEnd)

  // libpq ends userinfo at the last '@' before the first '/', even across '?' or '#'; strip at least that much.
  const slashIndex = rest.indexOf('/')
  const authority = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest
  const withoutUserInfo = rest.slice(authority.lastIndexOf('@') + 1)

  return (
    buildDisplayableUrl(scheme, withoutUserInfo) ??
    buildDisplayableUrl(scheme, rest.slice(rest.lastIndexOf('@') + 1)) ??
    FULLY_MASKED_CONNECTION_VALUE
  )
}

function parseKeywordConnectionString(value: string): Array<[string, string]> | null {
  const pairs: Array<[string, string]> = []
  let index = 0
  const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char)
  const skipSpaces = () => {
    while (isSpace(value[index])) index += 1
  }

  skipSpaces()
  while (index < value.length) {
    const keyStart = index
    while (index < value.length && value[index] !== '=' && !isSpace(value[index])) index += 1
    const key = value.slice(keyStart, index)
    skipSpaces()
    if (value[index] !== '=' || !CONNINFO_KEY_PATTERN.test(key)) return null
    index += 1
    skipSpaces()

    let parsedValue = ''
    if (value[index] === "'") {
      index += 1
      let closed = false
      while (index < value.length) {
        const char = value[index]
        if (char === '\\' && index + 1 < value.length) {
          parsedValue += value[index + 1]
          index += 2
          continue
        }
        if (char === "'") {
          closed = true
          index += 1
          break
        }
        parsedValue += char
        index += 1
      }
      if (!closed) return null
    } else {
      while (index < value.length && !isSpace(value[index])) {
        if (value[index] === '\\' && index + 1 < value.length) {
          parsedValue += value[index + 1]
          index += 2
          continue
        }
        parsedValue += value[index]
        index += 1
      }
    }

    pairs.push([key, parsedValue])
    skipSpaces()
  }

  return pairs.length > 0 ? pairs : null
}

function formatKeywordValue(value: string): string {
  if (value && !/[\s'\\]/.test(value)) return value
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function maskKeywordConnectionString(value: string): string {
  const pairs = parseKeywordConnectionString(value)
  if (!pairs) return FULLY_MASKED_CONNECTION_VALUE
  const kept = pairs.filter(([key]) => DISPLAYABLE_CONNECTION_PARAMS.has(key))
  if (kept.length === 0) return FULLY_MASKED_CONNECTION_VALUE
  return kept.map(([key, entry]) => `${key}=${formatKeywordValue(entry)}`).join(' ')
}

function maskConnectionCredentials(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (!trimmed) return trimmed

  if (URL_SCHEME_PATTERN.test(trimmed)) return maskUrlConnectionString(trimmed)
  return maskKeywordConnectionString(trimmed)
}

export const SYSTEM_STATUS_VARIABLES: SystemStatusVariableDefinition[] = [
  {
    key: 'OM_PROFILE',
    category: 'profiling',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.omProfile.label',
    descriptionKey: 'configs.systemStatus.variables.omProfile.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#om_profile`,
    defaultValue: '',
  },
  {
    key: 'NEXT_PUBLIC_OM_PROFILE',
    category: 'profiling',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.nextPublicOmProfile.label',
    descriptionKey: 'configs.systemStatus.variables.nextPublicOmProfile.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#next_public_om_profile`,
    defaultValue: '',
  },
  {
    key: 'OM_CRUD_PROFILE',
    category: 'profiling',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.omCrudProfile.label',
    descriptionKey: 'configs.systemStatus.variables.omCrudProfile.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#om_crud_profile`,
    defaultValue: '',
  },
  {
    key: 'OM_QE_PROFILE',
    category: 'profiling',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.omQeProfile.label',
    descriptionKey: 'configs.systemStatus.variables.omQeProfile.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#om_qe_profile`,
    defaultValue: '',
  },
  {
    key: 'QUERY_ENGINE_DEBUG_SQL',
    category: 'logging',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.queryEngineDebugSql.label',
    descriptionKey: 'configs.systemStatus.variables.queryEngineDebugSql.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#query_engine_debug_sql`,
    defaultValue: 'false',
  },
  {
    key: 'LOG_VERBOSITY',
    category: 'logging',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.logVerbosity.label',
    descriptionKey: 'configs.systemStatus.variables.logVerbosity.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#log_verbosity`,
    defaultValue: '',
  },
  {
    key: 'LOG_LEVEL',
    category: 'logging',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.logLevel.label',
    descriptionKey: 'configs.systemStatus.variables.logLevel.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#log_level`,
    defaultValue: '',
  },
  {
    key: 'OM_PASSWORD_MIN_LENGTH',
    category: 'security',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.passwordMinLength.label',
    descriptionKey: 'configs.systemStatus.variables.passwordMinLength.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#om_password_min_length`,
    defaultValue: '6',
  },
  {
    key: 'DATABASE_URL',
    category: 'security',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.databaseUrl.label',
    descriptionKey: 'configs.systemStatus.variables.databaseUrl.description',
    docUrl: null,
    defaultValue: null,
    valueTransform: maskConnectionCredentials,
  },
  {
    key: 'OM_PASSWORD_REQUIRE_DIGIT',
    category: 'security',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.passwordRequireDigit.label',
    descriptionKey: 'configs.systemStatus.variables.passwordRequireDigit.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#om_password_require_digit`,
    defaultValue: 'true',
  },
  {
    key: 'OM_PASSWORD_REQUIRE_UPPERCASE',
    category: 'security',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.passwordRequireUppercase.label',
    descriptionKey: 'configs.systemStatus.variables.passwordRequireUppercase.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#om_password_require_uppercase`,
    defaultValue: 'true',
  },
  {
    key: 'OM_PASSWORD_REQUIRE_SPECIAL',
    category: 'security',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.passwordRequireSpecial.label',
    descriptionKey: 'configs.systemStatus.variables.passwordRequireSpecial.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#om_password_require_special`,
    defaultValue: 'true',
  },
  {
    key: 'ENABLE_CRUD_API_CACHE',
    category: 'caching',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.enableCrudApiCache.label',
    descriptionKey: 'configs.systemStatus.variables.enableCrudApiCache.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#enable_crud_api_cache`,
    defaultValue: 'false',
  },
  {
    key: 'CACHE_STRATEGY',
    category: 'caching',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.cacheStrategy.label',
    descriptionKey: 'configs.systemStatus.variables.cacheStrategy.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#cache_strategy`,
    defaultValue: 'memory',
  },
  {
    key: 'CACHE_TTL',
    category: 'caching',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.cacheTtl.label',
    descriptionKey: 'configs.systemStatus.variables.cacheTtl.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#cache_ttl`,
    defaultValue: '',
  },
  {
    key: 'CACHE_SQLITE_PATH',
    category: 'caching',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.cacheSqlitePath.label',
    descriptionKey: 'configs.systemStatus.variables.cacheSqlitePath.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#cache_sqlite_path`,
    defaultValue: DEFAULT_SQLITE_CACHE_PATH,
  },
  {
    key: 'SCHEDULE_AUTO_REINDEX',
    category: 'query_index',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.scheduleAutoReindex.label',
    descriptionKey: 'configs.systemStatus.variables.scheduleAutoReindex.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#schedule_auto_reindex`,
    defaultValue: 'true',
  },
  {
    key: 'OPTIMIZE_INDEX_COVERAGE_STATS',
    category: 'query_index',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.optimizeIndexCoverageStats.label',
    descriptionKey: 'configs.systemStatus.variables.optimizeIndexCoverageStats.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#optimize_index_coverage_stats`,
    defaultValue: 'false',
  },
  {
    key: 'FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES',
    category: 'query_index',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.forceQueryIndexOnPartialIndexes.label',
    descriptionKey: 'configs.systemStatus.variables.forceQueryIndexOnPartialIndexes.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#force_query_index_on_partial_indexes`,
    defaultValue: 'false',
  },
  {
    key: 'QUERY_INDEX_WARMUP_ENABLED',
    category: 'query_index',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.queryIndexWarmupEnabled.label',
    descriptionKey: 'configs.systemStatus.variables.queryIndexWarmupEnabled.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#query_index_warmup_enabled`,
    defaultValue: 'true',
  },
  {
    key: 'QUERY_INDEX_WARMUP_THROTTLE_MS',
    category: 'query_index',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.queryIndexWarmupThrottleMs.label',
    descriptionKey: 'configs.systemStatus.variables.queryIndexWarmupThrottleMs.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#query_index_warmup_throttle_ms`,
    defaultValue: String(5 * 60 * 1000),
  },
  {
    key: 'QUERY_INDEX_WARMUP_CONCURRENCY',
    category: 'query_index',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.queryIndexWarmupConcurrency.label',
    descriptionKey: 'configs.systemStatus.variables.queryIndexWarmupConcurrency.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#query_index_warmup_concurrency`,
    defaultValue: '10',
  },
  {
    key: 'QUERY_INDEX_WARMUP_STAGGER_MS',
    category: 'query_index',
    kind: 'string',
    labelKey: 'configs.systemStatus.variables.queryIndexWarmupStaggerMs.label',
    descriptionKey: 'configs.systemStatus.variables.queryIndexWarmupStaggerMs.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#query_index_warmup_stagger_ms`,
    defaultValue: '0',
  },
  {
    key: 'ENTITIES_BACKCOMPAT_EAV_FOR_CUSTOM',
    category: 'entities',
    kind: 'boolean',
    labelKey: 'configs.systemStatus.variables.entitiesBackcompatEav.label',
    descriptionKey: 'configs.systemStatus.variables.entitiesBackcompatEav.description',
    docUrl: `${SYSTEM_STATUS_DOC_BASE}#entities_backcompat_eav_for_custom`,
    defaultValue: 'false',
  },
]

type AnalyzedValue = { state: SystemStatusState; value: string | null; normalizedValue: string | null }

function analyzeBooleanValue(raw: string | undefined): AnalyzedValue {
  if (typeof raw !== 'string') {
    return { state: 'unset', value: null, normalizedValue: null }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { state: 'unset', value: null, normalizedValue: null }
  const parsed = parseBooleanToken(trimmed)
  if (parsed === true) {
    return { state: 'enabled', value: trimmed, normalizedValue: 'true' }
  }
  if (parsed === false) {
    return { state: 'disabled', value: trimmed, normalizedValue: 'false' }
  }
  return { state: 'unknown', value: trimmed, normalizedValue: trimmed }
}

function analyzeStringValue(raw: string | undefined): AnalyzedValue {
  if (typeof raw !== 'string') {
    return { state: 'unset', value: null, normalizedValue: null }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { state: 'unset', value: null, normalizedValue: null }
  return { state: 'set', value: trimmed, normalizedValue: trimmed }
}

function toItem(definition: SystemStatusVariableDefinition, env: Record<string, string | undefined>): SystemStatusItem {
  const raw = definition.valueTransform ? definition.valueTransform(env[definition.key]) : env[definition.key]
  const analyzed = definition.kind === 'boolean' ? analyzeBooleanValue(raw) : analyzeStringValue(raw)
  return {
    key: definition.key,
    category: definition.category,
    kind: definition.kind,
    labelKey: definition.labelKey,
    descriptionKey: definition.descriptionKey,
    docUrl: definition.docUrl,
    defaultValue: definition.defaultValue,
    state: analyzed.state,
    value: analyzed.value,
    normalizedValue: analyzed.normalizedValue,
  }
}

function buildCategorySnapshot(
  key: SystemStatusCategoryKey,
  items: SystemStatusItem[],
): SystemStatusCategory {
  const metadata = CATEGORY_METADATA[key]
  return {
    key,
    labelKey: metadata.labelKey,
    descriptionKey: metadata.descriptionKey,
    items,
  }
}

function resolveRuntimeMode(env: Record<string, string | undefined>): SystemStatusRuntimeMode {
  const raw = env.NODE_ENV
  if (typeof raw !== 'string') return 'unknown'
  const value = raw.trim().toLowerCase()
  if (value === 'development') return 'development'
  if (value === 'production') return 'production'
  if (value === 'test') return 'test'
  return 'unknown'
}

export function buildSystemStatusSnapshot(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): SystemStatusSnapshot {
  const byCategory = new Map<SystemStatusCategoryKey, SystemStatusItem[]>()
  for (const definition of SYSTEM_STATUS_VARIABLES) {
    const bucket = byCategory.get(definition.category)
    const item = toItem(definition, env)
    if (bucket) {
      bucket.push(item)
    } else {
      byCategory.set(definition.category, [item])
    }
  }

  const categories: SystemStatusCategory[] = []
  for (const categoryKey of CATEGORY_ORDER) {
    const items = byCategory.get(categoryKey) ?? []
    categories.push(buildCategorySnapshot(categoryKey, items))
  }

  return {
    generatedAt: new Date().toISOString(),
    runtimeMode: resolveRuntimeMode(env),
    categories,
  }
}
