/**
 * Security spec for POST /api/workflows/tasks/[id]/claim.
 *
 * A caller who can claim tasks in their own tenant must not change a pending
 * role-queued task that belongs to another tenant or another organization.
 * The foreign row must stay pending and still be claimable by a user in its
 * own scope. These assertions fail while the claim is flushed before the
 * tenant and organization lookup.
 */

import { NextRequest } from 'next/server'
import { POST as claimTask } from '../route'
import { POST as completeTask } from '../../complete/route'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const ATTACKER_TENANT = '11111111-1111-4111-8111-111111111111'
const ATTACKER_ORG = '22222222-2222-4222-8222-222222222222'
const ATTACKER_USER = '33333333-3333-4333-8333-333333333333'
const VICTIM_TENANT = '44444444-4444-4444-8444-444444444444'
const VICTIM_ORG = '55555555-5555-4555-8555-555555555555'
const VICTIM_USER = '66666666-6666-4666-8666-666666666666'
const SAME_TENANT_OTHER_ORG = '77777777-7777-4777-8777-777777777777'
const SAME_TENANT_OTHER_USER = '88888888-8888-4888-8888-888888888888'

type Caller = { sub: string; tenantId: string; orgId: string }

type Row = Record<string, unknown> & { id: string }

class CommittedTaskStore {
  private committed = new Map<string, Row>()
  private managed = new Map<string, Row>()
  private pending = new Set<Row>()

  reset(): void {
    this.committed.clear()
    this.managed.clear()
    this.pending.clear()
  }

  seed(entityName: string, row: Row): void {
    const snapshot = this.clone(entityName, row)
    this.committed.set(this.key(entityName, row.id), snapshot)
  }

  read(entityName: string, id: string): Row | undefined {
    const snapshot = this.committed.get(this.key(entityName, id))
    return snapshot ? this.clone(entityName, snapshot) : undefined
  }

  async findOne(entity: { name?: string }, where: unknown): Promise<Row | null> {
    const entityName = entity.name ?? 'Unknown'
    for (const snapshot of this.committed.values()) {
      if (snapshot.__entity !== entityName) continue
      if (!this.matches(snapshot, where)) continue
      const live = this.managed.get(this.key(entityName, snapshot.id))
      if (live) return live
      const copy = this.clone(entityName, snapshot)
      this.managed.set(this.key(entityName, copy.id), copy)
      return copy
    }
    return null
  }

  create(_entity: { name?: string }, data: Record<string, unknown>): Row {
    const entityName = _entity.name ?? 'Unknown'
    return this.clone(entityName, {
      id: typeof data.id === 'string' ? data.id : `event-${this.pending.size + 1}`,
      ...data,
    })
  }

  persist(entity: Row): this {
    this.pending.add(entity)
    return this
  }

  async flush(): Promise<void> {
    for (const live of this.managed.values()) {
      this.committed.set(this.key(String(live.__entity), live.id), this.clone(String(live.__entity), live))
    }
    for (const entity of this.pending) {
      const entityName = String(entity.__entity)
      this.committed.set(this.key(entityName, entity.id), this.clone(entityName, entity))
      this.managed.set(this.key(entityName, entity.id), entity)
    }
    this.pending.clear()
  }

  async transactional<T>(work: (em: this) => Promise<T>): Promise<T> {
    const committed = new Map(Array.from(this.committed.entries(), ([key, row]) => [key, this.clone(String(row.__entity), row)]))
    const managed = new Map(Array.from(this.managed.entries(), ([key, row]) => [key, row]))
    try {
      return await work(this)
    } catch (error) {
      this.committed = committed
      this.managed = managed
      this.pending.clear()
      throw error
    }
  }

  private key(entityName: string, id: string): string {
    return `${entityName}:${id}`
  }

  private clone(entityName: string, row: Row): Row {
    const copy: Row = { ...row, id: row.id, __entity: entityName }
    if (Array.isArray(row.assignedToRoles)) copy.assignedToRoles = [...row.assignedToRoles]
    return copy
  }

  private matches(row: Row, where: unknown): boolean {
    if (typeof where === 'string' || typeof where === 'number') return row.id === String(where)
    if (!where || typeof where !== 'object') return false
    for (const [field, expected] of Object.entries(where as Record<string, unknown>)) {
      if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
        const operator = expected as { $in?: unknown[]; $eq?: unknown }
        if (Array.isArray(operator.$in)) {
          if (!operator.$in.includes(row[field])) return false
          continue
        }
        if ('$eq' in operator) {
          if (row[field] !== operator.$eq) return false
          continue
        }
        throw new Error(`[internal] unsupported task lookup operator on ${field}`)
      }
      if (row[field] !== expected) return false
    }
    return true
  }
}

function claimableTask(input: {
  id: string
  tenantId: string
  organizationId: string
  workflowInstanceId: string
}): Row {
  return {
    id: input.id,
    workflowInstanceId: input.workflowInstanceId,
    stepInstanceId: `step-${input.id}`,
    taskName: 'Approve',
    status: 'PENDING',
    assignedTo: null,
    assignedToRoles: ['approver'],
    claimedBy: null,
    claimedAt: null,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  }
}

