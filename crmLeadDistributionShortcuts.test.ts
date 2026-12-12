/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { CRMCustomer } from './src/types';
import { filterCustomersByDateRange } from './src/components/crmCustomerDateFilter';
import {
  AdvancedCustomerMetaLike,
  areAdvancedFiltersEqual,
  classifyLeadStage,
  clearSingleAdvancedFilter,
  computeLeadStageDistribution,
  countActiveAdvancedFilters,
  CustomerAdvancedFilterValues,
  CustomerFilterShortcut,
  DEFAULT_CUSTOMER_ADVANCED_FILTERS,
  getActiveAdvancedFilterChips,
  getCustomerFilterShortcutsStorageKey,
  loadCustomerFilterShortcuts,
  matchesAdvancedCustomerFilters,
  saveCustomerFilterShortcuts,
  VISIBLE_LEAD_STAGE_DEFS,
} from './src/components/crmLeadStageHelpers';

function makeCustomer(overrides: Partial<CRMCustomer> = {}): CRMCustomer {
  return {
    id: 'CUST-1',
    name: 'Test Lead',
    phone: '9876543210',
    source: 'Walkin',
    status: 'New Inquiry',
    created_at: '2026-04-10T10:00:00.000Z',
    created_by: 'user_test_1',
    preferredContactMethod: 'WhatsApp',
    ...overrides,
  };
}

function makeMeta(overrides: Partial<AdvancedCustomerMetaLike> = {}): AdvancedCustomerMetaLike {
  return {
    journeyStatus: 'New Inquiry',
    isPreConversion: true,
    isHotLead: false,
    hasSentQuote: false,
    sentQuotesVolume: 0,
    isClosedWon: false,
    isClosedLost: false,
    isRepeat: false,
    isVip: false,
    lastActivityMs: 0,
    orderCount: 0,
    hasPendingPayment: false,
    hasAnyPayment: false,
    hasPendingFollowUp: false,
    hasOverdueOrTodayFollowUp: false,
    hasCompletedFollowUp: false,
    followUpCount: 0,
    ...overrides,
  };
}

test('Lead Stage Distribution displays only 6 stages and does not merge Contacted or Qualified into New Lead', () => {
  assert.deepEqual(
    VISIBLE_LEAD_STAGE_DEFS.map((d) => d.key),
    ['New Lead', 'Quote Sent', 'Closed Won', 'In Production', 'Delivered', 'Disqualified']
  );

  const sampleCustomers = [
    { id: 'c1', status: 'New Inquiry' },
    { id: 'c2', status: 'New Lead' },
    { id: 'c3', status: 'Quotation Pending' }, // Contacted -> excluded
    { id: 'c4', status: 'Contacted' }, // Contacted -> excluded
    { id: 'c5', status: 'Follow-up' }, // Qualified -> excluded
    { id: 'c6', status: 'Qualified' }, // Qualified -> excluded
    { id: 'c7', status: 'Quotation Sent' },
    { id: 'c8', status: 'Order Confirmed' },
    { id: 'c9', status: 'In Production' },
    { id: 'c10', status: 'Delivered' },
    { id: 'c11', status: 'Deal Lost' },
    { id: 'c12', status: 'Custom Unknown Stage' }, // Other -> excluded, NOT New Lead
  ];

  const dist = computeLeadStageDistribution(sampleCustomers, (c) => c.status);

  assert.equal(dist.items.length, 6);
  assert.equal(dist.counts['New Lead'], 2);
  assert.equal(dist.counts['Quote Sent'], 1);
  assert.equal(dist.counts['Closed Won'], 1);
  assert.equal(dist.counts['In Production'], 1);
  assert.equal(dist.counts['Delivered'], 1);
  assert.equal(dist.counts['Disqualified'], 1);

  assert.equal(dist.excludedCounts.Contacted, 2);
  assert.equal(dist.excludedCounts.Qualified, 2);
  assert.equal(dist.excludedCounts.Other, 1);

  assert.equal(dist.visibleTotal, 7);
  assert.equal(dist.excludedTotal, 5);
  assert.equal(dist.totalLeads, 12);
  assert.equal(dist.visibleTotal + dist.excludedTotal, dist.totalLeads);
});

