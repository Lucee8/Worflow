/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { httpsCallable } from 'firebase/functions';
import { functions } from './firebase';

export interface SetStaffLoginPasswordResponse {
  ok: true;
  userId: string;
  uid: string;
  email: string;
  action: 'updated_existing_uid' | 'created_new_uid';
  preservedGoogleProvider: boolean;
}

export async function setStaffLoginPasswordRemote(params: {
  userId: string;
  newPassword: string;
}): Promise<SetStaffLoginPasswordResponse> {
  const fn = httpsCallable<
    { userId: string; newPassword: string },
    SetStaffLoginPasswordResponse
  >(functions, 'setStaffLoginPassword');
  const res = await fn(params);
  return res.data;
}

/**
 * Translates Firebase Cloud Function / network errors from `setStaffLoginPassword`
 * into clear, user-friendly messages without exposing raw error codes, stack traces,
 * internal technical details, or passwords.
 */
export function formatStaffPasswordUpdateError(error: unknown): string {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/')
    ? rawCode.slice('functions/'.length)
    : rawCode;

  const rawMessage =
    error instanceof Error
      ? error.message.trim()
      : typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message.trim()
      : '';
  const lowerMessage = rawMessage.toLowerCase();

  if (code === 'unauthenticated') {
    return 'Your login session could not be verified. Please sign out, sign back in as an active Super Admin, and try again.';
  }

  if (code === 'permission-denied') {
    return 'Permission denied. Only an active Super Admin can assign or reset staff login passwords.';
  }

  if (code === 'invalid-argument') {
    if (lowerMessage.includes('password')) {
      return 'Invalid password. Enter 8 to 128 characters and avoid blank spaces.';
    }
    if (lowerMessage.includes('user id') || lowerMessage.includes('userid')) {
      return 'Invalid staff account selected. Please reopen this user and try again.';
    }
    return 'Invalid input provided. Please check the password (8 to 128 characters) and user details, then try again.';
  }

  if (code === 'failed-precondition') {
    if (lowerMessage.includes('@example.com') || lowerMessage.includes('placeholder')) {
      return 'Placeholder @example.com emails cannot be assigned a login password. Please update to a real email address first.';
    }
    if (lowerMessage.includes('email')) {
      return 'A valid email address is required on this staff profile before assigning a login password.';
    }
    return 'This account is not ready for password assignment. Please check the staff profile details and try again.';
  }

  if (code === 'not-found') {
    if (lowerMessage.includes('staff user')) {
      return 'This staff profile could not be found in the directory. Please refresh the page and try again.';
    }
    return 'The password update service is not deployed yet. Staff profile changes were saved, but the login password could not be updated until the Cloud Function is deployed.';
  }

  if (code === 'unimplemented') {
    return 'The password update service is not deployed yet. Staff profile changes were saved, but the login password could not be updated until the Cloud Function is deployed.';
  }

  if (code === 'internal') {
    const looksLikeMissingDeploymentOrCors =
      !lowerMessage ||
      lowerMessage === 'internal' ||
      lowerMessage.includes('cors') ||
      lowerMessage.includes('404') ||
      lowerMessage.includes('not found');

    if (looksLikeMissingDeploymentOrCors) {
      return 'The password update service is not deployed or could not be reached. Staff profile changes were saved, but the login password was not updated. Deploy the password Cloud Function and try again.';
    }

    return 'An unexpected server failure occurred while updating the login password. Staff profile changes were saved, but the password was not changed. Please try again later.';
  }

  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    lowerMessage.includes('network') ||
    lowerMessage.includes('failed to fetch') ||
    lowerMessage.includes('offline')
  ) {
    return 'Unable to reach the password update service right now. Please check your internet connection and try again.';
  }

  if (code === 'resource-exhausted') {
    return 'Too many password update attempts. Please wait a moment and try again.';
  }

  return 'An unexpected server failure occurred while updating the login password. Staff profile changes were saved, but the password was not changed. Please try again.';
}
