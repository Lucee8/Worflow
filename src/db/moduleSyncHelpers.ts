/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { User } from '../types';
import { isAdminRole, isOperatorRole } from '../components/cncHelpers';

export type FirestoreSyncScopeKey =
  | 'users'
  | 'users_operator'
  | 'customers'
  | 'orders'
  | 'statusLogs'
  | 'materials'
  | 'payments'
  | 'crmCustomers'
  | 'crmQuotations'
  | 'crmFollowUps'
  | 'crmPayments'
  | 'crmNotes'
  | 'crmAttachments'
  | 'crmTimelineEvents'
  | 'auditLogs'
  | 'cncJobs'
  | 'cncJobs_operator'
  | 'cncTools';

const TAB_ADDITIONAL_COLLECTIONS: Record<string, FirestoreSyncScopeKey[]> = {
  dashboard: ['payments', 'crmQuotations', 'crmPayments'],
  crm: [
    'crmCustomers',
    'crmQuotations',
    'crmFollowUps',
    'crmPayments',
    'crmNotes',
    'crmAttachments',
    'crmTimelineEvents',
    'payments',
    'statusLogs',
    'auditLogs',
  ],
  orders: ['payments', 'statusLogs', 'crmQuotations', 'crmCustomers', 'crmPayments'],
  order_details: ['payments', 'statusLogs', 'crmQuotations', 'crmCustomers', 'crmPayments'],
  customers: ['payments', 'crmCustomers', 'crmQuotations', 'crmPayments'],
  cnc_workshop: ['cncJobs', 'cncTools', 'statusLogs'],
  create_order: ['crmQuotations'],
  detail_order_form: ['payments', 'crmQuotations', 'crmCustomers', 'crmAttachments'],
  users: ['auditLogs'],
  'carpenter-reports': ['statusLogs', 'payments'],
  calendar: [],
  wood_management: [],
  mrp: [],
  hardware: [],
  settings: [],
  my_orders: ['statusLogs'],
  profile: ['statusLogs'],
};

/**
 * Returns the minimal deduplicated set of Firestore collection listeners required
 * for the authenticated user's role and currently active module tab.
 */
export function getRequiredSyncCollections(
  user: Pick<User, 'id' | 'role'> | null | undefined,
  activeTab: string
): FirestoreSyncScopeKey[] {
  if (!user) return [];

  if (isOperatorRole(user.role)) {
    return ['users_operator', 'cncJobs_operator', 'cncTools'];
  }

  const normalizedRole = String(user.role || '').trim().toLowerCase().replace(/[\s-]+/g, '_');

  if (['carpenter', 'polish_person', 'qc_staff'].includes(normalizedRole)) {
    return ['users', 'orders', 'customers', 'statusLogs'];
  }

  if (normalizedRole === 'wood_tab_manager') {
    return ['users', 'orders', 'customers'];
  }

  const canReadAuditLogs = isAdminRole(user.role);
  const keys = new Set<FirestoreSyncScopeKey>(['users', 'orders', 'customers']);
  const extras = TAB_ADDITIONAL_COLLECTIONS[activeTab] || [];
  for (const key of extras) {
    if (key === 'auditLogs' && !canReadAuditLogs) continue;
    keys.add(key);
  }
  return Array.from(keys);
}

/**
 * Computes which active collection subscriptions should be detached and which new ones
 * should be started when transitioning between roles or tabs.
 */
export function diffSyncCollections(
  currentKeys: Iterable<FirestoreSyncScopeKey>,
  nextKeys: Iterable<FirestoreSyncScopeKey>
): {
  toRemove: FirestoreSyncScopeKey[];
  toAdd: FirestoreSyncScopeKey[];
} {
  const currentSet = new Set(currentKeys);
  const nextSet = new Set(nextKeys);

  const toRemove: FirestoreSyncScopeKey[] = [];
  const toAdd: FirestoreSyncScopeKey[] = [];

  for (const key of currentSet) {
    if (!nextSet.has(key)) {
      toRemove.push(key);
    }
  }
  for (const key of nextSet) {
    if (!currentSet.has(key)) {
      toAdd.push(key);
    }
  }

  return { toRemove, toAdd };
}
