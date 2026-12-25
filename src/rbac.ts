/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export const RBAC_MODULES = [
  'dashboard',
  'crm',
  'quotations',
  'customers',
  'orders',
  'work_orders',
  'production',
  'cnc_workshop',
  'hardware_mrp',
  'wood_mrp',
  'inventory',
  'purchases',
  'suppliers',
  'payments',
  'reports',
  'user_management',
  'role_management',
  'settings',
  'audit_logs',
] as const;

export type RbacModule = (typeof RBAC_MODULES)[number];

export const RBAC_ACTIONS = [
  'view',
  'create',
  'edit',
  'delete',
  'approve',
  'export',
  'manage',
  'assign',
] as const;

export type RbacAction = (typeof RBAC_ACTIONS)[number];

export type RoleScope = 'all' | 'assigned' | 'department';

export type RbacPermissionMatrix = Partial<Record<RbacModule, RbacAction[]>>;

export interface CustomRoleDefinition {
  id: string;
  name: string;
  slug: string;
  description: string;
  permissions: RbacPermissionMatrix;
  scope: RoleScope;
  department?: string;
  isSystem: boolean;
  isProtected: boolean;
  isActive: boolean;
  isWildcard?: boolean;
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
  updatedBy?: string;
  assignedUserCount?: number;
  activeUserCount?: number;
  assignedUsers?: Array<{
    id: string;
    name: string;
    loginId?: string;
    status: string;
    department?: string;
  }>;
}

export const RBAC_MODULE_LABELS: Record<RbacModule, string> = {
  dashboard: 'Dashboard',
  crm: 'CRM',
  quotations: 'Quotations',
  customers: 'Customers',
  orders: 'Orders',
  work_orders: 'Work Orders',
  production: 'Production',
  cnc_workshop: 'CNC Workshop',
  hardware_mrp: 'Hardware MRP',
  wood_mrp: 'Wood & Boards MRP',
  inventory: 'Inventory',
  purchases: 'Purchases',
  suppliers: 'Suppliers',
  payments: 'Payments',
  reports: 'Reports',
  user_management: 'User Management',
  role_management: 'Role Management',
  settings: 'Settings',
  audit_logs: 'Audit Logs',
};

export const RBAC_ACTION_LABELS: Record<RbacAction, string> = {
  view: 'View',
  create: 'Create',
  edit: 'Edit',
  delete: 'Delete',
  approve: 'Approve',
  export: 'Export',
  manage: 'Manage',
  assign: 'Assign',
};

const ALL_ACTIONS: RbacAction[] = [...RBAC_ACTIONS];

