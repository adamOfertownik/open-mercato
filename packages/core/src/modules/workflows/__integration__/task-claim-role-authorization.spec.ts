import { expect, test } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  buildAssignedUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  findInstanceUserTask,
  startWorkflowInstanceFixture,
  type UserTaskSnapshot,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * A caller who holds workflows.tasks.claim / workflows.tasks.complete may act on a
 * task only when the task is assigned to that caller or to one of the caller's roles.
 * Claiming or completing some other task must leave that task pending and still
 * claimable by a member of the role it was queued to.
 *
 * These tests fail while that check is missing.
 */
const PLACEHOLDER_PASSWORD = 'Placeholder1!'

const TASK_FEATURES = [
  'workflows.view',
  'workflows.tasks.view',
  'workflows.tasks.claim',
  'workflows.tasks.complete',
]

type TaskRecord = UserTaskSnapshot & { formData?: unknown }

function definitionQueuedToRole(timestamp: number, roleName: string, suffix: string) {
  const id = `qa-wf-roleclaim-${suffix}-${timestamp}`
  return {
    workflowId: id,
    workflowName: `QA role-queue task ${suffix} ${timestamp}`,
    description: `Role-queue authorization fixture ${id}`,
    version: 1,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'review',
          stepName: 'Review',
          stepType: 'USER_TASK',
          userTaskConfig: {
            assignedTo: [roleName],
            formSchema: {
              properties: {
                approved: { type: 'boolean' },
                comments: { type: 'string' },
              },
              required: ['approved'],
            },
          },
        },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        { transitionId: 'start-to-review', fromStepId: 'start', toStepId: 'review', trigger: 'auto' },
        { transitionId: 'review-to-end', fromStepId: 'review', toStepId: 'end', trigger: 'auto' },
      ],
    },
    enabled: true,
  }
}

