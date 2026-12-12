/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { CRMCustomer } from '../types';
import {
  DateRangePreset,
  getDateFilterBounds,
  isDateInBounds,
} from './DateRangeFilter';
import {
  CustomerDirectoryMetaLike,
  getCustomerCreatedAt,
} from './crmCustomerDateFilter';

export type VisibleLeadStageKey =
  | 'New Lead'
  | 'Quote Sent'
  | 'Closed Won'
  | 'In Production'
  | 'Delivered'
  | 'Disqualified';

export type ExcludedLeadStageKey = 'Contacted' | 'Qualified' | 'Other';

export type ClassifiedLeadStage = VisibleLeadStageKey | ExcludedLeadStageKey;

export interface VisibleLeadStageDefinition {
  key: VisibleLeadStageKey;
  label: string;
  color: string;
  aliases: readonly string[];
  badgeClass: string;
  inactiveBadgeClass: string;
  dotClass: string;
}

export const VISIBLE_LEAD_STAGE_DEFS: readonly VisibleLeadStageDefinition[] = [
  {
    key: 'New Lead',
    label: 'New Lead',
    color: '#1A110A',
    aliases: ['New Inquiry', 'New Lead'],
    badgeClass: 'bg-white/20 text-white',
    inactiveBadgeClass: 'bg-stone-100 text-stone-700',
    dotClass: 'bg-[#1A110A]',
  },
  {
    key: 'Quote Sent',
    label: 'Quote Sent',
    color: '#EA7300',
    aliases: ['Quotation Sent', 'Quote Sent'],
    badgeClass: 'bg-white/20 text-white',
    inactiveBadgeClass: 'bg-orange-50 text-[#c95f00] border border-orange-200/80',
    dotClass: 'bg-[#EA7300]',
  },
  {
    key: 'Closed Won',
    label: 'Closed Won',
    color: '#D97706',
    aliases: ['Order Confirmed', 'Closed Won'],
    badgeClass: 'bg-white/20 text-white',
    inactiveBadgeClass: 'bg-amber-50 text-amber-800 border border-amber-200/80',
    dotClass: 'bg-[#D97706]',
  },
  {
    key: 'In Production',
    label: 'In Production',
    color: '#6D4025',
    aliases: ['In Production'],
    badgeClass: 'bg-white/20 text-white',
    inactiveBadgeClass: 'bg-[#f4ece6] text-[#593622] border border-[#d6c2b4]',
    dotClass: 'bg-[#6D4025]',
  },
  {
    key: 'Delivered',
    label: 'Delivered',
    color: '#F2B233',
    aliases: ['Delivered'],
    badgeClass: 'bg-white/20 text-white',
    inactiveBadgeClass: 'bg-yellow-50 text-amber-900 border border-yellow-200/90',
    dotClass: 'bg-[#F2B233]',
  },
  {
    key: 'Disqualified',
    label: 'Disqualified',
    color: '#6B7280',
    aliases: ['Disqualified', 'Cancelled', 'Deal Lost'],
    badgeClass: 'bg-white/20 text-white',
    inactiveBadgeClass: 'bg-stone-100 text-stone-600 border border-stone-200',
    dotClass: 'bg-[#6B7280]',
  },
] as const;

export const EXCLUDED_LEAD_STAGE_DEFS: ReadonlyArray<{
  key: 'Contacted' | 'Qualified';
  label: string;
  aliases: readonly string[];
}> = [
  {
    key: 'Contacted',
    label: 'Contacted',
    aliases: ['Quotation Pending', 'Contacted'],
  },
  {
    key: 'Qualified',
    label: 'Qualified',
    aliases: ['Follow-up', 'Qualified'],
  },
];

export const VISIBLE_LEAD_STAGE_KEYS: readonly VisibleLeadStageKey[] =
  VISIBLE_LEAD_STAGE_DEFS.map((d) => d.key);

