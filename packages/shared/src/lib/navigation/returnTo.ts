const BACKEND_PREFIX = '/backend'
const RETURN_TO_MAX_LENGTH = 2048
const RETURN_TO_PARSE_BASE = 'https://open-mercato.invalid'
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

function isBackendPathname(pathname: string): boolean {
  return pathname === BACKEND_PREFIX || pathname.startsWith(`${BACKEND_PREFIX}/`)
}

/**
 * Returns `returnTo` only when it is a same-origin backoffice path (a single
 * leading slash under `/backend`); otherwise returns `fallback`. `returnTo`
 * usually comes from the query string, so it MUST pass through this before it
 * is rendered as a link or passed to `router.push`.
 */
export function resolveBackendReturnTo(returnTo: string | null | undefined, fallback: string): string {
  if (typeof returnTo !== 'string') return fallback
  if (!returnTo.length || returnTo.length > RETURN_TO_MAX_LENGTH) return fallback
  if (!/^\/backend(?:[/?#]|$)/.test(returnTo)) return fallback
  if (returnTo.includes('\\') || CONTROL_CHARACTERS.test(returnTo)) return fallback
  try {
    const base = new URL(RETURN_TO_PARSE_BASE)
    const parsed = new URL(returnTo, base)
    if (parsed.origin !== base.origin) return fallback
    if (parsed.pathname.includes('//') || !isBackendPathname(parsed.pathname)) return fallback
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return fallback
  }
}

export function buildHrefWithReturnTo(href: string, returnTo?: string | null): string {
  const normalizedHref = typeof href === 'string' ? href.trim() : ''
  const normalizedReturnTo = typeof returnTo === 'string' ? returnTo.trim() : ''

  if (!normalizedHref.length || !normalizedReturnTo.length) {
    return normalizedHref
  }

  const hashIndex = normalizedHref.indexOf('#')
  const baseHref = hashIndex >= 0 ? normalizedHref.slice(0, hashIndex) : normalizedHref
  const hash = hashIndex >= 0 ? normalizedHref.slice(hashIndex) : ''

  const queryIndex = baseHref.indexOf('?')
  const pathname = queryIndex >= 0 ? baseHref.slice(0, queryIndex) : baseHref
  const query = queryIndex >= 0 ? baseHref.slice(queryIndex + 1) : ''
  const params = new URLSearchParams(query)

  if (!params.has('returnTo')) {
    params.set('returnTo', normalizedReturnTo)
  }

  const nextQuery = params.toString()
  return `${pathname}${nextQuery.length ? `?${nextQuery}` : ''}${hash}`
}
