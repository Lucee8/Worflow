/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { User } from '../types';

export const LOGIN_ID_PATTERN = /^[a-z0-9._-]{3,64}$/;
export const INTERNAL_STAFF_AUTH_DOMAIN = 'staff.bhisesworkshop.local';

export function normalizeLoginId(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function isValidAssignedLoginId(raw: unknown): boolean {
  const normalized = normalizeLoginId(raw);
  return LOGIN_ID_PATTERN.test(normalized);
}

export function validateAssignedLoginId(raw: unknown): string | null {
  const normalized = normalizeLoginId(raw);
  if (!normalized) {
    return 'Login ID is required.';
  }
  if (normalized.length < 3 || normalized.length > 64) {
    return 'Login ID must be between 3 and 64 characters.';
  }
  if (!LOGIN_ID_PATTERN.test(normalized)) {
    return 'Login ID may only contain letters, numbers, dots (.), underscores (_), and hyphens (-).';
  }
  return null;
}

export function toInternalStaffAuthEmail(loginId: string): string {
  const normalized = normalizeLoginId(loginId);
  return `${normalized}@${INTERNAL_STAFF_AUTH_DOMAIN}`;
}

export function isInternalSyntheticAuthEmail(email: unknown): boolean {
  if (typeof email !== 'string') return false;
  return email.trim().toLowerCase().endsWith(`@${INTERNAL_STAFF_AUTH_DOMAIN}`);
}

export function getDisplayLoginId(user: Partial<User> | null | undefined): string {
  if (!user) return '';
  const explicit = typeof user.login_id === 'string' ? user.login_id.trim() : '';
  if (explicit) return explicit;
  const normalized = typeof user.login_id_normalized === 'string' ? user.login_id_normalized.trim() : '';
  return normalized;
}

export function getDisplayContactEmail(user: Partial<User> | null | undefined): string {
  if (!user || typeof user.email !== 'string') return '';
  const clean = user.email.trim();
  if (!clean || isInternalSyntheticAuthEmail(clean) || clean.toLowerCase().endsWith('@example.com')) {
    return '';
  }
  return clean;
}

export function suggestLoginIdFromUser(user: Partial<User> | null | undefined): string {
  if (!user) return '';
  const existing = getDisplayLoginId(user);
  if (existing) return existing;

  const emailLocal =
    typeof user.email === 'string' && user.email.includes('@')
      ? user.email.split('@')[0]
      : '';
  const rawCandidate = (emailLocal || user.name || user.id || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64);

  if (rawCandidate.length >= 3) return rawCandidate;
  const idFallback = (user.id || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '_').slice(0, 64);
  return idFallback.length >= 3 ? idFallback : '';
}