test.describe('workflow task claim is limited to the assigned role', () => {
  test.describe.configure({ mode: 'serial' })

  test('a claim feature does not let the caller take a task queued to another role', async ({ request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const tenantId = getTokenScope(adminToken).tenantId
    const organizationId = getTokenScope(adminToken).organizationId
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const approverRoleName = `qa-wf-appr-${stamp}`
    const outsiderRoleName = `qa-wf-outs-${stamp}`

    let approverRoleId: string | null = null
    let outsiderRoleId: string | null = null
    let approverUserId: string | null = null
    let outsiderUserId: string | null = null
    let approverDefinitionId: string | null = null
    let outsiderDefinitionId: string | null = null
    let approverInstanceId: string | null = null
    let outsiderInstanceId: string | null = null

    try {
      approverRoleId = await createRoleFixture(request, adminToken, { name: approverRoleName, tenantId })
      outsiderRoleId = await createRoleFixture(request, adminToken, { name: outsiderRoleName, tenantId })
      await setRoleAclFeatures(request, adminToken, { roleId: approverRoleId, features: TASK_FEATURES, organizations: null })
      await setRoleAclFeatures(request, adminToken, { roleId: outsiderRoleId, features: TASK_FEATURES, organizations: null })

      const approverEmail = `qa-wf-appr-${stamp}@example.com`
      const outsiderEmail = `qa-wf-outs-${stamp}@example.com`
      approverUserId = await createUserFixture(request, adminToken, {
        email: approverEmail,
        password: PLACEHOLDER_PASSWORD,
        organizationId,
        roles: [approverRoleId],
        name: 'QA approver',
      })
      outsiderUserId = await createUserFixture(request, adminToken, {
        email: outsiderEmail,
        password: PLACEHOLDER_PASSWORD,
        organizationId,
        roles: [outsiderRoleId],
        name: 'QA outsider',
      })
      const approverToken = await getAuthToken(request, approverEmail, PLACEHOLDER_PASSWORD)
      const outsiderToken = await getAuthToken(request, outsiderEmail, PLACEHOLDER_PASSWORD)
      expect(getTokenScope(approverToken).userId).toBe(approverUserId)
      expect(getTokenScope(outsiderToken).userId).toBe(outsiderUserId)

      const approverDefinition = definitionQueuedToRole(Date.now(), approverRoleName, 'approver')
      const outsiderDefinition = definitionQueuedToRole(Date.now(), outsiderRoleName, 'outsider')
      approverDefinitionId = await createWorkflowDefinitionFixture(request, adminToken, approverDefinition)
      outsiderDefinitionId = await createWorkflowDefinitionFixture(request, adminToken, outsiderDefinition)
      approverInstanceId = await startWorkflowInstanceFixture(request, adminToken, { workflowId: approverDefinition.workflowId })
      outsiderInstanceId = await startWorkflowInstanceFixture(request, adminToken, { workflowId: outsiderDefinition.workflowId })

      const approverTask = await findInstanceUserTask(request, adminToken, approverInstanceId, { statuses: ['PENDING'] })
      const outsiderTask = await findInstanceUserTask(request, adminToken, outsiderInstanceId, { statuses: ['PENDING'] })
      expect(approverTask?.id).toBeTruthy()
      expect(outsiderTask?.id).toBeTruthy()
      const approverTaskId = approverTask!.id!
      const outsiderTaskId = outsiderTask!.id!
      expect(approverTaskId).not.toBe(outsiderTaskId)
      expect(approverTask?.assignedToRoles ?? []).toContain(approverRoleName)
      expect(outsiderTask?.assignedToRoles ?? []).toContain(outsiderRoleName)
      expect(approverTask?.assignedTo ?? null).toBeNull()
      expect(outsiderTask?.assignedTo ?? null).toBeNull()

      const readTask = async (taskId: string): Promise<TaskRecord> => {
        const response = await apiRequest(request, 'GET', `/api/workflows/tasks/${encodeURIComponent(taskId)}`, {
          token: adminToken,
        })
        expect(response.status(), 'admin can read the task under test').toBe(200)
        const body = await readJsonSafe<{ data?: TaskRecord }>(response)
        return body?.data ?? {}
      }

      const claim = (token: string, taskId: string) =>
        apiRequest(request, 'POST', `/api/workflows/tasks/${encodeURIComponent(taskId)}/claim`, { token })

      const outsiderTakesApproverTask = await claim(outsiderToken, approverTaskId)
      const approverTaskAfterOutsider = await readTask(approverTaskId)
      const outsiderTaskAfterForeignClaim = await readTask(outsiderTaskId)
      expect(outsiderTakesApproverTask.ok(), 'claiming a task queued to another role is refused').toBe(false)
      expect(approverTaskAfterOutsider.status).toBe('PENDING')
      expect(approverTaskAfterOutsider.claimedBy ?? null).toBeNull()
      expect(outsiderTaskAfterForeignClaim.status).toBe('PENDING')
      expect(outsiderTaskAfterForeignClaim.claimedBy ?? null).toBeNull()

      const approverTakesOutsiderTask = await claim(approverToken, outsiderTaskId)
      const outsiderTaskAfterApprover = await readTask(outsiderTaskId)
      const approverTaskUntouched = await readTask(approverTaskId)
      expect(approverTakesOutsiderTask.ok(), 'claiming the other role queue is refused').toBe(false)
      expect(outsiderTaskAfterApprover.status).toBe('PENDING')
      expect(outsiderTaskAfterApprover.claimedBy ?? null).toBeNull()
      expect(approverTaskUntouched.status).toBe('PENDING')
      expect(approverTaskUntouched.claimedBy ?? null).toBeNull()

      const outsiderTakesOwnTask = await claim(outsiderToken, outsiderTaskId)
      const ownTask = await readTask(outsiderTaskId)
      const foreignStillPending = await readTask(approverTaskId)
      expect(outsiderTakesOwnTask.ok(), 'a caller in the queued role can claim that task').toBe(true)
      expect(ownTask.id).toBe(outsiderTaskId)
      expect(ownTask.status).toBe('IN_PROGRESS')
      expect(ownTask.claimedBy).toBe(outsiderUserId)
      expect(foreignStillPending.status).toBe('PENDING')
      expect(foreignStillPending.claimedBy ?? null).toBeNull()

      const approverTakesOwnTask = await claim(approverToken, approverTaskId)
      const claimedByApprover = await readTask(approverTaskId)
      const outsiderTaskUnchanged = await readTask(outsiderTaskId)
      expect(approverTakesOwnTask.ok(), 'the assigned role can still claim after the refused attempt').toBe(true)
      expect(claimedByApprover.id).toBe(approverTaskId)
      expect(claimedByApprover.status).toBe('IN_PROGRESS')
      expect(claimedByApprover.claimedBy).toBe(approverUserId)
      expect(outsiderTaskUnchanged.status).toBe('IN_PROGRESS')
      expect(outsiderTaskUnchanged.claimedBy).toBe(outsiderUserId)
    } finally {
      await cancelWorkflowInstanceIfExists(request, adminToken, approverInstanceId)
      await cancelWorkflowInstanceIfExists(request, adminToken, outsiderInstanceId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, approverDefinitionId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, outsiderDefinitionId)
      await deleteUserIfExists(request, adminToken, outsiderUserId)
      await deleteUserIfExists(request, adminToken, approverUserId)
      await deleteRoleIfExists(request, adminToken, outsiderRoleId)
      await deleteRoleIfExists(request, adminToken, approverRoleId)
    }
  })

  test('claim still rejects a task that is already assigned to a specific user', async ({ request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const tenantId = getTokenScope(adminToken).tenantId
    const organizationId = getTokenScope(adminToken).organizationId
    const assigneeId = getTokenScope(adminToken).userId
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`

    let outsiderRoleId: string | null = null
    let outsiderUserId: string | null = null
    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      outsiderRoleId = await createRoleFixture(request, adminToken, { name: `qa-wf-direct-${stamp}`, tenantId })
      await setRoleAclFeatures(request, adminToken, { roleId: outsiderRoleId, features: TASK_FEATURES, organizations: null })
      const outsiderEmail = `qa-wf-direct-${stamp}@example.com`
      outsiderUserId = await createUserFixture(request, adminToken, {
        email: outsiderEmail,
        password: PLACEHOLDER_PASSWORD,
        organizationId,
        roles: [outsiderRoleId],
        name: 'QA direct outsider',
      })
      const outsiderToken = await getAuthToken(request, outsiderEmail, PLACEHOLDER_PASSWORD)

      const definition = buildAssignedUserTaskDefinitionPayload(Date.now(), assigneeId, `-direct-${stamp}`)
      definitionId = await createWorkflowDefinitionFixture(request, adminToken, definition)
      instanceId = await startWorkflowInstanceFixture(request, adminToken, { workflowId: definition.workflowId })
      const task = await findInstanceUserTask(request, adminToken, instanceId, { statuses: ['PENDING'] })
      expect(task?.id).toBeTruthy()
      const taskId = task!.id!
      expect(task?.assignedTo).toBe(assigneeId)

      const claim = await apiRequest(request, 'POST', `/api/workflows/tasks/${encodeURIComponent(taskId)}/claim`, {
        token: outsiderToken,
      })
      expect(claim.ok(), 'a task assigned to a specific user cannot be claimed from the role queue').toBe(false)

      const detail = await apiRequest(request, 'GET', `/api/workflows/tasks/${encodeURIComponent(taskId)}`, {
        token: adminToken,
      })
      expect(detail.status()).toBe(200)
      const body = await readJsonSafe<{ data?: TaskRecord }>(detail)
      expect(body?.data?.status).toBe('PENDING')
      expect(body?.data?.assignedTo).toBe(assigneeId)
      expect(body?.data?.claimedBy ?? null).toBeNull()
    } finally {
      await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      await deleteUserIfExists(request, adminToken, outsiderUserId)
      await deleteRoleIfExists(request, adminToken, outsiderRoleId)
    }
  })

  test('a complete feature does not let the caller finish a task queued to another role', async ({ request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const tenantId = getTokenScope(adminToken).tenantId
    const organizationId = getTokenScope(adminToken).organizationId
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const approverRoleName = `qa-wf-cmp-appr-${stamp}`
    const outsiderRoleName = `qa-wf-cmp-outs-${stamp}`

    let approverRoleId: string | null = null
    let outsiderRoleId: string | null = null
    let approverUserId: string | null = null
    let outsiderUserId: string | null = null
    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      approverRoleId = await createRoleFixture(request, adminToken, { name: approverRoleName, tenantId })
      outsiderRoleId = await createRoleFixture(request, adminToken, { name: outsiderRoleName, tenantId })
      await setRoleAclFeatures(request, adminToken, { roleId: approverRoleId, features: TASK_FEATURES, organizations: null })
      await setRoleAclFeatures(request, adminToken, { roleId: outsiderRoleId, features: TASK_FEATURES, organizations: null })

      const approverEmail = `qa-wf-cmp-appr-${stamp}@example.com`
      const outsiderEmail = `qa-wf-cmp-outs-${stamp}@example.com`
      approverUserId = await createUserFixture(request, adminToken, {
        email: approverEmail,
        password: PLACEHOLDER_PASSWORD,
        organizationId,
        roles: [approverRoleId],
        name: 'QA complete approver',
      })
      outsiderUserId = await createUserFixture(request, adminToken, {
        email: outsiderEmail,
        password: PLACEHOLDER_PASSWORD,
        organizationId,
        roles: [outsiderRoleId],
        name: 'QA complete outsider',
      })
      const approverToken = await getAuthToken(request, approverEmail, PLACEHOLDER_PASSWORD)
      const outsiderToken = await getAuthToken(request, outsiderEmail, PLACEHOLDER_PASSWORD)

      const definition = definitionQueuedToRole(Date.now(), approverRoleName, 'complete')
      definitionId = await createWorkflowDefinitionFixture(request, adminToken, definition)
      instanceId = await startWorkflowInstanceFixture(request, adminToken, { workflowId: definition.workflowId })
      const task = await findInstanceUserTask(request, adminToken, instanceId, { statuses: ['PENDING'] })
      expect(task?.id).toBeTruthy()
      const taskId = task!.id!
      expect(task?.assignedToRoles ?? []).toContain(approverRoleName)

      const readTask = async (): Promise<TaskRecord> => {
        const response = await apiRequest(request, 'GET', `/api/workflows/tasks/${encodeURIComponent(taskId)}`, {
          token: adminToken,
        })
        expect(response.status()).toBe(200)
        const body = await readJsonSafe<{ data?: TaskRecord }>(response)
        return body?.data ?? {}
      }

      const outsiderComplete = await apiRequest(
        request,
        'POST',
        `/api/workflows/tasks/${encodeURIComponent(taskId)}/complete`,
        { token: outsiderToken, data: { formData: { approved: true }, comments: 'not-assigned' } },
      )
      const afterOutsider = await readTask()
      expect(outsiderComplete.ok(), 'completing a task queued to another role is refused').toBe(false)
      expect(afterOutsider.status).toBe('PENDING')
      expect(afterOutsider.completedBy ?? null).toBeNull()
      expect(afterOutsider.formData ?? null).toBeNull()
      expect(afterOutsider.claimedBy ?? null).toBeNull()

      const approverClaim = await apiRequest(request, 'POST', `/api/workflows/tasks/${encodeURIComponent(taskId)}/claim`, {
        token: approverToken,
      })
      expect(approverClaim.ok(), 'the assigned role can claim the task the outsider could not finish').toBe(true)
      const approverComplete = await apiRequest(
        request,
        'POST',
        `/api/workflows/tasks/${encodeURIComponent(taskId)}/complete`,
        { token: approverToken, data: { formData: { approved: true }, comments: 'assigned' } },
      )
      expect(approverComplete.ok(), 'the assigned role can complete that task').toBe(true)
      const finished = await readTask()
      expect(finished.id).toBe(taskId)
      expect(finished.status).toBe('COMPLETED')
      expect(finished.completedBy).toBe(approverUserId)
      instanceId = null
    } finally {
      await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      await deleteUserIfExists(request, adminToken, outsiderUserId)
      await deleteUserIfExists(request, adminToken, approverUserId)
      await deleteRoleIfExists(request, adminToken, outsiderRoleId)
      await deleteRoleIfExists(request, adminToken, approverRoleId)
    }
  })
})