export function isVisibleLeadStageKey(value: unknown): value is VisibleLeadStageKey {
  return (
    typeof value === 'string' &&
    VISIBLE_LEAD_STAGE_DEFS.some((def) => def.key === value)
  );
}

/**
 * Classifies a customer status from `getCustomerStatus()` into either one of the
 * 6 visible stages or one of the excluded stages (`Contacted`, `Qualified`, `Other`)
 * without silently merging excluded stages into `New Lead`.
 */
export function classifyLeadStage(status: string): ClassifiedLeadStage {
  const normalized = (status || '').trim();
  if (!normalized) return 'New Lead';

  for (const def of VISIBLE_LEAD_STAGE_DEFS) {
    if (def.aliases.includes(normalized)) {
      return def.key;
    }
  }
  for (const def of EXCLUDED_LEAD_STAGE_DEFS) {
    if (def.aliases.includes(normalized)) {
      return def.key;
    }
  }
  return 'Other';
}

export interface LeadStageDistributionItem {
  key: VisibleLeadStageKey;
  name: string;
  value: number;
  color: string;
}

export interface LeadStageDistributionResult {
  items: LeadStageDistributionItem[];
  counts: Record<VisibleLeadStageKey, number>;
  excludedCounts: Record<ExcludedLeadStageKey, number>;
  visibleTotal: number;
  excludedTotal: number;
  totalLeads: number;
}

export function computeLeadStageDistribution<T>(
  customers: readonly T[],
  getStatus: (cust: T) => string
): LeadStageDistributionResult {
  const counts: Record<VisibleLeadStageKey, number> = {
    'New Lead': 0,
    'Quote Sent': 0,
    'Closed Won': 0,
    'In Production': 0,
    Delivered: 0,
    Disqualified: 0,
  };

  const excludedCounts: Record<ExcludedLeadStageKey, number> = {
    Contacted: 0,
    Qualified: 0,
    Other: 0,
  };

  for (const cust of customers) {
    const stage = classifyLeadStage(getStatus(cust));
    if (isVisibleLeadStageKey(stage)) {
      counts[stage] += 1;
    } else {
      excludedCounts[stage] += 1;
    }
  }

  const items: LeadStageDistributionItem[] = VISIBLE_LEAD_STAGE_DEFS.map((def) => ({
    key: def.key,
    name: def.label,
    value: counts[def.key],
    color: def.color,
  }));

  const visibleTotal = items.reduce((sum, item) => sum + item.value, 0);
  const excludedTotal =
    excludedCounts.Contacted + excludedCounts.Qualified + excludedCounts.Other;

  return {
    items,
    counts,
    excludedCounts,
    visibleTotal,
    excludedTotal,
    totalLeads: customers.length,
  };
}

// ---------------------------------------------------------------------------
// Advanced 11 Customer Filters & Custom Filter Shortcuts
// ---------------------------------------------------------------------------

export interface CustomerAdvancedFilterValues {
  journeyStatus: string;
  customerType: string;
  paymentStatus: string;
  source: string;
  city: string;
  budgetRange: string;
  regDatePreset: string;
  regStartDate: string;
  regEndDate: string;
  productReq: string;
  orderCount: string;
  contactMethod: string;
  followUpStatus: string;
}

export const DEFAULT_CUSTOMER_ADVANCED_FILTERS: CustomerAdvancedFilterValues = {
  journeyStatus: 'all',
  customerType: 'all',
  paymentStatus: 'all',
  source: 'all',
  city: 'all',
  budgetRange: 'all',
  regDatePreset: 'all',
  regStartDate: '',
  regEndDate: '',
  productReq: '',
  orderCount: 'all',
  contactMethod: 'all',
  followUpStatus: 'all',
};

export interface FilterOptionDef {
  value: string;
  label: string;
}

export const JOURNEY_STATUS_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'All Journey Statuses' },
  { value: 'New Inquiry', label: 'New Inquiry' },
  { value: 'Quotation Pending', label: 'Quotation Pending' },
  { value: 'Quotation Sent', label: 'Quotation Sent' },
  { value: 'Follow-up', label: 'Follow-up' },
  { value: 'Order Confirmed', label: 'Order Confirmed' },
  { value: 'In Production', label: 'In Production' },
  { value: 'Delivered', label: 'Delivered' },
  { value: 'Disqualified', label: 'Disqualified / Lost' },
];

