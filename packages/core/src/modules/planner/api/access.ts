import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

const logger = createLogger('planner').child({ component: 'access' })

type TranslateFn = (key: string, fallback?: string) => string

export type AvailabilityAccessContext = {
  container: AwilixContainer
  auth: AuthContext | null
  selectedOrganizationId?: string | null
}

export type AvailabilityWriteAccess = {
  canManageAll: boolean
  canManageSelf: boolean
  canManageUnavailability: boolean
  memberId: string | null
  tenantId: string | null
  organizationId: string | null
  unregistered?: boolean
}

type AvailabilityAccessResolver = {
  resolveAvailabilityWriteAccess(
    ctx: AvailabilityAccessContext,
  ): Promise<AvailabilityWriteAccess>
}

function buildForbiddenError(translate: TranslateFn) {
  return new CrudHttpError(403, {
    error: translate('planner.availability.errors.unauthorized', 'Unauthorized'),
  })
}

function buildStaffModuleNotLoadedError() {
  return new CrudHttpError(403, { error: 'staff_module_not_loaded' })
}

export async function resolveAvailabilityWriteAccess(
  ctx: AvailabilityAccessContext,
): Promise<AvailabilityWriteAccess> {
  const tenantId = ctx.auth?.tenantId ?? null
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  const resolver = ctx.container.resolve<AvailabilityAccessResolver | undefined>(
    'availabilityAccessResolver',
    { allowUnregistered: true },
  )
  if (!resolver) {
    logger.warn('Staff module not loaded — availabilityAccessResolver unregistered; denying availability write access')
    return {
      canManageAll: false,
      canManageSelf: false,
      canManageUnavailability: false,
      memberId: null,
      tenantId,
      organizationId,
      unregistered: true,
    }
  }
  return resolver.resolveAvailabilityWriteAccess(ctx)
}

export async function assertAvailabilityWriteAccess(
  ctx: AvailabilityAccessContext,
  params: { subjectType: string; subjectId: string; requiresUnavailability?: boolean },
  translate: TranslateFn,
): Promise<AvailabilityWriteAccess> {
  const access = await resolveAvailabilityWriteAccess(ctx)
  if (access.unregistered) throw buildStaffModuleNotLoadedError()
  if (access.canManageAll) return access
  if (!access.canManageSelf) throw buildForbiddenError(translate)
  if (!access.memberId || params.subjectType !== 'member' || params.subjectId !== access.memberId) {
    throw buildForbiddenError(translate)
  }
  if (params.requiresUnavailability && !access.canManageUnavailability) {
    throw buildForbiddenError(translate)
  }
  return access
}

export const VIEW_ALL_AVAILABILITY_NOTES_FEATURES = ['planner.manage_availability', 'staff.leave_requests.manage'] as const

export type AvailabilityNoteAccess = {
  canViewAllNotes: boolean
  ownMemberId: string | null
}

export async function resolveAvailabilityNoteAccess(
  ctx: AvailabilityAccessContext,
): Promise<AvailabilityNoteAccess> {
  const auth = ctx.auth
  if (!auth?.sub) return { canViewAllNotes: false, ownMemberId: null }
  const scope = {
    tenantId: auth.tenantId ?? null,
    organizationId: ctx.selectedOrganizationId ?? auth.orgId ?? null,
  }
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  for (const feature of VIEW_ALL_AVAILABILITY_NOTES_FEATURES) {
    if (await rbac.userHasAllFeatures(auth.sub, [feature], scope)) {
      return { canViewAllNotes: true, ownMemberId: null }
    }
  }
  try {
    const resolver = ctx.container.resolve<AvailabilityAccessResolver | undefined>(
      'availabilityAccessResolver',
      { allowUnregistered: true },
    )
    if (!resolver) return { canViewAllNotes: false, ownMemberId: null }
    const access = await resolver.resolveAvailabilityWriteAccess(ctx)
    return { canViewAllNotes: false, ownMemberId: access.memberId ?? null }
  } catch (err) {
    logger.warn('Could not resolve the caller staff member; hiding all member availability notes', { err })
    return { canViewAllNotes: false, ownMemberId: null }
  }
}

export function resolveAvailabilityActorId(auth: AuthContext): string {
  if (auth) {
    if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
    if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
    if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  }
  return 'system'
}
