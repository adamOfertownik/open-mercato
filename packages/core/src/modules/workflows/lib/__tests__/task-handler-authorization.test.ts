jest.mock('../workflow-executor', () => ({ executeWorkflow: jest.fn() }))
jest.mock('../find-definition', () => ({ findDefinitionForInstance: jest.fn() }))
jest.mock('../step-handler', () => ({ exitStep: jest.fn() }))
jest.mock('../transition-handler', () => ({
  findValidTransitions: jest.fn(),
  executeTransition: jest.fn(),
}))

import { UserTask } from '../../data/entities'
import { claimUserTask, completeUserTask, UserTaskError } from '../task-handler'

const tenantId = 'tenant-1'
const organizationId = 'org-1'

type TaskShape = {
  id: string
  status: string
  tenantId: string
  organizationId: string
  assignedTo: string | null
  assignedToRoles: string[] | null
  claimedBy: string | null
  completedBy?: string | null
  formData?: Record<string, unknown> | null
  workflowInstanceId: string
  stepInstanceId: string
  taskName: string
  formSchema: null
}

function buildTask(overrides: Partial<TaskShape> = {}): TaskShape {
  return {
    id: 'task-1',
    status: 'PENDING',
    tenantId,
    organizationId,
    assignedTo: null,
    assignedToRoles: ['approver'],
    claimedBy: null,
    completedBy: null,
    formData: null,
    workflowInstanceId: 'instance-1',
    stepInstanceId: 'step-1',
    taskName: 'Review',
    formSchema: null,
    ...overrides,
  }
}

function matchesWhere(task: TaskShape, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = (task as Record<string, unknown>)[key]
    if (expected && typeof expected === 'object' && '$in' in (expected as Record<string, unknown>)) {
      return ((expected as { $in: unknown[] }).$in).includes(actual)
    }
    return actual === expected
  })
}

function buildEm(task: TaskShape) {
  return {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === UserTask) return matchesWhere(task, where) ? task : null
      return null
    }),
    flush: jest.fn(async () => undefined),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    persist: jest.fn(() => ({ flush: jest.fn(async () => undefined) })),
  }
}

const container = { resolve: jest.fn() }

async function expectForbidden(promise: Promise<unknown>) {
  await expect(promise).rejects.toBeInstanceOf(UserTaskError)
  await promise.catch((error: UserTaskError) => expect(error.code).toBe('TASK_FORBIDDEN'))
}

describe('claimUserTask authorization', () => {
  it('refuses a caller whose roles do not include the queued role', async () => {
    const task = buildTask()
    const em = buildEm(task)
    await expectForbidden(
      claimUserTask(em as any, task.id, 'outsider', { roles: ['clerk'], tenantId, organizationId }),
    )
    expect(task.status).toBe('PENDING')
    expect(task.claimedBy).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses when no caller roles are supplied', async () => {
    const task = buildTask()
    const em = buildEm(task)
    await expectForbidden(claimUserTask(em as any, task.id, 'outsider'))
    expect(task.status).toBe('PENDING')
  })

  it('lets a member of the queued role claim the task', async () => {
    const task = buildTask({ assignedToRoles: ['clerk', 'approver'] })
    const em = buildEm(task)
    await claimUserTask(em as any, task.id, 'approver-user', { roles: ['approver'], tenantId, organizationId })
    expect(task.status).toBe('IN_PROGRESS')
    expect(task.claimedBy).toBe('approver-user')
  })

  it('does not find a task from another tenant even when the role name matches', async () => {
    const task = buildTask({ tenantId: 'tenant-2', organizationId: 'org-2' })
    const em = buildEm(task)
    await expect(
      claimUserTask(em as any, task.id, 'approver-user', { roles: ['approver'], tenantId, organizationId }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' })
    expect(task.status).toBe('PENDING')
  })

  it('keeps rejecting tasks assigned to a specific user', async () => {
    const task = buildTask({ assignedTo: 'someone', assignedToRoles: ['approver'] })
    const em = buildEm(task)
    await expect(
      claimUserTask(em as any, task.id, 'approver-user', { roles: ['approver'], tenantId, organizationId }),
    ).rejects.toMatchObject({ code: 'TASK_ALREADY_ASSIGNED' })
  })

  it('allows a super admin to claim any role queue', async () => {
    const task = buildTask()
    const em = buildEm(task)
    await claimUserTask(em as any, task.id, 'root', { roles: [], isSuperAdmin: true, tenantId, organizationId })
    expect(task.claimedBy).toBe('root')
  })
})

describe('completeUserTask authorization', () => {
  const formData = { approved: true }

  it('refuses a caller outside the queued role and leaves the task untouched', async () => {
    const task = buildTask()
    const em = buildEm(task)
    await expectForbidden(
      completeUserTask(em as any, container as any, {
        taskId: task.id,
        formData,
        userId: 'outsider',
        access: { roles: ['clerk'], tenantId, organizationId },
      }),
    )
    expect(task.status).toBe('PENDING')
    expect(task.completedBy).toBeNull()
    expect(task.formData).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses a role member when another user already claimed the task', async () => {
    const task = buildTask({ status: 'IN_PROGRESS', claimedBy: 'first-approver' })
    const em = buildEm(task)
    await expectForbidden(
      completeUserTask(em as any, container as any, {
        taskId: task.id,
        formData,
        userId: 'second-approver',
        access: { roles: ['approver'], tenantId, organizationId },
      }),
    )
    expect(task.status).toBe('IN_PROGRESS')
  })

  it('refuses a caller who is not the directly assigned user', async () => {
    const task = buildTask({ assignedTo: 'assignee', assignedToRoles: null })
    const em = buildEm(task)
    await expectForbidden(
      completeUserTask(em as any, container as any, {
        taskId: task.id,
        formData,
        userId: 'outsider',
        access: { roles: ['clerk'], tenantId, organizationId },
      }),
    )
  })

  it('does not find a task from another tenant', async () => {
    const task = buildTask({ tenantId: 'tenant-2' })
    const em = buildEm(task)
    await expect(
      completeUserTask(em as any, container as any, {
        taskId: task.id,
        formData,
        userId: 'approver-user',
        access: { roles: ['approver'], tenantId, organizationId },
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' })
    expect(task.status).toBe('PENDING')
  })

  it.each([
    ['the claimant', buildTask({ status: 'IN_PROGRESS', claimedBy: 'approver-user' }), ['approver']],
    ['a member of the queued role', buildTask(), ['approver']],
    ['the directly assigned user', buildTask({ assignedTo: 'approver-user', assignedToRoles: null }), []],
    ['a member of a role named in assignedTo', buildTask({ assignedTo: 'approver', assignedToRoles: null }), ['approver']],
  ])('lets %s complete the task', async (_label, task, roles) => {
    const em = buildEm(task)
    await expect(
      completeUserTask(em as any, container as any, {
        taskId: task.id,
        formData,
        userId: 'approver-user',
        access: { roles, tenantId, organizationId },
      }),
    ).rejects.toMatchObject({ code: 'INSTANCE_NOT_FOUND' })
    expect(task.status).toBe('COMPLETED')
    expect(task.completedBy).toBe('approver-user')
  })
})
