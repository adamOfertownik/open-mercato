/**
 * @jest-environment jsdom
 *
 * Staff create flows read `returnTo` from the query string and hand it to the
 * back link, the cancel link, and the post-save router navigation. Next.js
 * treats a destination whose origin differs from the page as a hard navigation
 * (`location.assign` / the browser following the anchor). These tests pin that
 * property: an attacker-controlled return path must not leave the backoffice.
 */
import * as React from 'react'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const mockCreateCrud = jest.fn()
const mockPush = jest.fn()

const mockNavigation = {
  search: new URLSearchParams(),
}

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: (href: string) => mockPush(href),
    replace: (href: string) => mockPush(href),
  }),
  usePathname: () => '/backend/customers/people/create',
  useSearchParams: () => mockNavigation.search,
}))

jest.mock('next/link', () => {
  const ReactForMock = require('react') as typeof import('react')
  return {
    __esModule: true,
    default: ReactForMock.forwardRef(function Link(
      { href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href?: string },
      ref: React.ForwardedRef<HTMLAnchorElement>,
    ) {
      return ReactForMock.createElement('a', { href, ref, ...props }, children)
    }),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string | Record<string, unknown>) =>
    typeof fallback === 'string' ? fallback : key,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
    t: (key: string) => key,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall') as Record<string, unknown>
  const ok = async () => ({ ok: true, status: 200, result: { items: [] } })
  return {
    ...actual,
    apiCall: jest.fn(ok),
    apiCallOrThrow: jest.fn(ok),
    readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
  }
})

jest.mock('@open-mercato/ui/backend/utils/crud', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/crud') as Record<string, unknown>
  return {
    ...actual,
    createCrud: (...args: unknown[]) => mockCreateCrud(...args),
  }
})