test('Stage filtering matches chart distribution counts identically under preserved date range', () => {
  const now = new Date('2026-04-15T12:00:00.000Z');
  const customers: CRMCustomer[] = [
    makeCustomer({ id: 'C-1', status: 'New Inquiry', created_at: '2026-04-02T09:00:00.000Z' }),
    makeCustomer({ id: 'C-2', status: 'Quotation Sent', created_at: '2026-04-08T09:00:00.000Z' }),
    makeCustomer({ id: 'C-3', status: 'Order Confirmed', created_at: '2026-04-12T09:00:00.000Z' }),
    makeCustomer({ id: 'C-4', status: 'Quotation Pending', created_at: '2026-04-14T09:00:00.000Z' }),
    makeCustomer({ id: 'C-5', status: 'Quotation Sent', created_at: '2026-03-10T09:00:00.000Z' }),
  ];

  const scoped = filterCustomersByDateRange(customers, 'currentmonth', '', '', now);
  assert.deepEqual(
    scoped.map((c) => c.id),
    ['C-1', 'C-2', 'C-3', 'C-4']
  );

  const dist = computeLeadStageDistribution(scoped, (c) => c.status || 'New Inquiry');
  assert.equal(dist.counts['Quote Sent'], 1);
  assert.equal(dist.excludedCounts.Contacted, 1);

  const quoteSentMatched = scoped.filter(
    (c) => classifyLeadStage(c.status || 'New Inquiry') === 'Quote Sent'
  );
  assert.equal(quoteSentMatched.length, dist.counts['Quote Sent']);
  assert.deepEqual(
    quoteSentMatched.map((c) => c.id),
    ['C-2']
  );
});

test('matchesAdvancedCustomerFilters enforces all 11 filters and AND combinations', () => {
  const now = new Date('2026-04-15T12:00:00.000Z');
  const vipPuneCustomer = makeCustomer({
    id: 'C-VIP',
    name: 'Aarav Kulkarni',
    source: 'IndiaMART',
    city: 'Pune',
    budget: 220000,
    productRequirement: 'Teakwood King Bed & Wardrobe',
    preferredContactMethod: 'Phone',
    created_at: '2026-04-12T09:00:00.000Z',
  });
  const vipMeta = makeMeta({
    journeyStatus: 'Quotation Sent',
    isVip: true,
    isRepeat: true,
    orderCount: 2,
    hasPendingPayment: true,
    hasAnyPayment: true,
    hasPendingFollowUp: true,
    hasOverdueOrTodayFollowUp: true,
    followUpCount: 1,
  });

  const nonMatchingCustomer = makeCustomer({
    id: 'C-OTHER',
    source: 'Walkin',
    city: 'Mumbai',
    budget: 40000,
    productRequirement: 'Coffee Table',
    preferredContactMethod: 'WhatsApp',
    created_at: '2026-02-01T09:00:00.000Z',
  });
  const nonMatchingMeta = makeMeta({
    journeyStatus: 'New Inquiry',
    orderCount: 0,
    hasPendingPayment: false,
    hasAnyPayment: false,
  });

  const combinedFilters: CustomerAdvancedFilterValues = {
    journeyStatus: 'Quotation Sent',
    customerType: 'vip',
    paymentStatus: 'pending_payment',
    source: 'indiamart',
    city: 'pune',
    budgetRange: '150k_300k',
    regDatePreset: '7days',
    regStartDate: '',
    regEndDate: '',
    productReq: 'Wardrobe',
    orderCount: '2_plus',
    contactMethod: 'Phone',
    followUpStatus: 'overdue_today',
  };

  assert.equal(countActiveAdvancedFilters(combinedFilters), 11);
  assert.equal(
    matchesAdvancedCustomerFilters(vipPuneCustomer, vipMeta, combinedFilters, now),
    true
  );
  assert.equal(
    matchesAdvancedCustomerFilters(nonMatchingCustomer, nonMatchingMeta, combinedFilters, now),
    false
  );

  // Breaking any single filter fails AND check
  assert.equal(
    matchesAdvancedCustomerFilters(
      vipPuneCustomer,
      vipMeta,
      { ...combinedFilters, city: 'Nashik' },
      now
    ),
    false
  );
});

