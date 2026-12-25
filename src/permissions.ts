/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { TrashEntityType, TrashModule, UserRole } from './types';
import {
  TAB_TO_RBAC_MODULE,
  canUserAccessModuleViaRole,
  getCustomRoleDefaultTab,
  getCustomRoleLabel,
  resolveRoleDefinition,
  type CustomRoleDefinition,
} from './rbac';

/**
 * Canonical Owner bootstrap email aligned with Firestore rules `isBootstrapAdmin()`.
 * Resolves the legacy `role: 'admin'` stored on the owner's production/seed user record
 * to Super Admin / Owner authority without modifying any production `/users` document.
 */
export const OWNER_ACCOUNT_EMAIL = 'luceecode@gmail.com';
export const OWNER_USER_ID = 'user_lucee_gmail';

export type AuthorizableUser =
  | {
      id?: string;
      email?: string | null;
      role?: UserRole | string | null;
      status?: string;
      is_active?: boolean;
      permissions?: string[];
      google_linked?: boolean;
      custom_role_id?: string | null;
      custom_role_name?: string | null;
      department?: string | null;
    }
  | null
  | undefined;

/**
 * Permissions strictly reserved for Super Admin (or verified Owner account) regardless of Admin '*' wildcard.
 * Permanent deletion and expired Trash cleanup cannot be executed by standard Admins.
 */
export const SUPER_ADMIN_ONLY_PERMISSIONS = new Set([
  'recentlydeletedpurge',
  'trashpermanentdelete',
  'trashcleanupexpired',
]);

/**
 * Centralized Role-Based Access Control (RBAC) Permissions Map
 * Single source of truth for all role authorization across the application.
 */
export const ROLE_PERMISSIONS: Record<string, string[]> = {
  SUPER_ADMIN: ['*'],
  ADMIN: ['*'],
  MANAGER: [
    'crm',
    'orders',
    'create_order',
    'detail_order_form',
    'order_details',
  ],
  WOOD_TAB_MANAGER: [
    'wood_management',
  ],
  CARPENTER: [
    'my_orders',
    'profile',
    'order_details',
  ],
  POLISH_PERSON: [
    'my_orders',
    'profile',
    'order_details',
  ],
  QC_STAFF: [
    'my_orders',
    'profile',
    'order_details',
  ],
  CNC_MANAGER: [
    'cnc_workshop',
    'orders',
    'order_details',
  ],
  CNC_WORKSHOP: [
    'cnc_workshop',
    'orders',
    'order_details',
  ],
  CNC_OPERATOR: [
    'cnc_workshop',
  ],
  OPERATOR: [
    'cnc_workshop',
  ],
};

function normalizeRoleKey(role: UserRole | string | undefined | null): string {
  if (!role) return '';
  return String(role).trim().toUpperCase().replace(/[\s-]+/g, '_');
}

