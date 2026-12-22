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

export interface RoleDefinitionRecord {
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
}

export interface RoleAssignedUserSummary {
  id: string;
  name: string;
  loginId?: string;
  status: string;
  department?: string;
}

export interface RoleWithUsersRecord extends RoleDefinitionRecord {
  assignedUserCount: number;
  activeUserCount: number;
  assignedUsers: RoleAssignedUserSummary[];
}

export interface PermissionCatalogRecord {
  id: string;
  module: RbacModule;
  action: RbacAction;
  label: string;
}

export interface UserRoleAssignmentRecord {
  userId: string;
  roleId: string;
  roleName: string;
  previousRoleId?: string;
  department?: string;
  assignedAt: string;
  assignedBy: string;
  assignedByRole: string;
  version: number;
}

export type ServerRbacErrorCode =
  | 'unauthenticated'
  | 'permission-denied'
  | 'invalid-argument'
  | 'already-exists'
  | 'failed-precondition'
  | 'not-found'
  | 'internal';

export class ServerRbacError extends Error {
  public readonly code: ServerRbacErrorCode;
  constructor(code: ServerRbacErrorCode, message: string) {
    super(message);
    this.name = 'ServerRbacError';
    this.code = code;
  }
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

const ALL_ACTIONS: RbacAction[] = [...RBAC_ACTIONS];
const FULL_MATRIX: RbacPermissionMatrix = RBAC_MODULES.reduce((acc, mod) => {
  acc[mod] = [...ALL_ACTIONS];
  return acc;
}, {} as RbacPermissionMatrix);

export const BUILT_IN_ROLES: RoleDefinitionRecord[] = [
  {
    id: 'super_admin',
    name: 'Super Admin',
    slug: 'super_admin',
    description: 'Unrestricted system owner and administrator authority. Protected from removal.',
    permissions: FULL_MATRIX,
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
      if (mod === 'role_management') {
        acc[mod] = ['view', 'create', 'edit', 'assign'];
      } else {
        acc[mod] = [...ALL_ACTIONS];
      }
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

export const BUILT_IN_ROLE_MAP = new Map<string, RoleDefinitionRecord>(
  BUILT_IN_ROLES.map((r) => [r.id, r])
);

export function buildPermissionCatalog(): PermissionCatalogRecord[] {
  const out: PermissionCatalogRecord[] = [];
  for (const module of RBAC_MODULES) {
    for (const action of RBAC_ACTIONS) {
      out.push({
        id: `${module}.${action}`,
        module,
        action,
        label: `${RBAC_MODULE_LABELS[module]} — ${action.charAt(0).toUpperCase() + action.slice(1)}`,
      });
    }
  }
  return out;
}

export function normalizeRoleSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

export function sanitizePermissionMatrix(raw: unknown): RbacPermissionMatrix {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowedModules = new Set<string>(RBAC_MODULES);
  const allowedActions = new Set<string>(RBAC_ACTIONS);
  const clean: RbacPermissionMatrix = {};

  for (const [rawMod, rawActions] of Object.entries(raw as Record<string, unknown>)) {
    const mod = rawMod.trim().toLowerCase();
    if (!allowedModules.has(mod) || !Array.isArray(rawActions)) continue;
    const validActions = Array.from(
      new Set(
        rawActions
          .map((a) => (typeof a === 'string' ? a.trim().toLowerCase() : ''))
          .filter((a): a is RbacAction => allowedActions.has(a))
      )
    );
    if (validActions.length > 0) {
      clean[mod as RbacModule] = validActions;
    }
  }
  return clean;
}
