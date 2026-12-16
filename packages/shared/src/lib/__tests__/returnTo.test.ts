import { buildHrefWithReturnTo, resolveBackendReturnTo } from '../navigation/returnTo'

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

describe('resolveBackendReturnTo', () => {
  const fallback = '/backend/customers/companies'

  it.each([
    '/backend/customers/companies?tab=all',
    '/backend/customers/companies-v2/123#notes',
    '/backend',
    '/backend?tab=all',
  ])('keeps the backoffice path %j', (value) => {
    expect(resolveBackendReturnTo(value, fallback)).toBe(value)
  })

  it.each([
    null,
    undefined,
    '',
    'https://evil.example/signin',
    'http://evil.example/backend/customers',
    '//evil.example/signin',
    '///evil.example/signin',
    '/\\evil.example/signin',
    '\\\\evil.example/signin',
    ' https://evil.example/signin',
    '\thttps://evil.example/signin',
    ' /backend/customers',
    '/backend\\evil.example',
    '/backend/\t/evil.example',
    '/backend//evil.example',
    '/backend/../evil',
    '/backendevil',
    '/frontend/page',
    'javascript:alert(1)',
    'backend/customers',
    `/backend/${'a'.repeat(2048)}`,
  ])('falls back for %j', (value) => {
    expect(resolveBackendReturnTo(value, fallback)).toBe(fallback)
  })
})
