/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export const LOGIN_ID_PATTERN = /^[a-z0-9._-]{3,64}$/;
export const INTERNAL_STAFF_AUTH_DOMAIN = 'staff.bhisesworkshop.local';

export function normalizeLoginId(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function isValidAssignedLoginId(raw: unknown): boolean {
  const normalized = normalizeLoginId(raw);
  return LOGIN_ID_PATTERN.test(normalized);
}

export function toInternalStaffAuthEmail(loginId: string): string {
  const normalized = normalizeLoginId(loginId);
  return `${normalized}@${INTERNAL_STAFF_AUTH_DOMAIN}`;
}

export function isInternalSyntheticAuthEmail(email: unknown): boolean {
  if (typeof email !== 'string') return false;
  return email.trim().toLowerCase().endsWith(`@${INTERNAL_STAFF_AUTH_DOMAIN}`);
}