export function isActiveUserRecord(user: AuthorizableUser): boolean {
  if (!user) return false;
  if (user.is_active === false) return false;
  const status = (user.status || (user.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
  return status === 'ACTIVE';
}

export function isOwnerEmail(email?: string | null): boolean {
  return typeof email === 'string' && email.trim().toLowerCase() === OWNER_ACCOUNT_EMAIL;
}

export function isOwnerUserId(userId?: string | null): boolean {
  return typeof userId === 'string' && userId.trim() === OWNER_USER_ID;
}

export function isOwnerAccount(user: AuthorizableUser): boolean {
  return isActiveUserRecord(user) && (isOwnerEmail(user?.email) || isOwnerUserId(user?.id));
}

export function isProtectedOwnerTarget(user: AuthorizableUser): boolean {
  if (!user) return false;
  return isOwnerUserId(user.id) || isOwnerEmail(user.email);
}

export function isProtectedSuperAdminTarget(user: AuthorizableUser): boolean {
  if (!user) return false;
  return isProtectedOwnerTarget(user) || normalizeRoleKey(user.role) === 'SUPER_ADMIN';
}

/**
 * Returns true if the user is active AND either holds `role === 'super_admin'`
 * OR is the verified owner account (`luceecode@gmail.com` / `user_lucee_gmail`).
 * Standard `admin` accounts without owner identity remain excluded.
 */
export function isSuperAdminUser(user: AuthorizableUser): boolean {
  if (!isActiveUserRecord(user)) return false;
  return normalizeRoleKey(user?.role) === 'SUPER_ADMIN' || isOwnerEmail(user?.email) || isOwnerUserId(user?.id);
}

function isAdminTierUser(user: AuthorizableUser): boolean {
  if (!isActiveUserRecord(user)) return false;
  if (isSuperAdminUser(user)) return true;
  return normalizeRoleKey(user?.role) === 'ADMIN';
}

/**
 * Staff account management authorization aligned with backend Firestore rules & Stage 1 Cloud Functions:
 * - Active Super Admin / Owner: can manage any staff account.
 * - Active Admin: can manage non-privileged staff accounts, NEVER Super Admin or Owner accounts.
 * - Manager & other roles: cannot manage staff accounts here.
 */
export function canManageStaffTarget(actor: AuthorizableUser, target: AuthorizableUser): boolean {
  if (!isAdminTierUser(actor) || !target) return false;
  if (isSuperAdminUser(actor)) return true;
  return !isProtectedSuperAdminTarget(target);
}

/**
 * Role assignment authorization:
 * - Active Super Admin / Owner: may assign any role including `super_admin`.
 * - Active Admin: may assign any role except `super_admin`.
 */
export function canAssignStaffRole(
  actor: AuthorizableUser,
  targetRole: UserRole | string | undefined | null
): boolean {
  if (!isAdminTierUser(actor)) return false;
  const normalizedTargetRole = normalizeRoleKey(targetRole);
  if (!normalizedTargetRole) return false;
  if (normalizedTargetRole === 'SUPER_ADMIN') {
    return isSuperAdminUser(actor);
  }
  return true;
}

/**
 * Credential (Login ID / Password) provisioning authorization:
 * - Active Super Admin / Owner: allowed for any staff account.
 * - Active Admin: allowed for newly created accounts or non-protected staff accounts.
 */
export function canManageStaffCredentials(
  actor: AuthorizableUser,
  target?: AuthorizableUser
): boolean {
  if (!isAdminTierUser(actor)) return false;
  if (isSuperAdminUser(actor)) return true;
  if (!target) return true;
  return !isProtectedSuperAdminTarget(target);
}

/**
 * Self-deactivation is strictly forbidden for all roles (including Admin & Super Admin).
 */
export function canDeactivateStaffTarget(actor: AuthorizableUser, target: AuthorizableUser): boolean {
  if (!isAdminTierUser(actor) || !target) return false;
  if (actor?.id && target.id && actor.id === target.id) return false;
  return canManageStaffTarget(actor, target);
}

/**
 * Account deletion follows the same target-protection rules and blocks self-deletion.
 */
export function canDeleteStaffTarget(actor: AuthorizableUser, target: AuthorizableUser): boolean {
  if (!isAdminTierUser(actor) || !target) return false;
  if (actor?.id && target.id && actor.id === target.id) return false;
  return canManageStaffTarget(actor, target);
}

/**
 * Resolves the effective authorization tier for UI/RBAC gates without mutating
 * stored user records (preserves existing production `user_lucee_gmail` doc).
 */
export function getEffectiveUserRole(user: AuthorizableUser): UserRole | string {
  if (!user) return 'unknown';
  if (isOwnerAccount(user)) return 'super_admin';
  return user.role || 'unknown';
}

/**
 * Check whether a given user role string has permission to access a module/feature.
 * Note: Role-string-only calls cannot identify the owner email, so Super Admin-only
 * permissions require `role === 'super_admin'` here; prefer `isUserAuthorized(user, ...)`
 * when evaluating a full `User` profile.
 */
export function hasPermission(role: UserRole | string | undefined | null, permission: string): boolean {
  if (!role) return false;
  const normalizedRole = normalizeRoleKey(role);
  const normalizedTarget = permission.toLowerCase().replace(/[-_]/g, '');

  // Super Admin-only operations bypass the standard ADMIN '*' wildcard
  if (SUPER_ADMIN_ONLY_PERMISSIONS.has(normalizedTarget)) {
    return normalizedRole === 'SUPER_ADMIN';
  }

  const allowed = ROLE_PERMISSIONS[normalizedRole] || [];
  if (allowed.includes('*')) return true;

  return allowed.some((p) => {
    if (p === permission) return true;
    const normP = p.toLowerCase().replace(/[-_]/g, '');
    return normP === normalizedTarget;
  });
}

/**
 * Robust authorization validator checking user existence, ACTIVE status, owner elevation,
 * and role/custom permissions. Fails closed on any invalid status or missing permission.
 */
export function isUserAuthorized(
  user: AuthorizableUser,
  permission: string,
  customRoles?: CustomRoleDefinition[]
): boolean {
  if (!isActiveUserRecord(user)) return false;
  if (isSuperAdminUser(user)) return true;

  const normalizedTarget = permission.toLowerCase().replace(/[-_]/g, '');
  if (SUPER_ADMIN_ONLY_PERMISSIONS.has(normalizedTarget)) {
    return false;
  }

  // Custom assigned permissions override if present (never bypasses SUPER_ADMIN_ONLY_PERMISSIONS)
  if (user?.permissions && Array.isArray(user.permissions)) {
    if (user.permissions.includes('*')) return true;
    if (
      user.permissions.some(
        (p) => p === permission || String(p).toLowerCase().replace(/[-_]/g, '') === normalizedTarget
      )
    ) {
      return true;
    }
  }

  // Explicit custom role assignment takes precedence over legacy ROLE_PERMISSIONS and fails closed if deleted/inactive
  const explicitCustomRoleId =
    typeof user?.custom_role_id === 'string' ? user.custom_role_id.trim() : '';
  if (explicitCustomRoleId) {
    const customRoleDef = resolveRoleDefinition(explicitCustomRoleId, customRoles);
    if (!customRoleDef || customRoleDef.isActive === false) {
      return false;
    }
    return canUserAccessModuleViaRole(user, permission, customRoles);
  }

  // Respect explicit Firestore overrides for built-in roles (identified by updatedAt/updatedBy from server)
  const effectiveRoleId = user?.role ? String(user.role).trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  const canonicalRoleId =
    effectiveRoleId === 'cnc_manager'
      ? 'cnc_workshop'
      : effectiveRoleId === 'operator'
        ? 'cnc_operator'
        : effectiveRoleId;
  if (canonicalRoleId && Array.isArray(customRoles)) {
    const overrideDef = customRoles.find(
      (r) =>
        r &&
        (r.id === canonicalRoleId || r.slug === canonicalRoleId) &&
        Boolean(r.updatedAt || r.updatedBy)
    );
    if (overrideDef && permission in TAB_TO_RBAC_MODULE) {
      return canUserAccessModuleViaRole(user, permission, customRoles);
    }
  }

  if (hasPermission(user?.role, permission)) return true;

  // Custom role matrix fallback via src/rbac.ts (only for custom roles or 'staff', never expands unknown roles)
  const legacyKey = normalizeRoleKey(user?.role);
  if (
    user?.role &&
    !ROLE_PERMISSIONS[legacyKey] &&
    resolveRoleDefinition(user.role, customRoles)
  ) {
    return canUserAccessModuleViaRole(user, permission, customRoles);
  }

  return false;
}

/**
 * Unified Wood & Boards MRP + BOM operation authorization.
 * - Super Admin, Verified Owner, Admin -> allowed
 * - wood_tab_manager -> allowed (dedicated Wood operator role)
 * - manager -> NOT granted raw Wood MRP ledger/inventory write access unless explicitly granted `mrp`
 */
export function isWoodMrpOperator(user: AuthorizableUser): boolean {
  if (!isActiveUserRecord(user)) return false;
  if (isSuperAdminUser(user)) return true;
  const normalizedRole = normalizeRoleKey(user?.role);
  if (normalizedRole === 'ADMIN' || normalizedRole === 'WOOD_TAB_MANAGER') {
    return true;
  }
  return isUserAuthorized(user, 'mrp');
}

/**
 * OrderFlow quotation/order confirmation actors may auto-initialize scaled BOM drafts
 * on confirmed product lines without gaining raw Wood ledger/inventory mutation rights.
 */
export function canAutoInitializeBom(user: AuthorizableUser): boolean {
  if (!isActiveUserRecord(user)) return false;
  if (isWoodMrpOperator(user)) return true;
  return normalizeRoleKey(user?.role) === 'MANAGER';
}

/**
 * Recently Deleted & Activity Timeline Authorization Helpers (Phase 1 Policy)
 * - View Recently Deleted: Admin, Super Admin & Owner only
 * - Restore from Recently Deleted: Admin, Super Admin & Owner only
 * - Permanent Deletion / Expired Cleanup: Super Admin & Owner only
 * - View Activity Timeline: Admin, Super Admin & Owner only
 */
export function canViewRecentlyDeleted(user: AuthorizableUser): boolean {
  return isUserAuthorized(user, 'recently_deleted');
}

export function canRestoreRecentlyDeleted(user: AuthorizableUser): boolean {
  return isUserAuthorized(user, 'recently_deleted_restore');
}

export function canPermanentlyDeleteTrash(user: AuthorizableUser): boolean {
  return isUserAuthorized(user, 'recently_deleted_purge');
}

export function canViewActivityTimeline(user: AuthorizableUser): boolean {
  return isUserAuthorized(user, 'activity_timeline');
}

/**
 * Strict module + entity Trash archival authorization aligned 1-to-1 with Firestore rules.
 * Users cannot archive records in modules/entities they are not authorized to delete.
 */
export function canMoveModuleRecordToTrash(
  user: AuthorizableUser,
  module: TrashModule,
  entityType?: TrashEntityType
): boolean {
  if (!isActiveUserRecord(user)) return false;
  if (isSuperAdminUser(user)) return true;

  const normalizedRole = normalizeRoleKey(user?.role);
  if (normalizedRole === 'ADMIN') return true;

  if (normalizedRole === 'CNC_MANAGER' || normalizedRole === 'CNC_WORKSHOP') {
    if (module !== 'cnc_workshop') return false;
    return !entityType || entityType === 'cnc_job' || entityType === 'cnc_program_file' || entityType === 'cnc_tool';
  }

  if (normalizedRole === 'CNC_OPERATOR' || normalizedRole === 'OPERATOR') {
    // Operators may only delete/archive program files on CNC jobs assigned to them (verified in Firestore rules)
    return module === 'cnc_workshop' && entityType === 'cnc_program_file';
  }

  // manager (direct Firestore SDK delete is blocked; Manager quotation deletion goes through trusted server callable),
  // wood_tab_manager, carpenter, polish_person, qc_staff have no direct Firestore delete permissions
  return false;
}

/**
 * Authorization for soft-deleting CRM quotations (to Recently Deleted).
 * - Admin, Super Admin & Owner: authorized (client atomic batch or server callable).
 * - Active Manager: authorized strictly via trusted server-side callable Cloud Function
 *   (cannot delete directly via Firestore SDK).
 */
export function canSoftDeleteCRMQuotation(user: AuthorizableUser): boolean {
  if (!isActiveUserRecord(user)) return false;
  if (isSuperAdminUser(user)) return true;
  const normalizedRole = normalizeRoleKey(user?.role);
  return normalizedRole === 'ADMIN' || normalizedRole === 'MANAGER';
}

/**
 * Narrowly scopes standalone unquoted Work Order creation to Admin / Super Admin / Owner.
 * Managers access Work Orders (`create_order`) to convert Approved/Invoiced CRM quotations
 * via Detail Order Form and to assign/reassign carpenters, not create unrestricted unquoted orders.
 */
export function canCreateStandaloneOrder(user: AuthorizableUser): boolean {
  return isUserAuthorized(user, 'create_standalone_order');
}

/**
 * Get the initial landing / default tab for any user role upon login or redirect.
 */
export function getDefaultTabForRole(
  role: UserRole | string | undefined | null,
  customRoles?: CustomRoleDefinition[]
): string {
  if (!role) return 'dashboard';
  const normalized = role.toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized === 'admin' || normalized === 'super_admin') return 'dashboard';
  if (normalized === 'manager') return 'orders';
  if (normalized === 'wood_tab_manager') return 'wood_management';
  if (normalized === 'cnc_manager' || normalized === 'cnc_workshop' || normalized === 'cnc_operator' || normalized === 'operator') return 'cnc_workshop';
  if (normalized === 'carpenter' || normalized === 'polish_person' || normalized === 'qc_staff' || normalized === 'staff') return 'my_orders';
  if (customRoles?.length) {
    return getCustomRoleDefaultTab(role, customRoles);
  }
  return 'profile';
}

/**
 * Get formatted human-readable display name for any role.
 */
export function getRoleDisplayName(
  role: UserRole | string | undefined | null,
  customRoles?: CustomRoleDefinition[]
): string {
  if (!role) return 'Unknown';
  const normalized = role.toLowerCase().replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'super_admin':
      return 'Super Admin';
    case 'admin':
      return 'Administrator';
    case 'manager':
      return 'Manager';
    case 'staff':
      return 'Staff';
    case 'wood_tab_manager':
      return 'Wood Tab Manager';
    case 'cnc_workshop':
    case 'cnc_manager':
      return 'CNC Workshop';
    case 'cnc_operator':
    case 'operator':
      return 'CNC Operator';
    case 'carpenter':
      return 'Carpenter';
    case 'polish_person':
      return 'Polish Person';
    case 'qc_staff':
      return 'QC Staff';
    default:
      if (customRoles?.length) {
        return getCustomRoleLabel(role, customRoles);
      }
      return role.replace(/_/g, ' ');
  }
}
