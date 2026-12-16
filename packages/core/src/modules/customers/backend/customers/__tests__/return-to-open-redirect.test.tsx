/**
 * @jest-environment jsdom
 *
 * Staff create pages read `returnTo` from the query string and use it as the
 * back link, the cancel link, and the destination after a successful save.
 * These tests follow the Next.js 16.3.0 client navigation that the product
 * ships (`next` 16.3.0): `addBasePath`, `isLocalURL`, `isJavaScriptURLString`,
 * `isExternalURL`, then `location.assign` for an off-origin result.
 */
import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { addBasePath } from 'next/dist/client/add-base-path'
import { isExternalURL } from 'next/dist/client/components/app-router-utils'
import { isJavaScriptURLString } from 'next/dist/client/lib/javascript-url'
import { isLocalURL } from 'next/dist/shared/lib/router/utils/is-local-url'
import CreateCompanyPage from '../companies/create/page'
import CreatePersonPage from '../people/create/page'

const OFF_ORIGIN_RETURN_TARGETS = [
  'https://evil.example/signin',
  'http://evil.example/signin',
  'https://evil.example/backend/customers/companies',
  '//evil.example/signin',
  '///evil.example/signin',
  '/\\evil.example/signin',
  '\\\\evil.example/signin',
  ' https://evil.example/signin',
  '\thttps://evil.example/signin',
  'javascript:alert(1)',
]

let returnTo: string | null = null
const hardNavigations: string[] = []
let pendingSubmit: Promise<unknown> | null = null

function recordHardNavigation(href: string) {
  // next@16.3.0 AppRouter calls `location.assign(canonicalUrl)` for this URL
  // (`app-router.tsx`). jsdom's Location.assign is not writable, so the test
  // records the URL that call would load.
  hardNavigations.push(href)
}

/**
 * `publicAppRouterInstance.push` / `replace` in next@16.3.0
 * (`app-router-instance.ts`) rejects javascript: URLs, then
 * `dispatchNavigateAction` builds `new URL(addBasePath(href), location.href)`
 * and sets `isExternalUrl`. `navigateReducer` calls `completeHardNavigation`,
 * and `AppRouter` assigns `url.href` when the origin differs
 * (`app-router.tsx`).
 */
function followNextRouterMethod(href: string, _navigateType: 'push' | 'replace') {
  if (isJavaScriptURLString(href)) {
    throw new Error('Next.js has blocked a javascript: URL as a security precaution.')
  }
  const url = new URL(addBasePath(href), window.location.href)
  if (!isExternalURL(url)) return
  const canonicalUrl = url.href
  recordHardNavigation(canonicalUrl)
}

/**
 * `linkClicked` in next@16.3.0 (`client/app-dir/link.tsx`) leaves non-local
 * hrefs to the browser and otherwise dispatches the same navigation as
 * `router.push`.
 */
function followNextLinkClick(href: string) {
  if (!isLocalURL(href)) {
    recordHardNavigation(new URL(href, window.location.href).href)
    return
  }
  followNextRouterMethod(href, 'push')
}

function leavesApp(href: string): boolean {
  if (isJavaScriptURLString(href)) return true
  try {
    return new URL(href, window.location.href).origin !== window.location.origin
  } catch {
    return true
  }
}

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: (href: string) => followNextRouterMethod(href, 'push'),
    replace: (href: string) => followNextRouterMethod(href, 'replace'),
  }),
  usePathname: () => '/backend/customers/companies/create',
  useSearchParams: () => ({
    get: (key: string) => (key === 'returnTo' ? returnTo : key === 'companyId' ? null : null),
    toString: () => (returnTo == null ? '' : `returnTo=${encodeURIComponent(returnTo)}`),
  }),
}))

jest.mock('next/link', () => {
  const ReactForMock = require('react') as typeof React
  return {
    __esModule: true,
    default: ({
      href,
      children,
      ...props
    }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href?: string }) =>
      ReactForMock.createElement(
        'a',
        {
          ...props,
          href,
          onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
            props.onClick?.(event)
            if (event.defaultPrevented) return
            event.preventDefault()
            followNextLinkClick(typeof href === 'string' ? href : '')
          },
        },
        children,
      ),
  }
})

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string | Record<string, unknown>) =>
    typeof fallback === 'string' ? fallback : key,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1' }),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(async () => ({ result: { id: 'created-1' } })),
}))