test('Active filter chips reflect every set filter and support individual removal', () => {
  const filters: CustomerAdvancedFilterValues = {
    ...DEFAULT_CUSTOMER_ADVANCED_FILTERS,
    city: 'Pune',
    budgetRange: 'above_300k',
    productReq: 'Mandir',
    regDatePreset: 'custom',
    regStartDate: '2026-04-01',
    regEndDate: '2026-04-15',
  };

  const chips = getActiveAdvancedFilterChips(filters);
  assert.equal(chips.length, 4);
  assert.deepEqual(
    chips.map((c) => c.field),
    ['city', 'budgetRange', 'regDatePreset', 'productReq']
  );

  const afterRemoveCity = clearSingleAdvancedFilter(filters, 'city');
  assert.equal(afterRemoveCity.city, 'all');
  assert.equal(afterRemoveCity.budgetRange, 'above_300k');

  const afterRemoveDate = clearSingleAdvancedFilter(afterRemoveCity, 'regDatePreset');
  assert.equal(afterRemoveDate.regDatePreset, 'all');
  assert.equal(afterRemoveDate.regStartDate, '');
  assert.equal(afterRemoveDate.regEndDate, '');
  assert.equal(areAdvancedFiltersEqual(afterRemoveDate, filters), false);
});

test('Custom filter shortcuts persist, update, delete, and isolate by user in localStorage', () => {
  const memoryStore = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => memoryStore.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memoryStore.set(k, v);
    },
  };

  const shortcutA: CustomerFilterShortcut = {
    id: 'sc_1',
    name: 'Pune Pending Payments',
    filters: {
      ...DEFAULT_CUSTOMER_ADVANCED_FILTERS,
      city: 'Pune',
      paymentStatus: 'pending_payment',
    },
    createdAt: '2026-04-15T10:00:00.000Z',
    updatedAt: '2026-04-15T10:00:00.000Z',
  };

  const saved = saveCustomerFilterShortcuts('user_mgr_1', [shortcutA], mockStorage);
  assert.equal(saved, true);

  // Scoped to user_mgr_1
  const loadedMgr = loadCustomerFilterShortcuts('user_mgr_1', mockStorage);
  assert.equal(loadedMgr.length, 1);
  assert.equal(loadedMgr[0].name, 'Pune Pending Payments');
  assert.equal(loadedMgr[0].filters.city, 'Pune');
  assert.equal(loadedMgr[0].filters.paymentStatus, 'pending_payment');

  const loadedOtherUser = loadCustomerFilterShortcuts('user_admin_2', mockStorage);
  assert.equal(loadedOtherUser.length, 0);

  // Update shortcut
  const updatedList = loadedMgr.map((s) =>
    s.id === 'sc_1'
      ? {
          ...s,
          name: 'Pune VIP Pending',
          filters: { ...s.filters, customerType: 'vip' },
        }
      : s
  );
  saveCustomerFilterShortcuts('user_mgr_1', updatedList, mockStorage);
  const reloaded = loadCustomerFilterShortcuts('user_mgr_1', mockStorage);
  assert.equal(reloaded[0].name, 'Pune VIP Pending');
  assert.equal(reloaded[0].filters.customerType, 'vip');

  // Delete shortcut
  saveCustomerFilterShortcuts('user_mgr_1', [], mockStorage);
  assert.equal(loadCustomerFilterShortcuts('user_mgr_1', mockStorage).length, 0);

  // Corrupt JSON resilience
  mockStorage.setItem(getCustomerFilterShortcutsStorageKey('user_mgr_1'), '{broken-json');
  assert.deepEqual(loadCustomerFilterShortcuts('user_mgr_1', mockStorage), []);
});
