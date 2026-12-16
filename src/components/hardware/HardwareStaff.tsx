/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  CheckSquare,
  Edit2,
  History,
  Lock,
  Plus,
  ShieldCheck,
  Users,
} from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import {
  ALL_HARDWARE_PERMISSION_KEYS,
  buildPresetHardwarePermissions,
  createEmptyHardwarePermissions,
  diffHardwarePermissions,
  HARDWARE_PERMISSION_DEFINITIONS,
  HardwarePermissionCategory,
  hasHardwareCapability,
  inferPresetFromHardwarePermissions,
  normalizeHardwarePermissionsMap,
  validateHardwarePermissionMutation,
} from '../hardwarePermissions';
import {
  HardwarePermissionKey,
  HardwarePermissionPreset,
  HardwarePermissionsMap,
} from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareModal,
  LedgerTxTypeBadge,
} from './HardwareUICommon';
import {
  deriveHardwareStaffDirectory,
  formatDateTimeShort,
  formatQtyNum,
  HardwareStaffMemberRecord,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
  upsertHardwarePermissionsBoundary,
  upsertHardwareStaffBoundary,
} from './hardwareUIServiceBoundary';

interface HardwareStaffProps {
  workspace: HardwareWorkspaceState;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

const emptyStaffForm = () => ({
  id: '' as string,
  staff_code: '',
  name: '',
  designation: 'Carpenter / Fitter',
  phone: '',
  email: '',
  linked_user_id: '',
  is_active: true,
});

const CATEGORY_ORDER: HardwarePermissionCategory[] = [
  'Dashboard & Reporting',
  'Inventory & Suppliers',
  'Procurement & Ledger',
  'Jobs, Issues & Returns',
  'Staff & Access Control',
];

const PRESET_LABELS: Array<{ id: Exclude<HardwarePermissionPreset, 'custom'>; label: string }> = [
  { id: 'none', label: 'No Access (Revoke All)' },
  { id: 'viewer', label: 'Viewer (Read-Only)' },
  { id: 'storekeeper', label: 'Storekeeper' },
  { id: 'hardware_manager', label: 'Hardware Manager' },
  { id: 'hardware_admin', label: 'Hardware Admin (Excl. Perm Admin)' },
];

export default function HardwareStaff({
  workspace,
  actor,
  permissions,
  isSuperAdmin = false,
  onFeedback,
}: HardwareStaffProps) {
  const canManageStaff = isSuperAdmin || hasHardwareCapability(permissions, 'staff.manage');
  const canManagePermissions =
    isSuperAdmin || hasHardwareCapability(permissions, 'permissions.manage');
  const canViewLedger = isSuperAdmin || hasHardwareCapability(permissions, 'ledger.view');

  const [activityStaff, setActivityStaff] = useState<HardwareStaffMemberRecord | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [staffForm, setStaffForm] = useState(emptyStaffForm());
  const [quickName, setQuickName] = useState('');
  const [quickDesignation, setQuickDesignation] = useState('Carpenter / Fitter');
  const [quickSubmitting, setQuickSubmitting] = useState(false);

  // Assign / Edit Hardware Permissions Modal State
  const [permTarget, setPermTarget] = useState<HardwareStaffMemberRecord | null>(null);
  const [beforePerms, setBeforePerms] = useState<HardwarePermissionsMap>(
    createEmptyHardwarePermissions()
  );
  const [draftPerms, setDraftPerms] = useState<HardwarePermissionsMap>(
    createEmptyHardwarePermissions()
  );
  const [auditReason, setAuditReason] = useState('');
  const [savingPerms, setSavingPerms] = useState(false);

  const staffRecords = useMemo(
    () =>
      deriveHardwareStaffDirectory(
        workspace.linkedUsers,
        workspace.ledger,
        workspace.staff,
        workspace.permissionProfiles,
        workspace.staffPickers
      ),
    [
      workspace.linkedUsers,
      workspace.ledger,
      workspace.staff,
      workspace.permissionProfiles,
      workspace.staffPickers,
    ]
  );

  const nextSuggestedStaffCode = useMemo(() => {
    let maxNum = 0;
    for (const s of staffRecords) {
      const m = /^STF-(\d+)$/i.exec((s.staff_code || '').trim());
      if (m) maxNum = Math.max(maxNum, Number(m[1]) || 0);
    }
    return `STF-${String(maxNum + 1).padStart(3, '0')}`;
  }, [staffRecords]);

  const linkedUserById = useMemo(() => {
    const map = new Map<string, (typeof workspace.linkedUsers)[number]>();
    for (const u of workspace.linkedUsers) {
      map.set(u.id, u);
    }
    return map;
  }, [workspace.linkedUsers]);

  const activityTxs = useMemo(() => {
    if (!activityStaff || !canViewLedger) return [];
    const nameLower = activityStaff.name.toLowerCase();
    return workspace.ledger
      .filter(
        (tx) =>
          tx.created_by === activityStaff.id ||
          (activityStaff.linked_user_id && tx.created_by === activityStaff.linked_user_id) ||
          tx.staff_id === activityStaff.id ||
          (tx.staff_name || '').toLowerCase() === nameLower
      )
      .slice(0, 30);
  }, [activityStaff, canViewLedger, workspace.ledger]);

  const openAddModal = () => {
    if (!canManageStaff) return;
    setStaffForm({
      ...emptyStaffForm(),
      staff_code: nextSuggestedStaffCode,
    });
    setAddOpen(true);
  };

  const handleQuickAddRecipient = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !canManageStaff || !quickName.trim()) return;
    setQuickSubmitting(true);
    try {
      const saved = await upsertHardwareStaffBoundary({
        actor,
        staff_code: nextSuggestedStaffCode,
        name: quickName.trim(),
        designation: quickDesignation.trim() || 'Carpenter / Fitter',
        is_active: true,
      });
      onFeedback({
        type: 'success',
        message: `Added ${saved.name} (${saved.staff_code}) to Taken By / Issued By / Returned By dropdowns.`,
      });
      setQuickName('');
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setQuickSubmitting(false);
    }
  };

  const openEditModal = (staff: HardwareStaffMemberRecord) => {
    if (!canManageStaff) return;
    setStaffForm({
      id: staff.id,
      staff_code: staff.staff_code || '',
      name: staff.name,
      designation: staff.designation,
      phone: staff.phone || '',
      email: '',
      linked_user_id: staff.linked_user_id || '',
      is_active: staff.is_active,
    });
    setAddOpen(true);
  };

  const handleSaveWorkshopStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !canManageStaff) return;
    setSubmitting(true);
    try {
      const saved = await upsertHardwareStaffBoundary({
        actor,
        id: staffForm.id || undefined,
        staff_code: staffForm.staff_code,
        name: staffForm.name,
        designation: staffForm.designation,
        phone: staffForm.phone || undefined,
        email: staffForm.email || undefined,
        linked_user_id: staffForm.linked_user_id || undefined,
        is_active: staffForm.is_active,
      });
      onFeedback({
        type: 'success',
        message: `${staffForm.id ? 'Updated' : 'Added'} hardware staff member ${saved.name} (${saved.staff_code}).`,
      });
      setAddOpen(false);
      setStaffForm(emptyStaffForm());
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const openPermissionsModal = (staff: HardwareStaffMemberRecord) => {
    if (!canManagePermissions || !staff.linked_user_id) return;
    const currentMap =
      staff.permission_profile?.status === 'ACTIVE'
        ? normalizeHardwarePermissionsMap(staff.permission_profile.permissions)
        : createEmptyHardwarePermissions();
    setPermTarget(staff);
    setBeforePerms(currentMap);
    setDraftPerms({ ...currentMap });
    setAuditReason('');
  };

  const isKeyEditableByCaller = (key: HardwarePermissionKey): boolean => {
    if (isSuperAdmin) return true;
    if (key === 'permissions.manage') return false;
    return Boolean(permissions[key]);
  };

  const handleApplyPreset = (preset: Exclude<HardwarePermissionPreset, 'custom'>) => {
    const built = buildPresetHardwarePermissions(preset);
    if (isSuperAdmin) {
      setDraftPerms(built);
      return;
    }
    // Non-Super-Admin delegated managers keep out-of-scope keys untouched from beforePerms
    const scoped = { ...beforePerms };
    for (const key of ALL_HARDWARE_PERMISSION_KEYS) {
      if (isKeyEditableByCaller(key)) {
        scoped[key] = Boolean(built[key]);
      }
    }
    setDraftPerms(scoped);
  };

  const handleToggleKey = (key: HardwarePermissionKey) => {
    if (!isKeyEditableByCaller(key)) return;
    setDraftPerms((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const draftPreset = useMemo(() => inferPresetFromHardwarePermissions(draftPerms), [draftPerms]);
  const draftChanges = useMemo(
    () => diffHardwarePermissions(beforePerms, draftPerms),
    [beforePerms, draftPerms]
  );

  const permValidationError = useMemo(() => {
    if (!permTarget || !permTarget.linked_user_id) return null;
    const targetLinkedUser = linkedUserById.get(permTarget.linked_user_id);
    try {
      validateHardwarePermissionMutation({
        callerUserId: actor?.id || '',
        callerIsVerifiedSuperAdmin: isSuperAdmin,
        callerPermissions: permissions,
        targetUser: targetLinkedUser
          ? {
              id: targetLinkedUser.id,
              name: targetLinkedUser.name,
              is_active: targetLinkedUser.is_active,
              status: targetLinkedUser.is_active ? 'ACTIVE' : 'INACTIVE',
              role: targetLinkedUser.is_super_admin_protected ? 'super_admin' : undefined,
            }
          : {
              id: permTarget.linked_user_id,
              name: permTarget.name,
              is_active: permTarget.is_active,
              status: permTarget.is_active ? 'ACTIVE' : 'INACTIVE',
              role: permTarget.is_super_admin_protected ? 'super_admin' : undefined,
            },
        beforePermissions: beforePerms,
        afterPermissions: draftPerms,
        reason: auditReason,
      });
      return null;
    } catch (err) {
      return parseFriendlyHardwareError(err);
    }
  }, [permTarget, linkedUserById, actor?.id, isSuperAdmin, permissions, beforePerms, draftPerms, auditReason]);

  const handleSavePermissions = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!permTarget?.linked_user_id || permValidationError) return;
    setSavingPerms(true);
    try {
      const res = await upsertHardwarePermissionsBoundary({
        target_user_id: permTarget.linked_user_id,
        permissions: draftPerms,
        preset: draftPreset,
        reason: auditReason,
      });
      onFeedback({
        type: 'success',
        message: `Updated Hardware permissions for ${res.log.target_user_name} (${res.log.changed_keys.length} capability change${res.log.changed_keys.length === 1 ? '' : 's'} logged).`,
      });
      setPermTarget(null);
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSavingPerms(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="bg-white border border-stone-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="text-xs text-stone-600">
            Showing <strong className="text-stone-900">{staffRecords.length}</strong> OrderFlow Pro &amp; workshop staff profile{staffRecords.length === 1 ? '' : 's'} for <span className="font-semibold text-stone-800">Taken By / Issued By / Returned By</span> dropdowns. You can also type a new name directly in Issues or Returns if someone is missing.
          </div>

          {canManageStaff && (
            <button
              type="button"
              onClick={openAddModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white text-xs font-bold transition cursor-pointer shrink-0"
            >
              <Plus size={14} />
              Add Workshop Staff
            </button>
          )}
        </div>

        {canManageStaff && (
          <form
            onSubmit={handleQuickAddRecipient}
            className="pt-3 border-t border-stone-100 flex flex-col sm:flex-row items-stretch sm:items-center gap-2 text-xs"
          >
            <span className="text-[11px] font-semibold text-stone-500 shrink-0">
              Quick Add Recipient ({nextSuggestedStaffCode}):
            </span>
            <input
              type="text"
              placeholder="Name (e.g. Ramesh, Suresh, Ganesh)"
              value={quickName}
              onChange={(e) => setQuickName(e.target.value)}
              className="flex-1 min-w-[180px] px-3 py-1.5 bg-stone-50 border border-stone-200 rounded-lg"
            />
            <input
              type="text"
              placeholder="Role (e.g. Carpenter / Storekeeper)"
              value={quickDesignation}
              onChange={(e) => setQuickDesignation(e.target.value)}
              className="sm:w-48 px-3 py-1.5 bg-stone-50 border border-stone-200 rounded-lg"
            />
            <button
              type="submit"
              disabled={quickSubmitting || !quickName.trim()}
              className="px-3.5 py-1.5 rounded-lg bg-stone-900 hover:bg-stone-800 text-white font-semibold cursor-pointer disabled:opacity-45 shrink-0"
            >
              {quickSubmitting ? 'Adding...' : 'Quick Add'}
            </button>
          </form>
        )}
      </div>

      {/* Staff Directory Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {staffRecords.length === 0 ? (
          <HardwareEmptyState
            icon={<Users size={20} />}
            title="No staff accounts loaded"
            description="Workshop staff recipients and linked OrderFlow users appear here with their independent Hardware Management permissions."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-stone-200 bg-[#faf7f4] text-stone-500 text-[11px] font-semibold">
                  <th className="py-2.5 px-3.5">Staff Member</th>
                  <th className="py-2.5 px-3">Designation / Link</th>
                  <th className="py-2.5 px-3">Independent Hardware Capabilities</th>
                  <th className="py-2.5 px-3">Last Activity</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {staffRecords.map((staff) => {
                  const isProtectedSuperAdmin = Boolean(staff.is_super_admin_protected);
                  const isSelfTarget = Boolean(
                    !isSuperAdmin && actor?.id && staff.linked_user_id === actor.id
                  );
                  const presetTag = staff.permission_profile?.preset;
                  return (
                    <tr key={staff.id} className="hover:bg-stone-50/70">
                      <td className="py-2.5 px-3.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-stone-900">{staff.name}</span>
                          {staff.staff_code && (
                            <span className="px-1.5 py-0.5 rounded bg-stone-100 border border-stone-200 font-mono text-[10px] font-bold text-stone-700">
                              {staff.staff_code}
                            </span>
                          )}
                          {isProtectedSuperAdmin && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#7c2d12]/10 text-[#7c2d12] border border-[#7c2d12]/20 text-[10px] font-bold">
                              <ShieldCheck size={10} /> Super Admin Protected
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-stone-500">
                          {staff.phone || (staff.has_login_account ? 'Linked OrderFlow Login' : 'Non-Login Workshop Staff')}
                          {!staff.is_active && ' · Inactive'}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded text-[11px] font-semibold bg-stone-100 text-stone-800 border border-stone-200">
                          {staff.designation}
                        </span>
                        {presetTag && !isProtectedSuperAdmin && (
                          <div className="text-[10px] text-stone-500 mt-0.5 font-mono">
                            Preset: {presetTag}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-stone-700">
                        {staff.hardware_permissions.join(' · ')}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-stone-600 whitespace-nowrap">
                        {staff.last_hardware_activity_label || 'No activity yet'}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-3">
                          {canManagePermissions && staff.linked_user_id && (
                            <button
                              type="button"
                              disabled={isProtectedSuperAdmin || isSelfTarget}
                              title={
                                isProtectedSuperAdmin
                                  ? 'Super Admin authority is identity-bound and protected'
                                  : isSelfTarget
                                  ? 'Delegated managers cannot modify or revoke their own permissions'
                                  : 'Assign or edit independent Hardware permissions'
                              }
                              onClick={() => openPermissionsModal(staff)}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-800 hover:underline cursor-pointer disabled:opacity-45 disabled:no-underline disabled:cursor-not-allowed"
                            >
                              {isProtectedSuperAdmin || isSelfTarget ? (
                                <>
                                  <Lock size={12} />{' '}
                                  {isProtectedSuperAdmin ? 'Protected' : 'Self Restricted'}
                                </>
                              ) : (
                                <>
                                  <CheckSquare size={12} /> Manage Permissions
                                </>
                              )}
                            </button>
                          )}
                          {canManageStaff && staff.source === 'workshop_directory' && (
                            <button
                              type="button"
                              onClick={() => openEditModal(staff)}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-stone-700 hover:text-[#7c2d12] cursor-pointer"
                            >
                              <Edit2 size={12} /> Edit
                            </button>
                          )}
                          {canViewLedger && (
                            <button
                              type="button"
                              onClick={() => setActivityStaff(staff)}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-[#7c2d12] hover:underline cursor-pointer"
                            >
                              <History size={13} /> Activity
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Permission Change Audit Log */}
      {canManagePermissions && (
        <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4] flex items-center justify-between">
            <div>
              <h4 className="text-xs font-bold text-stone-900">Hardware Permission Change Audit Log</h4>
              <p className="text-[11px] text-stone-500">
                Immutable history from mrp_hardware_permission_logs (newest first)
              </p>
            </div>
            <span className="text-[11px] font-mono text-stone-500">
              {workspace.permissionLogs.length} entries
            </span>
          </div>

          {workspace.permissionLogs.length === 0 ? (
            <div className="p-6 text-center text-xs text-stone-500">
              No Hardware permission assignments or revocations logged yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-[#faf7f4]/50 text-stone-500 text-[11px] font-semibold">
                    <th className="py-2 px-3.5">Timestamp</th>
                    <th className="py-2 px-3">Actor</th>
                    <th className="py-2 px-3">Target User</th>
                    <th className="py-2 px-3">Preset Change</th>
                    <th className="py-2 px-3">Changed Keys</th>
                    <th className="py-2 px-3">Audit Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {workspace.permissionLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-stone-50/70">
                      <td className="py-2 px-3.5 font-mono text-[11px] text-stone-600 whitespace-nowrap">
                        {formatDateTimeShort(log.created_at)}
                      </td>
                      <td className="py-2 px-3 font-semibold text-stone-900 whitespace-nowrap">
                        {log.actor_name}
                        {linkedUserById.get(log.actor_user_id)?.is_super_admin_protected && (
                          <span className="ml-1 text-[10px] text-[#7c2d12]">(Super Admin)</span>
                        )}
                      </td>
                      <td className="py-2 px-3 font-medium text-stone-900 whitespace-nowrap">
                        {log.target_user_name}
                      </td>
                      <td className="py-2 px-3 font-mono text-[11px] text-stone-700 whitespace-nowrap">
                        {log.preset_before || 'none'} → {log.preset_after || 'custom'}
                      </td>
                      <td className="py-2 px-3 text-[11px] text-stone-700">
                        {log.changed_keys
                          .slice(0, 4)
                          .map((c) => `${c.to ? '+' : '-'}${c.key}`)
                          .join(', ')}
                        {log.changed_keys.length > 4 && ` (+${log.changed_keys.length - 4} more)`}
                      </td>
                      <td className="py-2 px-3 text-stone-700">{log.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Assign / Edit Hardware Permissions Modal */}
      {canManagePermissions && (
        <HardwareModal
          open={Boolean(permTarget)}
          title={`Hardware Permissions · ${permTarget?.name || ''}`}
          subtitle="Independent capability assignment stored in mrp_hardware_permissions (does not alter OrderFlow login roles)"
          onClose={() => setPermTarget(null)}
          maxWidthClass="max-w-3xl"
        >
          {permTarget && (
            <form onSubmit={handleSavePermissions} className="space-y-4 text-xs">
              <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-stone-800">
                    Quick Capability Presets (Active Preset: <span className="font-mono text-[#7c2d12]">{draftPreset}</span>)
                  </span>
                  <span className="text-[11px] text-stone-500">
                    {draftChanges.length} pending change{draftChanges.length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PRESET_LABELS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => handleApplyPreset(p.id)}
                      className={`px-2.5 py-1 rounded border text-[11px] font-semibold cursor-pointer transition ${
                        draftPreset === p.id
                          ? 'bg-[#7c2d12] text-white border-[#7c2d12]'
                          : 'bg-white text-stone-700 border-stone-200 hover:bg-stone-100'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                {!isSuperAdmin && (
                  <p className="text-[11px] text-stone-500">
                    Delegated Governance Rule: You may only grant or revoke capabilities inside your own assigned scope, and you cannot grant or revoke <code className="font-mono">permissions.manage</code>.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-[48vh] overflow-y-auto pr-1">
                {CATEGORY_ORDER.map((category) => {
                  const defs = HARDWARE_PERMISSION_DEFINITIONS.filter(
                    (d) => d.category === category
                  );
                  return (
                    <div
                      key={category}
                      className="border border-stone-200 rounded-lg p-3 bg-white space-y-2"
                    >
                      <div className="font-bold text-stone-900 border-b border-stone-100 pb-1">
                        {category}
                      </div>
                      <div className="space-y-2">
                        {defs.map((def) => {
                          const editable = isKeyEditableByCaller(def.key);
                          const checked = Boolean(draftPerms[def.key]);
                          const changed = Boolean(beforePerms[def.key]) !== checked;
                          return (
                            <label
                              key={def.key}
                              title={
                                !editable
                                  ? def.key === 'permissions.manage'
                                    ? 'Only Verified Super Admin may grant or revoke permissions.manage'
                                    : `Outside your delegated permission scope (${def.key})`
                                  : def.description
                              }
                              className={`flex items-start gap-2 p-1.5 rounded ${
                                editable
                                  ? 'hover:bg-stone-50 cursor-pointer'
                                  : 'opacity-55 cursor-not-allowed bg-stone-50/70'
                              } ${changed ? 'ring-1 ring-[#7c2d12]/40 bg-[#faf7f4]' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!editable}
                                onChange={() => handleToggleKey(def.key)}
                                className="mt-0.5 accent-[#7c2d12]"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-semibold text-stone-900">{def.label}</span>
                                  {def.sensitive && (
                                    <span className="px-1 py-0.2 rounded bg-amber-100 text-amber-900 text-[9px] font-bold">
                                      Sensitive
                                    </span>
                                  )}
                                  {!editable && <Lock size={10} className="text-stone-400" />}
                                </div>
                                <div className="text-[10px] text-stone-500 font-mono">{def.key}</div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div>
                <label className="block font-semibold text-stone-700 mb-1">
                  Mandatory Audit Reason *
                </label>
                <input
                  type="text"
                  required
                  minLength={3}
                  placeholder="e.g. Storekeeper onboarding for Floor B hardware counter"
                  value={auditReason}
                  onChange={(e) => setAuditReason(e.target.value)}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              </div>

              {permValidationError && (
                <FeedbackBanner
                  type={draftChanges.length === 0 ? 'info' : 'warning'}
                  message={permValidationError}
                />
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
                <button
                  type="button"
                  onClick={() => setPermTarget(null)}
                  className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingPerms || Boolean(permValidationError)}
                  className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
                >
                  {savingPerms ? 'Saving Permissions...' : 'Save Hardware Permissions'}
                </button>
              </div>
            </form>
          )}
        </HardwareModal>
      )}

      {/* Staff Hardware Activity Modal (Requires ledger.view) */}
      {canViewLedger && (
        <HardwareModal
          open={Boolean(activityStaff)}
          title={`Hardware Activity · ${activityStaff?.name || ''}`}
          subtitle={`${activityStaff?.designation || ''} · Linked & authored hardware ledger entries`}
          onClose={() => setActivityStaff(null)}
          maxWidthClass="max-w-3xl"
        >
          {activityStaff && (
            <div className="space-y-3 text-xs">
              {activityTxs.length === 0 ? (
                <div className="p-8 text-center border border-stone-200 rounded-lg text-stone-500">
                  No hardware ledger transactions associated with {activityStaff.name} yet.
                </div>
              ) : (
                <div className="overflow-x-auto border border-stone-200 rounded-lg">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-[#faf7f4] border-b border-stone-200 text-stone-500 text-[11px]">
                      <tr>
                        <th className="py-2 px-3">Date &amp; Time</th>
                        <th className="py-2 px-3">Type</th>
                        <th className="py-2 px-3">Item</th>
                        <th className="py-2 px-3 text-right">Qty</th>
                        <th className="py-2 px-3">Job / Ref</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {activityTxs.map((tx) => (
                        <tr key={tx.id}>
                          <td className="py-2 px-3 whitespace-nowrap">{formatDateTimeShort(tx.created_at)}</td>
                          <td className="py-2 px-3">
                            <LedgerTxTypeBadge
                              txType={tx.tx_type}
                              negativeOverride={tx.negative_stock_override}
                            />
                          </td>
                          <td className="py-2 px-3 font-medium text-stone-900">{tx.item_name}</td>
                          <td className="py-2 px-3 text-right font-mono">{formatQtyNum(tx.quantity)}</td>
                          <td className="py-2 px-3 font-mono text-stone-600">
                            {tx.job_number || tx.invoice_no || tx.id.slice(0, 12)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </HardwareModal>
      )}

      {/* Add / Edit Workshop Staff Modal */}
      {canManageStaff && (
        <HardwareModal
          open={addOpen}
          title={staffForm.id ? 'Edit Workshop Staff Member' : 'Add Non-Login Workshop Staff / Link App User'}
          subtitle="Dedicated workshop hardware recipient directory (mrp_hardware_staff)"
          onClose={() => setAddOpen(false)}
          maxWidthClass="max-w-lg"
        >
          <form onSubmit={handleSaveWorkshopStaff} className="space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Staff Code *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. STF-001"
                  value={staffForm.staff_code}
                  onChange={(e) => setStaffForm({ ...staffForm, staff_code: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono uppercase"
                />
              </div>
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Staff Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Suresh Carpenter"
                  value={staffForm.name}
                  onChange={(e) => setStaffForm({ ...staffForm, name: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Designation *</label>
                <input
                  type="text"
                  required
                  value={staffForm.designation}
                  onChange={(e) => setStaffForm({ ...staffForm, designation: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Phone</label>
                <input
                  type="text"
                  placeholder="+91 ..."
                  value={staffForm.phone}
                  onChange={(e) => setStaffForm({ ...staffForm, phone: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
                />
              </div>
            </div>

            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Link Existing App User (Optional)
              </label>
              <select
                value={staffForm.linked_user_id}
                onChange={(e) => setStaffForm({ ...staffForm, linked_user_id: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              >
                <option value="">-- Non-login workshop staff --</option>
                {workspace.linkedUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} {u.is_super_admin_protected ? '(Super Admin)' : u.is_active ? '' : '(Inactive)'}
                  </option>
                ))}
              </select>
            </div>

            <label className="flex items-center gap-2 cursor-pointer text-stone-700 font-semibold">
              <input
                type="checkbox"
                checked={staffForm.is_active}
                onChange={(e) => setStaffForm({ ...staffForm, is_active: e.target.checked })}
                className="rounded border-stone-300 text-[#7c2d12] focus:ring-[#7c2d12]"
              />
              Active in Hardware Issue &amp; Return recipient directory
            </label>

            <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setAddOpen(false)}
                className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
              >
                Close
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Saving...' : staffForm.id ? 'Update Workshop Staff' : 'Save Workshop Staff'}
              </button>
            </div>
          </form>
        </HardwareModal>
      )}
    </div>
  );
}
