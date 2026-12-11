/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { CRMCustomer } from '../types';
import {
  DateRangePreset,
  getDateFilterBounds,
  getKolkataDateParts,
  isDateInBounds,
  parseDateTimestampMs,
} from './DateRangeFilter';

export interface CustomerDirectoryMetaLike {
  isPreConversion: boolean;
  isHotLead: boolean;
  hasSentQuote: boolean;
  sentQuotesVolume: number;
  isClosedWon: boolean;
  isClosedLost: boolean;
  isRepeat: boolean;
  isVip: boolean;
  lastActivityMs: number;
}

export interface CustomerDirectoryMetrics {
  totalCustomers: number;
  totalDeltaPct: number;
  newThisMonth: number;
  newLastMonth: number;
  monthlyDeltaPct: number;
  activeLeads: number;
  hotPipeline: number;
  quotesSentCustomers: number;
  quotesSentVolume: number;
  closedWonCustomers: number;
  conversionRatePct: number;
  repeatCustomers: number;
  repeatRatePct: string;
  vipCustomers: number;
  closedLostCustomers: number;
  latestSyncMs: number;
}

export type CustomerDirectoryFilter =
  | 'all'
  | 'new_this_month'
  | 'active_leads'
  | 'quotes_sent'
  | 'closed_won'
  | 'closed_lost'
  | 'repeat';

export const CUSTOMER_DIRECTORY_FILTER_LABELS: Record<
  Exclude<CustomerDirectoryFilter, 'all'>,
  string
> = {
  new_this_month: 'New This Month',
  active_leads: 'Active Leads',
  quotes_sent: 'Quotes Sent',
  closed_won: 'Closed Won',
  closed_lost: 'Closed Lost',
  repeat: 'Repeat Customers',
};

/**
 * Reads customer creation timestamp safely from either `created_at` or `createdAt`
 * without mutating records or fabricating missing dates.
 */
export function getCustomerCreatedAt(cust: CRMCustomer | null | undefined): unknown {
  if (!cust) return undefined;
  const primary = cust.created_at;
  if (typeof primary === 'string') {
    if (primary.trim() !== '') return primary;
  } else if (primary !== null && primary !== undefined) {
    return primary;
  }
  return (cust as unknown as { createdAt?: unknown }).createdAt;
}

/**
 * Checks whether the customer was created during the current Asia/Kolkata calendar month.
 */
export function isCustomerCreatedInCurrentMonth(
  cust: CRMCustomer,
  now: Date = new Date()
): boolean {
  const createdMs = parseDateTimestampMs(getCustomerCreatedAt(cust));
  if (createdMs === null || createdMs <= 0) return false;
  const { year: currYear, month: currMonth } = getKolkataDateParts(now);
  const { year: cy, month: cm } = getKolkataDateParts(new Date(createdMs));
  return cy === currYear && cm === currMonth;
}

/**
 * Shared predicate used by both the Customers tab category buttons and clickable statistics cards.
 */
export function matchesCustomerDirectoryFilter(
  cust: CRMCustomer,
  meta: CustomerDirectoryMetaLike,
  filter: CustomerDirectoryFilter,
  now: Date = new Date()
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'new_this_month':
      return isCustomerCreatedInCurrentMonth(cust, now);
    case 'active_leads':
      return meta.isPreConversion;
    case 'quotes_sent':
      return meta.hasSentQuote;
    case 'closed_won':
      return meta.isClosedWon;
    case 'closed_lost':
      return meta.isClosedLost;
    case 'repeat':
      return meta.isRepeat;
    default:
      return true;
  }
}

/**
 * Filters CRM customers by their creation timestamp using Asia/Kolkata calendar bounds.
 */
export function filterCustomersByDateRange<T extends CRMCustomer>(
  customers: T[],
  preset: DateRangePreset,
  customStart?: string,
  customEnd?: string,
  now: Date = new Date()
): T[] {
  if (preset === 'all') return customers;
  const { startMs, endMs } = getDateFilterBounds(preset, customStart, customEnd, now);
  if (startMs === null && endMs === null) return customers;
  return customers.filter((cust) => isDateInBounds(getCustomerCreatedAt(cust), startMs, endMs));
}