jest.mock('../../../components/formConfig', () => ({
  buildCompanyPayload: (values: { displayName?: string }) => ({ displayName: values.displayName }),
  createCompanyFormFields: () => [],
  createCompanyFormGroups: () => [],
  createCompanyFormSchema: () => ({}),
  buildPersonPayload: (values: { displayName?: string }) => ({ displayName: values.displayName }),
  createPersonFormFields: () => [],
  createPersonFormGroups: () => [],
  createPersonFormSchema: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => {
  const ReactForMock = require('react') as typeof React
  const { FormHeader } = require('@open-mercato/ui/backend/forms/FormHeader') as typeof import('@open-mercato/ui/backend/forms/FormHeader')
  const { FormFooter } = require('@open-mercato/ui/backend/forms/FormFooter') as typeof import('@open-mercato/ui/backend/forms/FormFooter')
  return {
    CrudForm: (props: {
      backHref?: string
      cancelHref?: string
      title?: string
      submitLabel?: string
      onSubmit?: (values: { displayName: string; addresses: [] }) => Promise<void> | void
    }) => {
      const formId = 'return-to-create-form'
      const submit = (event: React.FormEvent) => {
        event.preventDefault()
        pendingSubmit = Promise.resolve(
          props.onSubmit?.({ displayName: 'Acme Industries', addresses: [] }),
        ).catch((error: unknown) => {
          // router.push throws for javascript: URLs before any navigation.
          // Link clicks above still record the browser load.
          if (error instanceof Error && /javascript: URL/.test(error.message)) return
          throw error
        })
      }
      return ReactForMock.createElement(
        ReactForMock.Fragment,
        null,
        ReactForMock.createElement(FormHeader, {
          mode: 'edit' as const,
          backHref: props.backHref,
          title: props.title,
          actions: {
            cancelHref: props.cancelHref,
            submit: { formId, label: props.submitLabel },
          },
        }),
        ReactForMock.createElement(
          'form',
          { id: formId, onSubmit: submit },
          ReactForMock.createElement('button', { type: 'submit' }, props.submitLabel ?? 'Save'),
        ),
        ReactForMock.createElement(FormFooter, {
          actions: {
            cancelHref: props.cancelHref,
            submit: { label: props.submitLabel },
          },
        }),
      )
    },
  }
})

async function exerciseCreatePage(Page: React.ComponentType) {
  hardNavigations.length = 0
  pendingSubmit = null
  window.history.replaceState({}, '', '/backend/customers/companies/create')
  render(React.createElement(Page))

  for (const link of screen.getAllByRole('link')) {
    fireEvent.click(link)
  }

  const submit = screen.getAllByRole('button', { name: /submit|save/i })[0] ?? screen.getAllByRole('button')[0]
  await act(async () => {
    fireEvent.click(submit)
  })
  if (pendingSubmit) {
    await pendingSubmit.catch(() => undefined)
  }
}

describe('unchecked returnTo open redirect', () => {
  beforeEach(() => {
    returnTo = null
    hardNavigations.length = 0
    pendingSubmit = null
  })

  describe.each([
    ['company creation', CreateCompanyPage],
    ['person creation', CreatePersonPage],
  ] as const)('%s', (_label, Page) => {
    it.each(OFF_ORIGIN_RETURN_TARGETS)(
      'does not send the browser off the backoffice origin for returnTo %j',
      async (target) => {
        returnTo = target
        await exerciseCreatePage(Page)

        const departed = hardNavigations.filter(leavesApp)
        expect(departed).toEqual([])
      },
    )

    it('keeps a same-origin backoffice return path on the app origin', async () => {
      returnTo = '/backend/customers/companies?tab=all'
      await exerciseCreatePage(Page)
      expect(hardNavigations.filter(leavesApp)).toEqual([])
    })
  })
})