export const CUSTOMER_TYPE_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'All Customer Types' },
  { value: 'vip', label: 'VIP Clients (2+ Orders or Revenue > ₹2L)' },
  { value: 'repeat', label: 'Repeat Customers (> 1 Order)' },
  { value: 'single_order', label: 'Single Order Clients (1 Order)' },
  { value: 'lead_only', label: 'Prospect / Lead Only (0 Orders)' },
];

export const PAYMENT_STATUS_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'All Payment Statuses' },
  { value: 'pending_payment', label: 'Pending Payment (Balance Due > ₹0)' },
  { value: 'fully_paid', label: 'Fully Paid' },
  { value: 'no_payments', label: 'No Payments Recorded' },
];

export const BUDGET_RANGE_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'Any Budget' },
  { value: 'under_50k', label: 'Under ₹50,000' },
  { value: '50k_150k', label: '₹50,000 – ₹1,50,000' },
  { value: '150k_300k', label: '₹1,50,001 – ₹3,00,000' },
  { value: 'above_300k', label: 'Above ₹3,00,000' },
  { value: 'not_set', label: 'Budget Not Specified' },
];

export const REG_DATE_PRESET_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'All Time' },
  { value: 'today', label: 'Today' },
  { value: '7days', label: 'Last 7 Days' },
  { value: '30days', label: 'Last 30 Days' },
  { value: 'currentmonth', label: 'Current Month' },
  { value: 'custom', label: 'Custom Date Range' },
];

export const ORDER_COUNT_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'Any Count' },
  { value: '0', label: '0 Orders' },
  { value: '1', label: '1 Order' },
  { value: '2_plus', label: '2+ Orders' },
  { value: '3_plus', label: '3+ Orders' },
];

export const CONTACT_METHOD_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'All Methods' },
  { value: 'WhatsApp', label: 'WhatsApp' },
  { value: 'Phone', label: 'Phone' },
  { value: 'Email', label: 'Email' },
];

export const FOLLOWUP_STATUS_OPTIONS: readonly FilterOptionDef[] = [
  { value: 'all', label: 'All Follow-up Statuses' },
  { value: 'pending', label: 'Has Pending Follow-up' },
  { value: 'overdue_today', label: 'Due Today / Overdue' },
  { value: 'completed', label: 'Completed Only' },
  { value: 'none', label: 'No Follow-ups Logged' },
];

export interface AdvancedCustomerMetaLike extends CustomerDirectoryMetaLike {
  journeyStatus: string;
  orderCount: number;
  hasPendingPayment: boolean;
  hasAnyPayment: boolean;
  hasPendingFollowUp: boolean;
  hasOverdueOrTodayFollowUp: boolean;
  hasCompletedFollowUp: boolean;
  followUpCount: number;
}

/**
 * Single authoritative evaluation predicate for all 11 Filter Customers drawer criteria.
 * Shared across live customer directory filtering, stage counts, and saved filter shortcuts.
 */
