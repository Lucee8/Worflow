/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import logoImg from '../assets/images/logo.png';
import { motion } from 'motion/react';
import { User } from '../types';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  ShieldAlert,
  UserCheck,
} from 'lucide-react';
import { signOut } from 'firebase/auth';
import { auth } from '../db/firebase';
import {
  recordClientTelemetryActivity,
  resolveAuthenticatedUserFromFirebase,
  saveAuditLogToFirebase,
  saveUserToFirebase,
  syncUserAuthMapToFirebase,
  updateUserLoginMetadataInFirebase,
} from '../db/firebaseService';
import { normalizeLoginId } from '../db/loginIdUtils';
import { formatUserIdSignInError, signInWithUserIdAndPassword } from '../db/staffAuthService';
import { isUserActiveStatus } from './cncHelpers';
import { isOwnerEmail } from '../permissions';
import { buildLoginSessionUser } from '../utils/lastSeen';

interface LoginScreenProps {
  users: User[];
  onLoginSuccess: (user: User, options?: { lastSeenPersisted?: boolean }) => void;
  initialNotice?: { message: string; isAccessDenied?: boolean } | null;
}

export default function LoginScreen({
  users: _users,
  onLoginSuccess,
  initialNotice = null,
}: LoginScreenProps) {
  const [userIdInput, setUserIdInput] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);

  const [errorMessage, setErrorMessage] = React.useState<string | null>(
    initialNotice?.message || null
  );
  const [isAccessDenied, setIsAccessDenied] = React.useState(
    Boolean(initialNotice?.isAccessDenied)
  );
  const [successMessage, setSuccessMessage] = React.useState<string | null>(null);
  const [isProcessing, setIsProcessing] = React.useState(false);

  React.useEffect(() => {
    if (initialNotice?.message) {
      setErrorMessage(initialNotice.message);
      setIsAccessDenied(Boolean(initialNotice.isAccessDenied));
    }
  }, [initialNotice?.message, initialNotice?.isAccessDenied]);

  const resetMessages = () => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setIsAccessDenied(false);
  };

  const logAudit = async (
    eventType: 'LOGIN_SUCCESS' | 'LOGIN_DENIED',
    actorLabel: string,
    userRole?: string,
    details?: string
  ) => {
    try {
      const auditId =
        'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now();
      await saveAuditLogToFirebase({
        id: auditId,
        event_type: eventType,
        user_email: actorLabel,
        user_role: userRole || 'UNKNOWN',
        details: details || `Authentication event: ${eventType}`,
        timestamp: new Date().toISOString(),
      });
    } catch (e) {
      console.warn('Audit log dispatch note:', e);
    }
  };

  const finalizeAuthenticatedSession = async (matched: User, firebaseUid: string) => {
    const loginLabel = matched.login_id || normalizeLoginId(userIdInput) || matched.email;
    const isBootstrapAdmin = Boolean(
      auth.currentUser?.emailVerified && isOwnerEmail(auth.currentUser?.email)
    );
    const { updatedUser, metadataPayload } = buildLoginSessionUser(
      matched,
      firebaseUid,
      'password'
    );

    let lastSeenPersisted = false;

    try {
      if (isBootstrapAdmin) {
        await saveUserToFirebase(updatedUser);
        lastSeenPersisted = true;
      }
      await syncUserAuthMapToFirebase(firebaseUid, updatedUser);
    } catch (mapErr: any) {
      console.error('Firebase UID mapping failed:', mapErr);
      await recordClientTelemetryActivity({
        actor: updatedUser,
        module: 'auth',
        action: 'LOGIN_DENIED',
        entityType: 'session',
        entityId: updatedUser.id,
        entityLabel: loginLabel,
        summary: `UID mapping failed during User ID login for ${loginLabel}`,
        metadata: { authMethod: 'user_id_password', reason: mapErr?.code || 'uid_mapping_failed' },
      }).catch(() => {});
      await signOut(auth).catch(() => {});
      await logAudit(
        'LOGIN_DENIED',
        loginLabel,
        updatedUser.role,
        `UID mapping failed (${mapErr?.code || 'permission_error'}).`
      );
      setIsProcessing(false);
      setIsAccessDenied(true);
      const errCode = mapErr?.code || '';
      const errText = mapErr?.message || String(mapErr);
      setErrorMessage(
        errCode === 'permission-denied' || errText.includes('Missing or insufficient permissions')
          ? `Sign-in succeeded, but workspace authorization mapping failed for "${loginLabel}". Contact your Super Admin.`
          : `Failed to verify workspace authorization mapping for "${loginLabel}".`
      );
      return;
    }

    try {
      if (!isBootstrapAdmin) {
        await updateUserLoginMetadataInFirebase(updatedUser.id, metadataPayload);
        lastSeenPersisted = true;
      }
    } catch (syncErr) {
      console.warn('Post-auth user metadata update notice:', syncErr);
    }

    await logAudit(
      'LOGIN_SUCCESS',
      loginLabel,
      updatedUser.role,
      `Authenticated via User ID & Password for role: ${updatedUser.role.toUpperCase()}`
    );
    await recordClientTelemetryActivity({
      actor: updatedUser,
      module: 'auth',
      action: 'LOGIN',
      entityType: 'session',
      entityId: updatedUser.id,
      entityLabel: updatedUser.name || loginLabel,
      summary: `${updatedUser.name} signed in via User ID & Password`,
      metadata: { authMethod: 'user_id_password' },
    }).catch(() => {});

    setPassword('');
    setSuccessMessage(
      `Identity verified. Entering as ${updatedUser.name} (${updatedUser.role.replace(/_/g, ' ').toUpperCase()}).`
    );

    setTimeout(() => {
      onLoginSuccess(updatedUser, { lastSeenPersisted });
    }, 120);
  };

  const handleUserIdPasswordSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    const cleanLoginId = normalizeLoginId(userIdInput);
    if (!cleanLoginId) {
      setErrorMessage('Please enter your assigned User ID.');
      return;
    }
    if (!password) {
      setErrorMessage('Please enter your password.');
      return;
    }

    setIsProcessing(true);
    try {
      const cred = await signInWithUserIdAndPassword(cleanLoginId, password);

      const tokenResult = await cred.user.getIdTokenResult().catch(() => null);
      if (
        tokenResult?.claims?.bhisezStaff === true &&
        tokenResult?.claims?.staffActive === false
      ) {
        await signOut(auth).catch(() => {});
        setIsAccessDenied(true);
        setErrorMessage(
          'Access denied: Your account session is inactive. Contact your Super Admin.'
        );
        setIsProcessing(false);
        return;
      }

      const matched = await resolveAuthenticatedUserFromFirebase(cred.user.uid, cred.user.email);

      if (!matched) {
        await recordClientTelemetryActivity({
          module: 'auth',
          action: 'LOGIN_DENIED',
          entityType: 'session',
          entityId: cred.user.uid,
          entityLabel: cleanLoginId,
          summary: `Access denied: User ID ${cleanLoginId} is not in approved directory.`,
          metadata: { authMethod: 'user_id_password', reason: 'unlisted_user' },
        }).catch(() => {});
        await signOut(auth).catch(() => {});
        await logAudit(
          'LOGIN_DENIED',
          cleanLoginId,
          undefined,
          'Access denied: User ID not in approved directory.'
        );
        setIsAccessDenied(true);
        setErrorMessage(
          `Access denied: User ID "${cleanLoginId}" is not registered in the approved staff directory. Contact your Super Admin.`
        );
        setIsProcessing(false);
        return;
      }

      if (!isUserActiveStatus(matched)) {
        const statusLabel = (
          matched.status || (matched.is_active ? 'ACTIVE' : 'INACTIVE')
        ).toUpperCase();
        await recordClientTelemetryActivity({
          actor: matched,
          module: 'auth',
          action: 'LOGIN_DENIED',
          entityType: 'session',
          entityId: matched.id,
          entityLabel: cleanLoginId,
          summary: `Access denied for ${cleanLoginId}: account status is ${statusLabel}.`,
          metadata: { authMethod: 'user_id_password', status: statusLabel },
        }).catch(() => {});
        await signOut(auth).catch(() => {});
        await logAudit(
          'LOGIN_DENIED',
          cleanLoginId,
          matched.role,
          `Access denied: Account status is ${statusLabel}.`
        );
        setIsAccessDenied(true);
        setErrorMessage(
          `Access denied: Your account status is currently ${statusLabel}. Contact your Super Admin to reactivate access.`
        );
        setIsProcessing(false);
        return;
      }

      await finalizeAuthenticatedSession(matched, cred.user.uid);
    } catch (err: unknown) {
      setIsProcessing(false);
      const formatted = formatUserIdSignInError(err);
      setIsAccessDenied(formatted.isAccessDenied);
      setErrorMessage(formatted.message);
      await logAudit(
        'LOGIN_DENIED',
        cleanLoginId,
        undefined,
        formatted.isAccessDenied
          ? 'Sign-in rejected: account disabled or inactive.'
          : 'Sign-in failed: invalid credentials or verification error.'
      );
    }
  };

  return (
    <div
      id="login-screen-wrapper"
      className="flex-1 min-h-screen bg-[#f7f5f0] flex flex-col justify-between font-sans"
    >
      <div className="flex-1 flex flex-col items-center justify-center px-4 py-8 md:py-14">
        <div className="max-w-md w-full">
          <motion.div
            initial={{ opacity: 0, y: 25 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, ease: 'easeOut' }}
            className="bg-white border border-stone-200/90 shadow-xl rounded-2xl p-6 md:p-8 flex flex-col justify-between"
          >
            <div className="space-y-5">
              {/* App logo & Header */}
              <div className="flex flex-col items-center justify-center text-center">
                <img
                  src={logoImg}
                  alt="Bhisez Workshop Logo"
                  className="h-20 md:h-24 w-auto max-w-full object-contain"
                  referrerPolicy="no-referrer"
                />
                <div className="mt-3">
                  <div className="inline-flex items-center gap-1.5 bg-stone-100 text-stone-700 px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider mb-1.5 border border-stone-200">
                    <Lock size={10} className="text-amber-700" /> Staff Sign-In Portal
                  </div>
                  <h1 className="text-xl font-black text-stone-900 tracking-tight leading-tight text-center">
                    Bhisez Workshop
                  </h1>
                  <p className="text-stone-500 text-xs mt-1 text-center">
                    Sign in with your assigned User ID and password
                  </p>
                </div>
              </div>

              {/* Access Denied / Auth Alert Box */}
              {errorMessage && (
                <div
                  id="auth-error-banner"
                  className={`p-4 rounded-xl border text-xs leading-relaxed flex items-start gap-2.5 ${
                    isAccessDenied
                      ? 'bg-rose-50 border-rose-200 text-rose-900'
                      : 'bg-amber-50 border-amber-200 text-amber-900'
                  }`}
                >
                  {isAccessDenied ? (
                    <ShieldAlert className="text-rose-600 shrink-0 mt-0.5" size={16} />
                  ) : (
                    <AlertCircle className="text-amber-600 shrink-0 mt-0.5" size={16} />
                  )}
                  <div>
                    <strong className="font-bold block">
                      {isAccessDenied ? 'Access Denied' : 'Sign-In Error'}
                    </strong>
                    <p className="mt-0.5 text-[11px] opacity-90">{errorMessage}</p>
                  </div>
                </div>
              )}

              {/* Success Notification Box */}
              {successMessage && (
                <div
                  id="auth-success-banner"
                  className="bg-emerald-50 border border-emerald-200 p-3.5 rounded-xl flex items-center gap-2.5 text-emerald-900 text-xs font-semibold"
                >
                  <CheckCircle2 className="text-emerald-600 shrink-0" size={16} />
                  <span>{successMessage}</span>
                </div>
              )}

              {/* USER ID & PASSWORD LOGIN FORM */}
              <form onSubmit={handleUserIdPasswordSignIn} className="space-y-4 text-left">
                <div>
                  <label
                    htmlFor="login-userid-input"
                    className="block text-[10px] font-bold text-stone-600 uppercase tracking-widest mb-1.5"
                  >
                    User ID
                  </label>
                  <div className="relative">
                    <UserCheck className="absolute left-3 top-3 text-stone-400" size={14} />
                    <input
                      id="login-userid-input"
                      type="text"
                      required
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      value={userIdInput}
                      onChange={(e) => {
                        setUserIdInput(e.target.value);
                        if (errorMessage) resetMessages();
                      }}
                      placeholder="Enter your assigned User ID"
                      className="w-full pl-9 pr-4 py-2.5 text-xs bg-stone-50 focus:bg-white border border-stone-200 focus:border-[#593622] focus:outline-none rounded-xl font-medium transition"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="login-password-input"
                    className="block text-[10px] font-bold text-stone-600 uppercase tracking-widest mb-1.5"
                  >
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-3 text-stone-400" size={14} />
                    <input
                      id="login-password-input"
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (errorMessage) resetMessages();
                      }}
                      placeholder="Enter your password"
                      className="w-full pl-9 pr-10 py-2.5 text-xs bg-stone-50 focus:bg-white border border-stone-200 focus:border-[#593622] focus:outline-none rounded-xl font-medium transition"
                    />
                    <button
                      id="toggle-login-password-visibility"
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute right-3 top-2.5 text-stone-400 hover:text-stone-700 cursor-pointer"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                </div>

                <button
                  id="login-submit-btn"
                  type="submit"
                  disabled={isProcessing}
                  className="w-full flex items-center justify-center gap-2 bg-[#593622] hover:bg-[#402414] text-white font-bold py-2.5 px-4 rounded-xl text-xs shadow transition cursor-pointer disabled:opacity-50"
                >
                  <span>{isProcessing ? 'Signing In...' : 'Sign In & Enter Workshop'}</span>
                  <ArrowRight size={14} />
                </button>
              </form>

              {/* Security policy notice footer */}
              <div className="pt-3 border-t border-stone-100 text-center space-y-1">
                <p className="text-[11px] text-stone-500 font-medium">
                  Need a User ID or password reset? Contact your Super Admin.
                </p>
                <p className="text-[10px] text-stone-400 leading-tight">
                  Protected by Centralized RBAC and Firebase Authentication. All login attempts are audited.
                </p>
              </div>
            </div>
          </motion.div>
        </div>
      </div>
    </div>
  );
}