export const BUILT_IN_ROLE_DEFINITIONS: CustomRoleDefinition[] = [
  {
    id: 'super_admin',
    name: 'Super Admin',
    slug: 'super_admin',
    description: 'Unrestricted owner and system administrator access. Protected from removal.',
    permissions: RBAC_MODULES.reduce((acc, mod) => {
      acc[mod] = [...ALL_ACTIONS];
      return acc;
    }, {} as RbacPermissionMatrix),
    scope: 'all',
    isSystem: true,
    isProtected: true,
    isActive: true,
    isWildcard: true,
  },
  {
    id: 'admin',
    name: 'Admin',
    slug: 'admin',
    description: 'Full business administration with bounded delegation (cannot alter Super Admin or purge Trash).',
    permissions: RBAC_MODULES.reduce((acc, mod) => {
      acc[mod] = mod === 'role_management' ? ['view', 'create', 'edit', 'assign'] : [...ALL_ACTIONS];
      return acc;
    }, {} as RbacPermissionMatrix),
    scope: 'all',
    isSystem: true,
    isProtected: true,
    isActive: true,
  },
  {
    id: 'manager',
    name: 'Manager',
    slug: 'manager',
    description: 'CRM, quotations, orders, work orders, and production assignment access.',
    permissions: {
      crm: ['view', 'create', 'edit', 'export', 'assign'],
      quotations: ['view', 'create', 'edit', 'delete', 'approve', 'export'],
      orders: ['view', 'create', 'edit', 'export', 'assign'],
      work_orders: ['view', 'create', 'edit', 'assign'],
      production: ['view', 'edit', 'assign'],
    },
    scope: 'all',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
  {
    id: 'staff',
    name: 'Staff',
    slug: 'staff',
    description: 'Baseline workshop staff role with read access to assigned orders and work.',
    permissions: {
      orders: ['view'],
      work_orders: ['view'],
      production: ['view'],
    },
    scope: 'assigned',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
  {
    id: 'wood_tab_manager',
    name: 'Wood Tab Manager',
    slug: 'wood_tab_manager',
    description: 'Dedicated Wood & Boards MRP and inventory operator role.',
    permissions: {
      wood_mrp: ['view', 'create', 'edit', 'approve', 'export', 'manage'],
      inventory: ['view', 'create', 'edit'],
      purchases: ['view', 'create'],
      suppliers: ['view'],
    },
    scope: 'department',
    department: 'Wood & Boards',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
  {
    id: 'cnc_workshop',
    name: 'CNC Workshop',
    slug: 'cnc_workshop',
    description: 'CNC Workshop manager with job, tool, and operator management access.',
    permissions: {
      cnc_workshop: ['view', 'create', 'edit', 'delete', 'approve', 'export', 'manage', 'assign'],
      orders: ['view'],
      production: ['view', 'edit'],
    },
    scope: 'department',
    department: 'CNC Workshop',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
  {
    id: 'cnc_operator',
    name: 'CNC Operator',
    slug: 'cnc_operator',
    description: 'CNC floor operator scoped to assigned CNC jobs.',
    permissions: {
      cnc_workshop: ['view', 'edit'],
      production: ['view', 'edit'],
    },
    scope: 'assigned',
    department: 'CNC Workshop',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
  {
    id: 'carpenter',
    name: 'Carpenter',
    slug: 'carpenter',
    description: 'Assigned carpentry workbench and order status updates.',
    permissions: {
      orders: ['view', 'edit'],
      work_orders: ['view', 'edit'],
      production: ['view', 'edit'],
    },
    scope: 'assigned',
    department: 'Carpentry',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
  {
    id: 'polish_person',
    name: 'Polish Person',
    slug: 'polish_person',
    description: 'Assigned polishing workbench and stage completion updates.',
    permissions: {
      orders: ['view', 'edit'],
      work_orders: ['view', 'edit'],
      production: ['view', 'edit'],
    },
    scope: 'assigned',
    department: 'Polish',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
  {
    id: 'qc_staff',
    name: 'QC Staff',
    slug: 'qc_staff',
    description: 'Assigned quality control checks and approval updates.',
    permissions: {
      orders: ['view', 'edit', 'approve'],
      work_orders: ['view', 'edit', 'approve'],
      production: ['view', 'edit', 'approve'],
    },
    scope: 'assigned',
    department: 'Quality Control',
    isSystem: true,
    isProtected: false,
    isActive: true,
  },
];

/**
 * Maps every navigation tab in OrderFlow Pro to its canonical RBAC module.
 */
export const TAB_TO_RBAC_MODULE: Record<string, RbacModule> = {
  dashboard: 'dashboard',
  crm: 'crm',
  orders: 'orders',
  order_details: 'orders',
  detail_order_form: 'quotations',
  create_order: 'work_orders',
  cnc_workshop: 'cnc_workshop',
  customers: 'customers',
  wood_management: 'wood_mrp',
  mrp: 'wood_mrp',
  hardware: 'hardware_mrp',
  calendar: 'orders',
  users: 'user_management',
  'carpenter-reports': 'reports',
  settings: 'settings',
  my_orders: 'production',
  profile: 'production',
};

export function normalizeRbacRoleId(raw?: string | null): string {
  if (!raw) return '';
  const cleaned = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (cleaned === 'cnc_manager') return 'cnc_workshop';
  if (cleaned === 'operator') return 'cnc_operator';
  return cleaned;
}

export function resolveRoleDefinition(
  roleId: string | null | undefined,
  customRoles?: CustomRoleDefinition[]
): CustomRoleDefinition | null {
  const norm = normalizeRbacRoleId(roleId);
  if (!norm) return null;
  if (Array.isArray(customRoles)) {
    const customMatch = customRoles.find((r) => normalizeRbacRoleId(r.id) === norm || normalizeRbacRoleId(r.slug) === norm);
    if (customMatch) return customMatch;
  }
  return BUILT_IN_ROLE_DEFINITIONS.find((r) => r.id === norm) || null;
}

export function mergeRoleDefinitions(customRoles: CustomRoleDefinition[] = []): CustomRoleDefinition[] {
  const byId = new Map<string, CustomRoleDefinition>();
  for (const r of BUILT_IN_ROLE_DEFINITIONS) {
    byId.set(r.id, r);
  }
  for (const r of customRoles) {
    if (!r || !r.id) continue;
    const id = normalizeRbacRoleId(r.id);
    // Built-in protected Super Admin can never be downgraded by a Firestore override
    if (id === 'super_admin') continue;
    byId.set(id, { ...r, id });
  }
  return Array.from(byId.values());
}

export interface RbacUserLike {
  id?: string;
  email?: string | null;
  role?: string | null;
  custom_role_id?: string | null;
  status?: string;
  is_active?: boolean;
  permissions?: string[];
}

function isUserActive(user: RbacUserLike | null | undefined): boolean {
  if (!user) return false;
  if (user.is_active === false) return false;
  const st = (user.status || (user.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
  return st === 'ACTIVE';
}

function isOwnerUser(user: RbacUserLike | null | undefined): boolean {
  if (!user) return false;
  const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  return user.id === 'user_lucee_gmail' || email === 'luceecode@gmail.com';
}

/**
 * Centralized permission evaluation across all 19 modules and 8 actions.
 * Works identically for built-in roles, legacy workshop roles, and custom roles.
 */
export function evaluateModuleActionPermission(
  user: RbacUserLike | null | undefined,
  module: RbacModule,
  action: RbacAction,
  customRoles?: CustomRoleDefinition[]
): boolean {
  if (!isUserActive(user)) return false;
  const roleKey = normalizeRbacRoleId(user?.custom_role_id || user?.role);
  if (roleKey === 'super_admin' || isOwnerUser(user)) return true;

  const roleDef = resolveRoleDefinition(roleKey, customRoles);
  if (!roleDef || roleDef.isActive === false) return false;
  if (roleDef.isWildcard) return true;

  const modActions = roleDef.permissions?.[module];
  return Array.isArray(modActions) && modActions.includes(action);
}

export function canUserAccessModuleViaRole(
  user: RbacUserLike | null | undefined,
  tabId: string,
  customRoles?: CustomRoleDefinition[]
): boolean {
  const mod = TAB_TO_RBAC_MODULE[tabId];
  if (!mod) return false;
  return evaluateModuleActionPermission(user, mod, 'view', customRoles);
}

export function countGrantedPermissions(matrix: RbacPermissionMatrix): number {
  let total = 0;
  for (const actions of Object.values(matrix || {})) {
    if (Array.isArray(actions)) total += actions.length;
  }
  return total;
}

export function isPermissionWithinActorAuthority(
  actor: RbacUserLike | null | undefined,
  module: RbacModule,
  action: RbacAction,
  customRoles?: CustomRoleDefinition[]
): boolean {
  if (!isUserActive(actor)) return false;
  const roleKey = normalizeRbacRoleId(actor?.custom_role_id || actor?.role);
  if (roleKey === 'super_admin' || isOwnerUser(actor)) return true;
  if (module === 'role_management' && (action === 'manage' || action === 'delete')) return false;
  return evaluateModuleActionPermission(actor, module, action, customRoles);
}

export function getCustomRoleLabel(
  roleId: string | null | undefined,
  customRoles?: CustomRoleDefinition[]
): string {
  const def = resolveRoleDefinition(roleId, customRoles);
  if (def) return def.name;
  return roleId ? String(roleId).replace(/_/g, ' ') : 'Unknown';
}

export function getCustomRoleDefaultTab(
  roleId: string | null | undefined,
  customRoles?: CustomRoleDefinition[]
): string {
  const def = resolveRoleDefinition(roleId, customRoles);
  if (!def) return 'profile';
  if (def.isWildcard || def.permissions.dashboard?.includes('view')) return 'dashboard';
  if (def.permissions.crm?.includes('view')) return 'crm';
  if (def.permissions.orders?.includes('view')) return def.scope === 'assigned' ? 'my_orders' : 'orders';
  if (def.permissions.cnc_workshop?.includes('view')) return 'cnc_workshop';
  if (def.permissions.wood_mrp?.includes('view')) return 'wood_management';
  if (def.permissions.hardware_mrp?.includes('view')) return 'hardware';
  if (def.permissions.customers?.includes('view')) return 'customers';
  if (def.permissions.reports?.includes('view')) return 'carpenter-reports';
  if (def.permissions.user_management?.includes('view')) return 'users';
  if (def.permissions.settings?.includes('view')) return 'settings';
  return 'profile';
}