export function matchesAdvancedCustomerFilters(
  cust: CRMCustomer,
  meta: AdvancedCustomerMetaLike,
  filters: CustomerAdvancedFilterValues,
  now: Date = new Date()
): boolean {
  // 1. Journey Status
  if (filters.journeyStatus !== 'all' && meta.journeyStatus !== filters.journeyStatus) {
    return false;
  }

  // 2. Customer Type & VIP Classification
  if (filters.customerType === 'vip' && !meta.isVip) return false;
  if (filters.customerType === 'repeat' && !meta.isRepeat) return false;
  if (filters.customerType === 'single_order' && meta.orderCount !== 1) return false;
  if (filters.customerType === 'lead_only' && meta.orderCount !== 0) return false;

  // 3. Payment Status
  if (filters.paymentStatus === 'pending_payment' && !meta.hasPendingPayment) return false;
  if (
    filters.paymentStatus === 'fully_paid' &&
    (!meta.hasAnyPayment || meta.hasPendingPayment)
  ) {
    return false;
  }
  if (filters.paymentStatus === 'no_payments' && meta.hasAnyPayment) return false;

  // 4. Source
  if (filters.source !== 'all') {
    const custSource = (cust.source || 'Walkin').trim().toLowerCase();
    if (custSource !== filters.source.toLowerCase()) return false;
  }

  // 5. City
  if (filters.city !== 'all') {
    const custCity = (cust.city || '').trim().toLowerCase();
    if (custCity !== filters.city.toLowerCase()) return false;
  }

  // 6. Budget Range
  if (filters.budgetRange !== 'all') {
    const b = Number(cust.budget) || 0;
    if (
      filters.budgetRange === 'not_set' &&
      cust.budget !== undefined &&
      cust.budget !== null &&
      b > 0
    ) {
      return false;
    }
    if (filters.budgetRange === 'under_50k' && (b <= 0 || b >= 50000)) return false;
    if (filters.budgetRange === '50k_150k' && (b < 50000 || b > 150000)) return false;
    if (filters.budgetRange === '150k_300k' && (b <= 150000 || b > 300000)) return false;
    if (filters.budgetRange === 'above_300k' && b <= 300000) return false;
  }

  // 7. Registration Date
  if (filters.regDatePreset !== 'all') {
    const regBounds = getDateFilterBounds(
      filters.regDatePreset as DateRangePreset,
      filters.regStartDate,
      filters.regEndDate,
      now
    );
    if (!isDateInBounds(getCustomerCreatedAt(cust), regBounds.startMs, regBounds.endMs)) {
      return false;
    }
  }

  // 8. Product Requirement
  const reqFilterLower = filters.productReq.trim().toLowerCase();
  if (reqFilterLower) {
    if (!(cust.productRequirement || '').toLowerCase().includes(reqFilterLower)) {
      return false;
    }
  }

  // 9. Order Count
  if (filters.orderCount === '0' && meta.orderCount !== 0) return false;
  if (filters.orderCount === '1' && meta.orderCount !== 1) return false;
  if (filters.orderCount === '2_plus' && meta.orderCount < 2) return false;
  if (filters.orderCount === '3_plus' && meta.orderCount < 3) return false;

  // 10. Preferred Contact Method
  if (filters.contactMethod !== 'all') {
    const pref = (cust.preferredContactMethod || 'WhatsApp').toLowerCase();
    if (pref !== filters.contactMethod.toLowerCase()) return false;
  }

  // 11. Follow-up Status
  if (filters.followUpStatus === 'pending' && !meta.hasPendingFollowUp) return false;
  if (filters.followUpStatus === 'overdue_today' && !meta.hasOverdueOrTodayFollowUp) {
    return false;
  }
  if (
    filters.followUpStatus === 'completed' &&
    (meta.hasPendingFollowUp || !meta.hasCompletedFollowUp)
  ) {
    return false;
  }
  if (filters.followUpStatus === 'none' && meta.followUpCount > 0) return false;

  return true;
}

export function countActiveAdvancedFilters(filters: CustomerAdvancedFilterValues): number {
  let count = 0;
  if (filters.journeyStatus !== 'all') count++;
  if (filters.customerType !== 'all') count++;
  if (filters.paymentStatus !== 'all') count++;
  if (filters.source !== 'all') count++;
  if (filters.city !== 'all') count++;
  if (filters.budgetRange !== 'all') count++;
  if (filters.regDatePreset !== 'all') count++;
  if (filters.productReq.trim() !== '') count++;
  if (filters.orderCount !== 'all') count++;
  if (filters.contactMethod !== 'all') count++;
  if (filters.followUpStatus !== 'all') count++;
  return count;
}

