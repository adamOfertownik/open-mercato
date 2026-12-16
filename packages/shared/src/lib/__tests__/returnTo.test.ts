import {
  buildHrefWithReturnTo,
  resolveBackofficeReturnTo,
  sanitizeBackofficeReturnTo,
} from '../navigation/returnTo'

describe('buildHrefWithReturnTo', () => {
  it('adds returnTo to a plain href', () => {
    expect(buildHrefWithReturnTo('/backend/config/customers', '/backend/customers/companies-v2/123?tab=people')).toBe(
      '/backend/config/customers?returnTo=%2Fbackend%2Fcustomers%2Fcompanies-v2%2F123%3Ftab%3Dpeople',
    )
  })

  it('preserves existing query params and hashes', () => {
    expect(buildHrefWithReturnTo('/backend/config/dictionaries?kind=status#list', '/backend/customers/people')).toBe(
      '/backend/config/dictionaries?kind=status&returnTo=%2Fbackend%2Fcustomers%2Fpeople#list',
    )
  })

  it('does not overwrite an existing returnTo parameter', () => {
    expect(
      buildHrefWithReturnTo(
        '/backend/config/dictionaries?returnTo=%2Fbackend%2Fcustomers',
        '/backend/customers/companies-v2/123',
      ),
    ).toBe('/backend/config/dictionaries?returnTo=%2Fbackend%2Fcustomers')
  })
})

describe('sanitizeBackofficeReturnTo', () => {
  it.each([
    '/backend',
    '/backend/customers/people',
    '/backend/customers/companies-v2/123?tab=people',
    '/backend/config/dictionaries#list',
    '/backend?returnTo=//elsewhere',
  ])('keeps backoffice path %s', (value) => {
    expect(sanitizeBackofficeReturnTo(value)).toBe(value)
  })

  it('trims surrounding whitespace', () => {
    expect(sanitizeBackofficeReturnTo('  /backend/customers/people  ')).toBe('/backend/customers/people')
  })

  it.each([
    null,
    undefined,
    '',
    '   ',
    'https://evil.example.com/signin',
    'https://evil.example.com/backend/customers/people',
    'HTTPS://evil.example.com',
    'https:evil.example.com',
    'javascript:alert(1)',
    'data:text/html,hi',
    '//evil.example.com/signin',
    '///evil.example.com',
    '/\\evil.example.com',
    '\\/evil.example.com',
    '/backend\\..\\evil.example.com',
    '/\t/evil.example.com',
    '/\n/evil.example.com',
    '/backend//evil.example.com',
    '/backendevil',
    '/frontend/login',
    'backend/customers/people',
    '?returnTo=/backend',
    '#/backend',
  ])('rejects %p', (value) => {
    expect(sanitizeBackofficeReturnTo(value)).toBeNull()
  })

  it('honors a narrower prefix', () => {
    expect(sanitizeBackofficeReturnTo('/backend/customers/deals/1', '/backend/customers/deals')).toBe('/backend/customers/deals/1')
    expect(sanitizeBackofficeReturnTo('/backend/customers/people', '/backend/customers/deals')).toBeNull()
  })
})

describe('resolveBackofficeReturnTo', () => {
  it('falls back when the value is unsafe', () => {
    expect(resolveBackofficeReturnTo('https://evil.example.com', '/backend/customers/people')).toBe('/backend/customers/people')
  })

  it('keeps a safe value', () => {
    expect(resolveBackofficeReturnTo('/backend/customers/people/1', '/backend')).toBe('/backend/customers/people/1')
  })
})