describe('workflow task claim tenant isolation', () => {
  const store = new CommittedTaskStore()
  const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
    createRequestContainer: jest.Mock
  }
  const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
    getAuthFromRequest: jest.Mock
  }
  const { resolveOrganizationScopeForRequest } = jest.requireMock('@open-mercato/core/modules/directory/utils/organizationScope') as {
    resolveOrganizationScopeForRequest: jest.Mock
  }

  beforeEach(() => {
    store.reset()
    store.seed('WorkflowInstance', {
      id: 'instance-attacker',
      tenantId: ATTACKER_TENANT,
      organizationId: ATTACKER_ORG,
    })
    store.seed('WorkflowInstance', {
      id: 'instance-victim',
      tenantId: VICTIM_TENANT,
      organizationId: VICTIM_ORG,
    })
    store.seed('WorkflowInstance', {
      id: 'instance-same-tenant',
      tenantId: ATTACKER_TENANT,
      organizationId: SAME_TENANT_OTHER_ORG,
    })
    store.seed('UserTask', claimableTask({
      id: 'attacker-task',
      tenantId: ATTACKER_TENANT,
      organizationId: ATTACKER_ORG,
      workflowInstanceId: 'instance-attacker',
    }))
    store.seed('UserTask', claimableTask({
      id: 'victim-task',
      tenantId: VICTIM_TENANT,
      organizationId: VICTIM_ORG,
      workflowInstanceId: 'instance-victim',
    }))
    store.seed('UserTask', claimableTask({
      id: 'other-org-task',
      tenantId: ATTACKER_TENANT,
      organizationId: SAME_TENANT_OTHER_ORG,
      workflowInstanceId: 'instance-same-tenant',
    }))

    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return store
        throw new Error(`[internal] unexpected container dependency ${name}`)
      },
    })
  })

  function authenticate(caller: Caller): void {
    getAuthFromRequest.mockResolvedValue(caller)
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: caller.orgId })
  }

  async function postClaim(taskId: string, caller: Caller): Promise<Response> {
    authenticate(caller)
    const request = new NextRequest(`http://localhost/api/workflows/tasks/${taskId}/claim`, { method: 'POST' })
    return claimTask(request, { params: { id: taskId } })
  }

  function expectStillClaimable(entityName: 'UserTask', id: string): void {
    const task = store.read(entityName, id)
    expect(task).toBeDefined()
    expect(task?.status).toBe('PENDING')
    expect(task?.claimedBy ?? null).toBeNull()
    expect(task?.claimedAt ?? null).toBeNull()
  }

  it('lets a caller claim a pending role task in their own tenant and organization', async () => {
    const response = await postClaim('attacker-task', {
      sub: ATTACKER_USER,
      tenantId: ATTACKER_TENANT,
      orgId: ATTACKER_ORG,
    })

    expect(response.status).toBe(200)
    const task = store.read('UserTask', 'attacker-task')
    expect(task?.status).toBe('IN_PROGRESS')
    expect(task?.claimedBy).toBe(ATTACKER_USER)
    expectStillClaimable('UserTask', 'victim-task')
    expectStillClaimable('UserTask', 'other-org-task')
  })

  it('does not claim another tenant task and leaves that task claimable by its tenant', async () => {
    const response = await postClaim('victim-task', {
      sub: ATTACKER_USER,
      tenantId: ATTACKER_TENANT,
      orgId: ATTACKER_ORG,
    })
    const body = await response.json() as { data?: { status?: string; claimedBy?: string | null } }

    expect(body.data?.status).not.toBe('IN_PROGRESS')
    expect(body.data?.claimedBy).not.toBe(ATTACKER_USER)
    expectStillClaimable('UserTask', 'victim-task')
    expectStillClaimable('UserTask', 'attacker-task')

    const victimResponse = await postClaim('victim-task', {
      sub: VICTIM_USER,
      tenantId: VICTIM_TENANT,
      orgId: VICTIM_ORG,
    })
    expect(victimResponse.status).toBe(200)
    const task = store.read('UserTask', 'victim-task')
    expect(task?.status).toBe('IN_PROGRESS')
    expect(task?.claimedBy).toBe(VICTIM_USER)
  })

  it('does not claim a task in another organization of the same tenant', async () => {
    const response = await postClaim('other-org-task', {
      sub: ATTACKER_USER,
      tenantId: ATTACKER_TENANT,
      orgId: ATTACKER_ORG,
    })
    const body = await response.json() as { data?: { status?: string; claimedBy?: string | null } }

    expect(body.data?.status).not.toBe('IN_PROGRESS')
    expect(body.data?.claimedBy).not.toBe(ATTACKER_USER)
    expectStillClaimable('UserTask', 'other-org-task')
    expectStillClaimable('UserTask', 'attacker-task')

    const ownerResponse = await postClaim('other-org-task', {
      sub: SAME_TENANT_OTHER_USER,
      tenantId: ATTACKER_TENANT,
      orgId: SAME_TENANT_OTHER_ORG,
    })
    expect(ownerResponse.status).toBe(200)
    const task = store.read('UserTask', 'other-org-task')
    expect(task?.status).toBe('IN_PROGRESS')
    expect(task?.claimedBy).toBe(SAME_TENANT_OTHER_USER)
  })

  it('does not complete another tenant task before the scoped lookup misses', async () => {
    authenticate({
      sub: ATTACKER_USER,
      tenantId: ATTACKER_TENANT,
      orgId: ATTACKER_ORG,
    })
    const request = new NextRequest('http://localhost/api/workflows/tasks/victim-task/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ formData: { approved: true } }),
    })
    const response = await completeTask(request, { params: { id: 'victim-task' } })
    const body = await response.json() as { data?: { status?: string; completedBy?: string | null } }

    expect(response.status).not.toBe(200)
    expect(body.data?.status).not.toBe('COMPLETED')
    expect(body.data?.completedBy).not.toBe(ATTACKER_USER)
    expectStillClaimable('UserTask', 'victim-task')
  })
})