export function sanitizeAdvancedFilters(
  raw: Partial<CustomerAdvancedFilterValues> | null | undefined
): CustomerAdvancedFilterValues {
  const src = raw || {};
  return {
    journeyStatus:
      typeof src.journeyStatus === 'string' && src.journeyStatus.trim()
        ? src.journeyStatus
        : 'all',
    customerType:
      typeof src.customerType === 'string' && src.customerType.trim()
        ? src.customerType
        : 'all',
    paymentStatus:
      typeof src.paymentStatus === 'string' && src.paymentStatus.trim()
        ? src.paymentStatus
        : 'all',
    source: typeof src.source === 'string' && src.source.trim() ? src.source : 'all',
    city: typeof src.city === 'string' && src.city.trim() ? src.city : 'all',
    budgetRange:
      typeof src.budgetRange === 'string' && src.budgetRange.trim()
        ? src.budgetRange
        : 'all',
    regDatePreset:
      typeof src.regDatePreset === 'string' && src.regDatePreset.trim()
        ? src.regDatePreset
        : 'all',
    regStartDate: typeof src.regStartDate === 'string' ? src.regStartDate : '',
    regEndDate: typeof src.regEndDate === 'string' ? src.regEndDate : '',
    productReq: typeof src.productReq === 'string' ? src.productReq : '',
    orderCount:
      typeof src.orderCount === 'string' && src.orderCount.trim()
        ? src.orderCount
        : 'all',
    contactMethod:
      typeof src.contactMethod === 'string' && src.contactMethod.trim()
        ? src.contactMethod
        : 'all',
    followUpStatus:
      typeof src.followUpStatus === 'string' && src.followUpStatus.trim()
        ? src.followUpStatus
        : 'all',
  };
}

export function areAdvancedFiltersEqual(
  a: CustomerAdvancedFilterValues,
  b: CustomerAdvancedFilterValues
): boolean {
  return (
    a.journeyStatus === b.journeyStatus &&
    a.customerType === b.customerType &&
    a.paymentStatus === b.paymentStatus &&
    a.source === b.source &&
    a.city === b.city &&
    a.budgetRange === b.budgetRange &&
    a.regDatePreset === b.regDatePreset &&
    (a.regDatePreset !== 'custom' ||
      (a.regStartDate === b.regStartDate && a.regEndDate === b.regEndDate)) &&
    a.productReq.trim() === b.productReq.trim() &&
    a.orderCount === b.orderCount &&
    a.contactMethod === b.contactMethod &&
    a.followUpStatus === b.followUpStatus
  );
}

export interface ActiveAdvancedFilterChip {
  field: keyof CustomerAdvancedFilterValues;
  label: string;
}

const findOptionLabel = (
  options: readonly FilterOptionDef[],
  value: string,
  fallback: string
): string => options.find((opt) => opt.value === value)?.label || fallback;

