/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { Lock, Loader2, LogOut, CheckCircle2, AlertCircle } from 'lucide-react';
import { changeOwnPasswordRemote } from '../db/staffAuthService';
import type { User } from '../types';

interface ForcePasswordChangeGateProps {
  currentUser: User;
  onPasswordChanged: () => Promise<void> | void;
  onLogout: () => Promise<void> | void;
}

export const ForcePasswordChangeGate: React.FC<ForcePasswordChangeGateProps> = ({
  currentUser,
  onPasswordChanged,
  onLogout,
}) => {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!currentPassword) {
      setError('Enter your temporary or current password.');
      return;
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      setError('New password must be between 8 and 128 characters.');
      return;
    }
    if (newPassword === currentPassword) {
      setError('New password must be different from your current password.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }

    setIsSubmitting(true);
    try {
      await changeOwnPasswordRemote({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSuccess(true);
      await onPasswordChanged();
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'Could not update password. Please check your current password and try again.';
      setError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f7f5f0] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white border border-stone-200 rounded-2xl shadow-lg p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-5">
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
            <Lock size={20} />
          </div>
          <div>
            <h1 className="text-lg font-black text-stone-900 tracking-tight">
              Change Password Required
            </h1>
            <p className="text-xs text-stone-500">
              Signed in as {currentUser.name || currentUser.login_id || currentUser.id}
            </p>
          </div>
        </div>

        <p className="text-sm text-stone-600 mb-5">
          For account security, you must replace your temporary password before accessing OrderFlow Pro.
        </p>

        {error && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-800">
            <AlertCircle size={16} className="shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {success ? (
          <div className="space-y-4">
            <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-xs font-medium text-emerald-800">
              <CheckCircle2 size={16} className="shrink-0 mt-0.5" />
              <span>
                Your password has been updated and previous sessions have been revoked. Please sign in again with your new password.
              </span>
            </div>
            <button
              type="button"
              onClick={() => onLogout()}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[#593622] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#462919] transition-colors"
            >
              <LogOut size={16} />
              Sign In With New Password
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-bold text-stone-700 mb-1">
                Temporary / Current Password
              </label>
              <input
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="w-full rounded-xl border border-stone-300 px-3.5 py-2.5 text-sm focus:border-[#593622] focus:outline-none focus:ring-2 focus:ring-[#593622]/20"
                disabled={isSubmitting}
                required
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-stone-700 mb-1">
                New Password
              </label>
              <input
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full rounded-xl border border-stone-300 px-3.5 py-2.5 text-sm focus:border-[#593622] focus:outline-none focus:ring-2 focus:ring-[#593622]/20"
                disabled={isSubmitting}
                required
                minLength={8}
                maxLength={128}
              />
              <p className="mt-1 text-[11px] text-stone-500">
                Use 8–128 characters with at least two types (uppercase, lowercase, numbers, or symbols).
              </p>
            </div>

            <div>
              <label className="block text-xs font-bold text-stone-700 mb-1">
                Confirm New Password
              </label>
              <input
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full rounded-xl border border-stone-300 px-3.5 py-2.5 text-sm focus:border-[#593622] focus:outline-none focus:ring-2 focus:ring-[#593622]/20"
                disabled={isSubmitting}
                required
                minLength={8}
                maxLength={128}
              />
            </div>

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[#593622] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#462919] disabled:opacity-60 transition-colors"
            >
              {isSubmitting ? <Loader2 size={16} className="animate-spin" /> : <Lock size={16} />}
              Update Password
            </button>

            <button
              type="button"
              onClick={() => onLogout()}
              disabled={isSubmitting}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-stone-300 px-4 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50 transition-colors"
            >
              <LogOut size={14} />
              Sign Out
            </button>
          </form>
        )}
      </div>
    </div>
  );
};
