/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { httpsCallable } from 'firebase/functions';
import {
  signInWithCustomToken,
  signInWithEmailAndPassword,
  type UserCredential,
} from 'firebase/auth';
import { auth, authPersistenceReady, functions } from './firebase';
import { normalizeLoginId, toInternalStaffAuthEmail } from './loginIdUtils';

export interface SetStaffLoginPasswordResponse {
  ok: true;
  userId: string;
  uid: string;
  email: string;
  loginId?: string;
  role?: string;
  status?: string;
  mustChangePassword?: boolean;
  action: 'updated_existing_uid' | 'created_new_uid';
  preservedGoogleProvider: boolean;
  sessionsRevoked?: boolean;
  claimsSynced?: boolean;
}

export interface AuthenticateWithLoginIdResponse {
  ok: true;
  customToken: string;
  uid: string;
  userId: string;
  mustChangePassword?: boolean;
}

export interface ChangeOwnPasswordResponse {
  ok: true;
  userId: string;
  uid: string;
  mustChangePassword: false;
  sessionsRevoked: boolean;
}

export async function setStaffLoginPasswordRemote(params: {
  userId: string;
  loginId?: string;
  newPassword?: string;
  mustChangePassword?: boolean;
  role?: string;
  status?: string;
  isActive?: boolean;
}): Promise<SetStaffLoginPasswordResponse> {
  const fn = httpsCallable<
    {
      userId: string;
      loginId?: string;
      newPassword?: string;
      mustChangePassword?: boolean;
      role?: string;
      status?: string;
      isActive?: boolean;
    },
    SetStaffLoginPasswordResponse
  >(functions, 'setStaffLoginPassword');
  const res = await fn(params);
  return res.data;
}

export async function authenticateWithLoginIdRemote(params: {
  loginId: string;
  password: string;
}): Promise<AuthenticateWithLoginIdResponse> {
  const fn = httpsCallable<
    { loginId: string; password: string },
    AuthenticateWithLoginIdResponse
  >(functions, 'authenticateWithLoginId');
  const res = await fn(params);
  return res.data;
}

export async function changeOwnPasswordRemote(params: {
  currentPassword: string;
  newPassword: string;
}): Promise<ChangeOwnPasswordResponse> {
  const fn = httpsCallable<
    { currentPassword: string; newPassword: string },
    ChangeOwnPasswordResponse
  >(functions, 'changeOwnPassword');
  const res = await fn(params);
  return res.data;
}

function isUndeployedFunctionError(error: unknown): boolean {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/') ? rawCode.slice('functions/'.length) : rawCode;
  const msg = (error instanceof Error ? error.message : String(error || '')).toLowerCase();

  if (code === 'not-found' || code === 'unimplemented') return true;
  if (
    code === 'internal' &&
    (!msg || msg === 'internal' || msg.includes('cors') || msg.includes('404') || msg.includes('not found'))
  ) {
    return true;
  }
  return false;
}

/**
 * Authenticates a user strictly via User ID + Password using Firebase Authentication.
 * - Primary path: resolves User ID on the server via `authenticateWithLoginId` (no email exposure)
 *   and signs in with the returned Firebase Custom Token while preserving UID and persistence.
 * - Pre-deployment fallback: if `authenticateWithLoginId` Cloud Function is not yet deployed,
 *   attempts Firebase Email/Password using deterministic internal staff identifier (or legacy
 *   email during migration) without querying Firestore or exposing user emails.
 */
export async function signInWithUserIdAndPassword(
  rawLoginId: string,
  password: string
): Promise<UserCredential> {
  const cleanLoginId = normalizeLoginId(rawLoginId);
  if (!cleanLoginId) {
    const err = new Error('Please enter your assigned User ID.') as Error & { code: string };
    err.code = 'auth/invalid-login-id';
    throw err;
  }
  if (!password) {
    const err = new Error('Please enter your password.') as Error & { code: string };
    err.code = 'auth/missing-password';
    throw err;
  }

  await authPersistenceReady;

  try {
    const remote = await authenticateWithLoginIdRemote({
      loginId: cleanLoginId,
      password,
    });
    return await signInWithCustomToken(auth, remote.customToken);
  } catch (remoteErr: unknown) {
    if (!isUndeployedFunctionError(remoteErr)) {
      throw remoteErr;
    }

    // Cloud Function not deployed yet: use deterministic internal identifier (never queries /users)
    const fallbackAuthEmail = cleanLoginId.includes('@')
      ? cleanLoginId
      : toInternalStaffAuthEmail(cleanLoginId);
    return await signInWithEmailAndPassword(auth, fallbackAuthEmail, password);
  }
}