export function getActiveAdvancedFilterChips(
  filters: CustomerAdvancedFilterValues
): ActiveAdvancedFilterChip[] {
  const chips: ActiveAdvancedFilterChip[] = [];
  if (filters.journeyStatus !== 'all') {
    chips.push({
      field: 'journeyStatus',
      label: `Status: ${findOptionLabel(JOURNEY_STATUS_OPTIONS, filters.journeyStatus, filters.journeyStatus)}`,
    });
  }
  if (filters.customerType !== 'all') {
    chips.push({
      field: 'customerType',
      label: `Type: ${filters.customerType.replace('_', ' ')}`,
    });
  }
  if (filters.paymentStatus !== 'all') {
    chips.push({
      field: 'paymentStatus',
      label: `Payment: ${filters.paymentStatus.replace('_', ' ')}`,
    });
  }
  if (filters.source !== 'all') {
    chips.push({ field: 'source', label: `Source: ${filters.source}` });
  }
  if (filters.city !== 'all') {
    chips.push({ field: 'city', label: `City: ${filters.city}` });
  }
  if (filters.budgetRange !== 'all') {
    chips.push({
      field: 'budgetRange',
      label: `Budget: ${findOptionLabel(BUDGET_RANGE_OPTIONS, filters.budgetRange, filters.budgetRange)}`,
    });
  }
  if (filters.regDatePreset !== 'all') {
    const regLabel =
      filters.regDatePreset === 'custom' && (filters.regStartDate || filters.regEndDate)
        ? `${filters.regStartDate || '...'} to ${filters.regEndDate || '...'}`
        : findOptionLabel(
            REG_DATE_PRESET_OPTIONS,
            filters.regDatePreset,
            filters.regDatePreset
          );
    chips.push({ field: 'regDatePreset', label: `Reg Date: ${regLabel}` });
  }
  if (filters.productReq.trim()) {
    chips.push({
      field: 'productReq',
      label: `Req: "${filters.productReq.trim()}"`,
    });
  }
  if (filters.orderCount !== 'all') {
    chips.push({
      field: 'orderCount',
      label: `Orders: ${findOptionLabel(ORDER_COUNT_OPTIONS, filters.orderCount, filters.orderCount)}`,
    });
  }
  if (filters.contactMethod !== 'all') {
    chips.push({ field: 'contactMethod', label: `Reach: ${filters.contactMethod}` });
  }
  if (filters.followUpStatus !== 'all') {
    chips.push({
      field: 'followUpStatus',
      label: `Follow-up: ${findOptionLabel(FOLLOWUP_STATUS_OPTIONS, filters.followUpStatus, filters.followUpStatus)}`,
    });
  }
  return chips;
}

export function clearSingleAdvancedFilter(
  filters: CustomerAdvancedFilterValues,
  field: keyof CustomerAdvancedFilterValues
): CustomerAdvancedFilterValues {
  if (field === 'regDatePreset' || field === 'regStartDate' || field === 'regEndDate') {
    return {
      ...filters,
      regDatePreset: 'all',
      regStartDate: '',
      regEndDate: '',
    };
  }
  if (field === 'productReq') {
    return { ...filters, productReq: '' };
  }
  return { ...filters, [field]: 'all' };
}

export interface CustomerFilterShortcut {
  id: string;
  name: string;
  filters: CustomerAdvancedFilterValues;
  createdAt: string;
  updatedAt: string;
}

const SHORTCUTS_STORAGE_PREFIX = 'orderflow_crm_filter_shortcuts_v1:';

export function getCustomerFilterShortcutsStorageKey(userId?: string): string {
  const safeId = (userId || 'default').trim() || 'default';
  return `${SHORTCUTS_STORAGE_PREFIX}${safeId}`;
}

export function loadCustomerFilterShortcuts(
  userId?: string,
  storage?: Pick<Storage, 'getItem'> | null
): CustomerFilterShortcut[] {
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
      ? window.localStorage
      : null;
  if (!targetStorage) return [];

  try {
    const raw = targetStorage.getItem(getCustomerFilterShortcutsStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).id === 'string' &&
          typeof (item as Record<string, unknown>).name === 'string' &&
          String((item as Record<string, unknown>).name).trim() !== ''
      )
      .map((item) => ({
        id: String(item.id),
        name: String(item.name).trim(),
        filters: sanitizeAdvancedFilters(
          item.filters as Partial<CustomerAdvancedFilterValues>
        ),
        createdAt:
          typeof item.createdAt === 'string'
            ? item.createdAt
            : new Date().toISOString(),
        updatedAt:
          typeof item.updatedAt === 'string'
            ? item.updatedAt
            : new Date().toISOString(),
      }));
  } catch {
    return [];
  }
}

export function saveCustomerFilterShortcuts(
  userId: string | undefined,
  shortcuts: CustomerFilterShortcut[],
  storage?: Pick<Storage, 'setItem'> | null
): boolean {
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
      ? window.localStorage
      : null;
  if (!targetStorage) return false;

  try {
    targetStorage.setItem(
      getCustomerFilterShortcutsStorageKey(userId),
      JSON.stringify(shortcuts)
    );
    return true;
  } catch {
    return false;
  }
}