/**
 * Computes Customers tab statistics cards & category counts:
 * - Dynamic metrics (Total Customers, Active Leads, Quotes Sent, Closed Won,
 *   Repeat Customers, VIP Clients, Closed Lost) use `dateScopedCustomers`.
 * - Calendar-month comparison metrics (New This Month vs Last Month) preserve
 *   their existing calendar-month meaning across `allUniqueCustomers` in Asia/Kolkata.
 */
export function computeCustomerDirectoryMetrics(
  allUniqueCustomers: CRMCustomer[],
  dateScopedCustomers: CRMCustomer[],
  customerMetaMap: Map<string, CustomerDirectoryMetaLike>,
  now: Date = new Date()
): CustomerDirectoryMetrics {
  const { year: currYear, month: currMonth } = getKolkataDateParts(now);
  const prevMonth = currMonth === 1 ? 12 : currMonth - 1;
  const prevYear = currMonth === 1 ? currYear - 1 : currYear;

  let newThisMonth = 0;
  let newLastMonth = 0;
  let beforeThisMonth = 0;

  for (const cust of allUniqueCustomers) {
    const createdMs = parseDateTimestampMs(getCustomerCreatedAt(cust));
    if (createdMs !== null && createdMs > 0) {
      const { year: cy, month: cm } = getKolkataDateParts(new Date(createdMs));
      if (cy === currYear && cm === currMonth) {
        newThisMonth += 1;
      } else {
        beforeThisMonth += 1;
        if (cy === prevYear && cm === prevMonth) {
          newLastMonth += 1;
        }
      }
    }
  }

  const totalCustomersCount = dateScopedCustomers.length;
  let activeLeads = 0;
  let hotPipeline = 0;
  let quotesSentCustomers = 0;
  let quotesSentVolume = 0;
  let closedWonCustomers = 0;
  let closedLostCustomers = 0;
  let repeatCustomers = 0;
  let vipCustomers = 0;
  let latestSyncMs = 0;

  for (const cust of dateScopedCustomers) {
    const meta = customerMetaMap.get(cust.id);
    if (!meta) continue;

    if (meta.lastActivityMs > latestSyncMs) {
      latestSyncMs = meta.lastActivityMs;
    }

    if (meta.isPreConversion) activeLeads += 1;
    if (meta.isHotLead) hotPipeline += 1;
    if (meta.hasSentQuote) {
      quotesSentCustomers += 1;
      quotesSentVolume += meta.sentQuotesVolume;
    }
    if (meta.isClosedWon) closedWonCustomers += 1;
    if (meta.isClosedLost) closedLostCustomers += 1;
    if (meta.isRepeat) repeatCustomers += 1;
    if (meta.isVip) vipCustomers += 1;
  }

  const totalDeltaPct =
    beforeThisMonth > 0
      ? Math.round((newThisMonth / beforeThisMonth) * 1000) / 10
      : newThisMonth > 0
      ? 100
      : 0;

  const monthlyDeltaPct =
    newLastMonth > 0
      ? Math.round(((newThisMonth - newLastMonth) / newLastMonth) * 1000) / 10
      : newThisMonth > 0
      ? 100
      : 0;

  const conversionRatePct =
    totalCustomersCount > 0 ? Math.round((closedWonCustomers / totalCustomersCount) * 100) : 0;

  const repeatRatePct =
    totalCustomersCount > 0 ? ((repeatCustomers / totalCustomersCount) * 100).toFixed(1) : '0.0';

  return {
    totalCustomers: totalCustomersCount,
    totalDeltaPct,
    newThisMonth,
    newLastMonth,
    monthlyDeltaPct,
    activeLeads,
    hotPipeline,
    quotesSentCustomers,
    quotesSentVolume,
    closedWonCustomers,
    conversionRatePct,
    repeatCustomers,
    repeatRatePct,
    vipCustomers,
    closedLostCustomers,
    latestSyncMs,
  };
}