export function formatUserIdSignInError(error: unknown): {
  message: string;
  isAccessDenied: boolean;
} {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/') ? rawCode.slice('functions/'.length) : rawCode;
  const rawMsg =
    error instanceof Error
      ? error.message.trim()
      : typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message.trim()
      : '';
  const lowerMsg = rawMsg.toLowerCase();

  if (code === 'auth/invalid-login-id') {
    return { message: 'Please enter your assigned User ID.', isAccessDenied: false };
  }
  if (code === 'auth/missing-password') {
    return { message: 'Please enter your password.', isAccessDenied: false };
  }
  if (code === 'permission-denied' || code === 'auth/user-disabled') {
    return {
      message:
        rawMsg && !rawMsg.includes('PERMISSION_DENIED') && !rawMsg.includes('projects/')
          ? rawMsg
          : 'Access denied: Your account is currently inactive or disabled. Contact an Administrator.',
      isAccessDenied: true,
    };
  }
  if (
    code === 'unauthenticated' ||
    code === 'auth/wrong-password' ||
    code === 'auth/invalid-credential' ||
    code === 'auth/user-not-found' ||
    code === 'auth/invalid-email'
  ) {
    return {
      message:
        'Invalid User ID or password. Please verify your credentials or contact your Super Admin.',
      isAccessDenied: false,
    };
  }
  if (code === 'resource-exhausted' || code === 'auth/too-many-requests') {
    return {
      message:
        'Too many unsuccessful login attempts. Please wait a few minutes before trying again.',
      isAccessDenied: false,
    };
  }
  if (code === 'failed-precondition') {
    return {
      message:
        rawMsg || 'Authentication service requires configuration. Contact your Super Admin.',
      isAccessDenied: false,
    };
  }
  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'auth/network-request-failed' ||
    lowerMsg.includes('network') ||
    lowerMsg.includes('failed to fetch') ||
    lowerMsg.includes('offline')
  ) {
    return {
      message:
        'Unable to reach the authentication service. Please check your internet connection and try again.',
      isAccessDenied: false,
    };
  }
  if (code === 'auth/operation-not-allowed' || lowerMsg.includes('operation-not-allowed')) {
    return {
      message:
        'Firebase Email/Password authentication provider is disabled. Enable it in Firebase Console → Authentication → Sign-in method.',
      isAccessDenied: false,
    };
  }

  return {
    message: 'Sign-in could not be completed. Please verify your User ID and password and try again.',
    isAccessDenied: false,
  };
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
    return 'Permission denied. Only an active Super Admin can assign or reset staff login credentials.';
  }

  if (code === 'already-exists') {
    return rawMessage || 'This Login ID is already assigned to another staff account. Choose a unique Login ID.';
  }

  if (code === 'invalid-argument') {
    if (lowerMessage.includes('login id')) {
      return 'Invalid Login ID. Use 3 to 64 characters (letters, numbers, dots, underscores, or hyphens).';
    }
    if (lowerMessage.includes('password')) {
      return 'Invalid password. Enter 8 to 128 characters and avoid blank spaces.';
    }
    if (lowerMessage.includes('user id') || lowerMessage.includes('userid')) {
      return 'Invalid staff account selected. Please reopen this user and try again.';
    }
    return 'Invalid input provided. Please check the Login ID and password (8 to 128 characters), then try again.';
  }

  if (code === 'failed-precondition') {
    if (lowerMessage.includes('@example.com') || lowerMessage.includes('placeholder')) {
      return 'Placeholder @example.com emails cannot be assigned a login password. Assign a Login ID or update the email first.';
    }
    if (lowerMessage.includes('email') || lowerMessage.includes('login id')) {
      return 'Assign a valid Login ID (or email address) on this staff profile before provisioning credentials.';
    }
    return 'This account is not ready for credential assignment. Please check the staff profile details and try again.';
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
