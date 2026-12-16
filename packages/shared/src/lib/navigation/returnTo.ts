export const BACKOFFICE_RETURN_TO_PREFIX = '/backend'

const UNSAFE_RETURN_TO_CHARACTERS = /[\\\u0000-\u001f\u007f]/

/**
 * Accepts only same-origin, root-relative paths inside the backoffice. Anything else
 * (absolute or protocol-relative URLs, backslash tricks, control characters that
 * browsers strip, or paths outside the prefix) returns `null`.
 */
export function sanitizeBackofficeReturnTo(
  value: unknown,
  allowedPrefix: string = BACKOFFICE_RETURN_TO_PREFIX,
): string | null {
  if (typeof value !== 'string') return null
  const candidate = value.trim()
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return null
  if (UNSAFE_RETURN_TO_CHARACTERS.test(candidate)) return null

  const pathEnd = candidate.search(/[?#]/)
  const pathname = pathEnd >= 0 ? candidate.slice(0, pathEnd) : candidate
  if (pathname.includes('//')) return null

  const prefix = allowedPrefix.replace(/\/+$/, '')
  if (!prefix.startsWith('/')) return null
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null

  return candidate
}

export function resolveBackofficeReturnTo(
  value: unknown,
  fallback: string,
  allowedPrefix: string = BACKOFFICE_RETURN_TO_PREFIX,
): string {
  return sanitizeBackofficeReturnTo(value, allowedPrefix) ?? fallback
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
