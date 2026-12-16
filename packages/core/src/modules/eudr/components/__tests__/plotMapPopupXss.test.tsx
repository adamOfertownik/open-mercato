/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { GeometryInput } from '../GeometryInput'
import { PlotMapPreview } from '../PlotMapPreview'
import EditEudrStatementPage from '../../backend/eudr/statements/[id]/page'

process.env.NEXT_PUBLIC_OM_DEALS_MAP_TILE_URL = 'data:,'

const XSS_FLAG = '__eudrPlotPopupXss'
const MARKUP_NAME = `<img src="x" alt="" onerror="window.${XSS_FLAG}=1">`

jest.mock('leaflet/dist/leaflet.css', () => ({}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: () => null,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: (message: string) => new Error(message),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/primitives/empty-state', () => ({
  EmptyState: () => null,
}))

jest.mock('@open-mercato/ui/primitives/status-badge', () => ({
  StatusBadge: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('../StatementLifecycleBar', () => ({
  StatementLifecycleBar: () => null,
}))

jest.mock('../StatementReadinessChecklist', () => ({
  StatementReadinessChecklist: () => null,
}))

jest.mock('../StatementRiskSection', () => ({
  StatementRiskSection: () => null,
  riskConclusionBadgeVariant: () => 'neutral',
  riskTierBadgeVariant: () => 'neutral',
}))

jest.mock('../formConfig', () => ({
  OrderSelectField: () => null,
  ReferencedStatementsField: () => null,
  actorRoleOptions: () => [],
  activityTypeOptions: () => [],
  commodityOptions: () => [],
  statusBadgeVariant: () => 'neutral',
  translateEudrCrudError: (err: unknown) => err,
}))

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => unknown) => operation(),
}))

type PlotGeometry = {
  type: 'Feature'
  properties: { name: string }
  geometry:
    | { type: 'Polygon'; coordinates: number[][][] }
    | { type: 'Point'; coordinates: number[] }
}

function polygonFeature(name: string): PlotGeometry {
  return {
    type: 'Feature',
    properties: { name },
    geometry: {
      type: 'Polygon',
      coordinates: [[
        [0.000001, 0.000001],
        [0.001001, 0.000001],
        [0.001001, 0.001001],
        [0.000001, 0.001001],
        [0.000001, 0.000001],
      ]],
    },
  }
}

function pointFeature(name: string): PlotGeometry {
  return {
    type: 'Feature',
    properties: { name },
    geometry: { type: 'Point', coordinates: [19.012345, 52.123456] },
  }
}

function xssFlag(): number | undefined {
  return (window as unknown as Record<string, number | undefined>)[XSS_FLAG]
}

function clearXssFlag(): void {
  delete (window as unknown as Record<string, unknown>)[XSS_FLAG]
}

async function openShapesAndDeliverPopupHandlers(): Promise<void> {
  await waitFor(() => {
    expect(document.querySelector('.leaflet-interactive')).not.toBeNull()
  })

  const shapes = Array.from(document.querySelectorAll('.leaflet-interactive'))
  expect(shapes.length).toBeGreaterThan(0)

  for (const shape of shapes) {
    shape.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await waitFor(() => {
      expect(document.querySelector('.leaflet-popup-content')).not.toBeNull()
    })
    document.querySelectorAll('.leaflet-popup-content img').forEach((image) => {
      image.dispatchEvent(new Event('error'))
    })
  }
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  }
})

beforeEach(() => {
  clearXssFlag()
  apiCallMock.mockReset()
  document.body.innerHTML = ''
})

describe('plot map popup names', () => {
  it('does not run markup from a plot geometry name in the editor preview', async () => {
    renderWithProviders(
      <GeometryInput
        id="geometry"
        value={JSON.stringify(polygonFeature(MARKUP_NAME))}
        onChange={() => undefined}
      />,
    )

    await openShapesAndDeliverPopupHandlers()
    expect(xssFlag()).not.toBe(1)
  })

  it('does not run markup from a stored point feature name', async () => {
    renderWithProviders(<PlotMapPreview features={[pointFeature(MARKUP_NAME)]} />)

    await openShapesAndDeliverPopupHandlers()
    expect(xssFlag()).not.toBe(1)
  })

  it('does not run markup from plot geometry linked on a due-diligence statement', async () => {
    const plotId = '11111111-1111-4111-8111-111111111111'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/eudr/statements?')) {
        return {
          ok: true,
          result: {
            items: [{
              id: 'statement-1',
              title: 'Statement 1',
              commodity: 'coffee',
              referenceNumber: null,
              verificationNumber: null,
              status: 'draft',
              activityType: null,
              actorRole: null,
              referencedStatements: [],
              quantityKg: null,
              supplementaryUnit: null,
              supplementaryQuantity: null,
              orderId: null,
              submittedAt: null,
              referenceIssuedAt: null,
              orderSnapshot: null,
              notes: null,
              latestRisk: null,
              createdAt: '2026-08-01T09:00:00.000Z',
              updatedAt: '2026-08-01T10:00:00.000Z',
            }],
          },
        }
      }
      if (url.startsWith('/api/eudr/evidence-submissions?')) {
        return {
          ok: true,
          result: {
            items: [{
              id: 'submission-1',
              supplierEntityId: '22222222-2222-4222-8222-222222222222',
              supplierSnapshot: null,
              commodity: 'coffee',
              productMappingId: null,
              status: 'accepted',
              completenessScore: 1,
              plotIds: [plotId],
            }],
          },
        }
      }
      if (url.startsWith('/api/eudr/plots?')) {
        return {
          ok: true,
          result: {
            items: [
              { id: plotId, geometry: polygonFeature(MARKUP_NAME) },
              {
                id: '33333333-3333-4333-8333-333333333333',
                geometry: pointFeature(MARKUP_NAME),
              },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    renderWithProviders(<EditEudrStatementPage params={{ id: 'statement-1' }} />)

    await openShapesAndDeliverPopupHandlers()
    expect(xssFlag()).not.toBe(1)
  })
})