jest.mock('../../../components/CustomersConfigurationSections', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('../../../../dictionaries/components/DictionariesManager', () => ({
  __esModule: true,
  DictionariesManager: () => null,
}))

jest.mock('../../../../sales/components/StatusSettings', () => ({
  __esModule: true,
  StatusSettings: () => null,
}))
jest.mock('../../../../sales/components/TaxRatesSettings', () => ({
  __esModule: true,
  TaxRatesSettings: () => null,
}))
jest.mock('../../../../sales/components/DocumentNumberSettings', () => ({
  __esModule: true,
  DocumentNumberSettings: () => null,
}))
jest.mock('../../../../sales/components/OrderEditingSettings', () => ({
  __esModule: true,
  OrderEditingSettings: () => null,
}))
jest.mock('../../../../sales/components/ShippingMethodsSettings', () => ({
  __esModule: true,
  ShippingMethodsSettings: () => null,
}))
jest.mock('../../../../sales/components/PaymentMethodsSettings', () => ({
  __esModule: true,
  PaymentMethodsSettings: () => null,
}))
jest.mock('../../../../sales/components/AdjustmentKindSettings', () => ({
  __esModule: true,
  AdjustmentKindSettings: () => null,
}))

jest.mock('../../../../query_index/components/QueryIndexesTable', () => ({
  __esModule: true,
  default: () => null,
}))

import CreatePersonPage from '../people/create/page'
import CreateCompanyPage from '../companies/create/page'
import CustomersConfigurationPage from '../../config/customers/page'
import DictionariesConfigurationPage from '../../../../dictionaries/backend/config/dictionaries/page'
import SalesConfigurationPage from '../../../../sales/backend/config/sales/page'
import QueryIndexesPage from '../../../../query_index/backend/query-indexes/page'

/**
 * Same resolution Next's app router uses before a hard navigation:
 * `new URL(href, location.href)`, then compare origins.
 * `next@16.3.0` `dispatchNavigateAction` / `isExternalURL` / `isLocalURL`.
 */
function leavesBackoffice(href: string): boolean {
  const base = window.location.href
  let resolved: URL
  try {
    resolved = new URL(href, base)
  } catch {
    return false
  }
  return resolved.origin !== new URL(base).origin
}

function offOriginDestinations(hrefs: string[]): string[] {
  return hrefs.filter((href) => leavesBackoffice(href))
}

function renderedLinkHrefs(): string[] {
  return Array.from(document.querySelectorAll('a[href]')).map((anchor) => anchor.getAttribute('href') ?? '')
}

function renderCreatePage(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

function setField(id: string, value: string) {
  const root = document.querySelector(`[data-crud-field-id="${id}"]`)
  if (!root) throw new Error(`missing field ${id}`)
  const input = root.querySelector('input, textarea')
  if (!(input instanceof HTMLInputElement) && !(input instanceof HTMLTextAreaElement)) {
    throw new Error(`missing input for ${id}`)
  }
  fireEvent.change(input, { target: { value } })
}

const OFF_ORIGIN_RETURN_PATHS = [
  'https://evil.example.com/signin',
  'https://evil.example.com/backend/customers/people',
  '//evil.example.com/signin',
  '/\\evil.example.com',
  'https:evil.example.com',
]

describe('unchecked returnTo on customer create pages', () => {
  beforeEach(() => {
    mockCreateCrud.mockReset()
    mockCreateCrud.mockResolvedValue({ result: { id: '11111111-1111-4111-8111-111111111111' } })
    mockPush.mockReset()
    mockNavigation.search = new URLSearchParams()
  })

  it.each(OFF_ORIGIN_RETURN_PATHS)(
    'person creation does not navigate to %s from the back link, cancel link, or post-save router',
    async (returnTo) => {
      mockNavigation.search = new URLSearchParams({ returnTo })
      renderCreatePage(<CreatePersonPage />)

      const linkHrefs = renderedLinkHrefs()
      expect(linkHrefs.length).toBeGreaterThan(0)

      setField('firstName', 'Ada')
      setField('lastName', 'Lovelace')
      const form = document.querySelector('form')
      if (!form) throw new Error('person form did not render')
      fireEvent.submit(form)

      await waitFor(() => {
        expect(mockCreateCrud).toHaveBeenCalled()
      })
      await waitFor(() => {
        expect(mockPush).toHaveBeenCalled()
      })
      expect({
        links: offOriginDestinations(linkHrefs),
        afterSave: offOriginDestinations(mockPush.mock.calls.map((call) => String(call[0]))),
      }).toEqual({ links: [], afterSave: [] })
    },
  )

  it.each(OFF_ORIGIN_RETURN_PATHS)(
    'company creation does not navigate to %s from the back link, cancel link, or post-save router',
    async (returnTo) => {
      mockNavigation.search = new URLSearchParams({ returnTo })
      renderCreatePage(<CreateCompanyPage />)

      const linkHrefs = renderedLinkHrefs()
      expect(linkHrefs.length).toBeGreaterThan(0)

      setField('displayName', 'Example Co')
      const form = document.querySelector('form')
      if (!form) throw new Error('company form did not render')
      fireEvent.submit(form)

      await waitFor(() => {
        expect(mockCreateCrud).toHaveBeenCalled()
      })
      await waitFor(() => {
        expect(mockPush).toHaveBeenCalled()
      })
      expect({
        links: offOriginDestinations(linkHrefs),
        afterSave: offOriginDestinations(mockPush.mock.calls.map((call) => String(call[0]))),
      }).toEqual({ links: [], afterSave: [] })
    },
  )
})

describe('unchecked returnTo on configuration back links', () => {
  const pages = [
    ['customers configuration', CustomersConfigurationPage],
    ['dictionaries configuration', DictionariesConfigurationPage],
    ['sales configuration', SalesConfigurationPage],
    ['query indexes', QueryIndexesPage],
  ] as const

  it.each(pages.flatMap(([name, Page]) => OFF_ORIGIN_RETURN_PATHS.map((returnTo) => [name, returnTo, Page] as const)))(
    '%s back link does not leave the backoffice for %s',
    async (_name, returnTo, Page) => {
      const ui = await Page({ searchParams: { returnTo } })
      render(ui)
      const hrefs = renderedLinkHrefs()
      expect(hrefs.length).toBeGreaterThan(0)
      expect(offOriginDestinations(hrefs)).toEqual([])
    },
  )
})
