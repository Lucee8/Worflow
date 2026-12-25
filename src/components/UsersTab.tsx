/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { User, UserRole, UserStatus, AuditLog } from '../types';
import { generateUUID } from '../db/store';
import { formatLastSeenIST, parseLastSeenTimestamp } from '../utils/lastSeen';
import {
  canViewStaffPresence,
  subscribeAllStaffPresence,
  subscribeRealtimeServerTimeOffset,
  resolveStaffPresenceFromMap,
  type PresenceMapByUid,
} from '../db/presenceService';
import {
  Users,
  PlusCircle,
  Search,
  Edit2,
  ShieldAlert,
  Check,
  X,
  KeyRound,
  Lock,
  CheckCircle2,
  Trash2,
  History,
  Shield,
  Eye,
  EyeOff,
  UserCheck,
  Mail,
  LogOut,
  Power,
} from 'lucide-react';
import {
  canAssignStaffRole,
  canDeactivateStaffTarget,
  canDeleteStaffTarget,
  canManageStaffCredentials,
  canManageStaffTarget,
  isOwnerEmail,
  isProtectedSuperAdminTarget,
  isSuperAdminUser,
} from '../permissions';
import {
  getDisplayContactEmail,
  getDisplayLoginId,
  isInternalSyntheticAuthEmail,
  normalizeLoginId,
  suggestLoginIdFromUser,
  validateAssignedLoginId,
} from '../db/loginIdUtils';
import {
  assignUserRoleRemote,
  changeOwnPasswordRemote,
  createStaffAccountRemote,
  deactivateStaffAccountRemote,
  formatChangePasswordError,
  formatStaffLifecycleError,
  formatStaffLifecyclePartialFailures,
  formatStaffPasswordUpdateError,
  reactivateStaffAccountRemote,
  revokeStaffSessionsRemote,
  setStaffLoginPasswordRemote,
  staffAccountSummaryToUser,
  updateStaffAccountRemote,
  validateStaffPasswordPolicy,
  type StaffLifecycleInactiveStatus,
  type StaffLifecyclePartialFailure,
} from '../db/staffAuthService';
import RoleManagementPanel from './RoleManagementPanel';
import {
  BUILT_IN_ROLE_DEFINITIONS,
  getCustomRoleLabel,
  type CustomRoleDefinition,
} from '../rbac';

interface DeleteUserActionResult {
  ok: boolean;
  error?: string;
  warning?: string;
}

interface UsersTabProps {
  users: User[];
  auditLogs?: AuditLog[];
  onAddUser: (user: User) => void | Promise<void>;
  onUpdateUser: (updatedUser: User) => void | Promise<void>;
  onDeleteUser: (userId: string) => void | Promise<void | DeleteUserActionResult>;
  onUserSyncedFromServer?: (user: User, isNew: boolean) => void;
  currentUser: User;
  customRoles?: CustomRoleDefinition[];
  onRolesChanged?: (roles: CustomRoleDefinition[]) => void;
}

export default function UsersTab({ 
  users, 
  auditLogs = [],
  onAddUser: _onAddUser, 
  onUpdateUser: _onUpdateUser, 
  onDeleteUser, 
  onUserSyncedFromServer,
  currentUser,
  customRoles = [],
  onRolesChanged,
}: UsersTabProps) {
  const [searchTerm, setSearchTerm] = React.useState('');
  const [roleFilter, setRoleFilter] = React.useState<string>('All Roles');
  const [statusFilter, setStatusFilter] = React.useState<string>('All Statuses');
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = React.useState<string | null>(null);
  const [confirmToggleStatusId, setConfirmToggleStatusId] = React.useState<string | null>(null);
  const [revokingUserId, setRevokingUserId] = React.useState<string | null>(null);
  const [togglingUserId, setTogglingUserId] = React.useState<string | null>(null);
  const [activeSubTab, setActiveSubTab] = React.useState<'users' | 'roles' | 'audit_logs'>('users');
  const [localRoles, setLocalRoles] = React.useState<CustomRoleDefinition[]>(
    customRoles.length ? customRoles : BUILT_IN_ROLE_DEFINITIONS
  );
  React.useEffect(() => {
    if (customRoles.length > 0) setLocalRoles(customRoles);
  }, [customRoles]);
  const handleRolesUpdated = React.useCallback(
    (next: CustomRoleDefinition[]) => {
      setLocalRoles(next);
      onRolesChanged?.(next);
    },
    [onRolesChanged]
  );
  const activeCustomOnlyRoles = React.useMemo(
    () => localRoles.filter((r) => !r.isSystem && r.isActive),
    [localRoles]
  );
  const [resetFeedback, setResetFeedback] = React.useState<{ email: string; status: 'success' | 'error'; message: string } | null>(null);
  const [presenceMap, setPresenceMap] = React.useState<PresenceMapByUid>({});
  const [presenceNowMs, setPresenceNowMs] = React.useState<number>(() => Date.now());
  const [serverTimeOffsetMs, setServerTimeOffsetMs] = React.useState<number>(0);
  const [presenceError, setPresenceError] = React.useState<string | null>(null);
  const isSuperAdmin = isSuperAdminUser(currentUser);
  const canAssignSuperAdmin = canAssignStaffRole(currentUser, 'super_admin');

  // Subscribe to RTDB live staff presence only while Staff Directory is mounted for authorized Admin users
  React.useEffect(() => {
    if (!canViewStaffPresence(currentUser)) {
      setPresenceMap({});
      setPresenceError('Access denied: Staff presence visibility requires an active Admin account.');
      return;
    }

    const unsubOffset = subscribeRealtimeServerTimeOffset((offsetMs) => {
      setServerTimeOffsetMs(offsetMs);
    });

    const unsubPresence = subscribeAllStaffPresence(
      (nextMap) => {
        setPresenceMap(nextMap);
        setPresenceError(null);
      },
      (err) => {
        setPresenceError(err.message);
      },
      currentUser
    );

    const staleRefreshTimer = setInterval(() => {
      setPresenceNowMs(Date.now());
    }, 15_000);

    return () => {
      unsubOffset();
      unsubPresence();
      clearInterval(staleRefreshTimer);
    };
  }, [currentUser?.id, currentUser?.role, currentUser?.status, currentUser?.is_active]);

  // Auto-reset user deletion confirmation after 4 seconds
  React.useEffect(() => {
    if (confirmDeleteId) {
      const timer = setTimeout(() => setConfirmDeleteId(null), 4000);
      return () => clearTimeout(timer);
    }
  }, [confirmDeleteId]);

  // Auto-reset session revocation confirmation after 5 seconds
  React.useEffect(() => {
    if (confirmRevokeId) {
      const timer = setTimeout(() => setConfirmRevokeId(null), 5000);
      return () => clearTimeout(timer);
    }
  }, [confirmRevokeId]);

  // Auto-reset activate/deactivate confirmation after 5 seconds
  React.useEffect(() => {
    if (confirmToggleStatusId) {
      const timer = setTimeout(() => setConfirmToggleStatusId(null), 5000);
      return () => clearTimeout(timer);
    }
  }, [confirmToggleStatusId]);

  const handleQuickToggleStatus = async (target: User) => {
    const currentStatus = (target.status || (target.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
    const isCurrentlyActive = currentStatus === 'ACTIVE';

    if (target.id === currentUser.id && isCurrentlyActive) {
      setResetFeedback({
        email: getDisplayLoginId(target) || target.email,
        status: 'error',
        message: 'Security Protection: You cannot deactivate your own active account.',
      });
      return;
    }
    if (isCurrentlyActive && !canDeactivateStaffTarget(currentUser, target)) {
      setResetFeedback({
        email: getDisplayLoginId(target) || target.email,
        status: 'error',
        message: 'Permission denied. You are not authorized to deactivate this account.',
      });
      return;
    }
    if (!isCurrentlyActive && !canManageStaffTarget(currentUser, target)) {
      setResetFeedback({
        email: getDisplayLoginId(target) || target.email,
        status: 'error',
        message: 'Permission denied. Only an active Super Admin can reactivate this account.',
      });
      return;
    }

    setConfirmToggleStatusId(null);
    setTogglingUserId(target.id);
    const idempotencyKey = `sts_${generateUUID().replace(/-/g, '').slice(0, 16)}`;
    try {
      if (isCurrentlyActive) {
        const res = await deactivateStaffAccountRemote({
          userId: target.id,
          status: 'INACTIVE',
          reason: 'Deactivated from Staff Directory',
          idempotencyKey,
        });
        if (onUserSyncedFromServer) {
          onUserSyncedFromServer({ ...target, status: res.status, is_active: false }, false);
        }
        const partialWarning = formatStaffLifecyclePartialFailures(res.partialFailures);
        setResetFeedback({
          email: getDisplayLoginId(target) || target.email,
          status: partialWarning ? 'error' : 'success',
          message: partialWarning
            ? `Deactivated ${target.name}. ${partialWarning}`
            : `Deactivated ${target.name} and revoked active sessions.`,
        });
        if (!partialWarning) setTimeout(() => setResetFeedback(null), 5000);
      } else {
        const res = await reactivateStaffAccountRemote({
          userId: target.id,
          reason: 'Reactivated from Staff Directory',
          idempotencyKey,
        });
        if (onUserSyncedFromServer) {
          onUserSyncedFromServer({ ...target, status: 'ACTIVE', is_active: true }, false);
        }
        const partialWarning = formatStaffLifecyclePartialFailures(res.partialFailures);
        setResetFeedback({
          email: getDisplayLoginId(target) || target.email,
          status: partialWarning ? 'error' : 'success',
          message: partialWarning
            ? `Reactivated ${target.name}. ${partialWarning}`
            : `Reactivated ${target.name}. They can sign in again.`,
        });
        if (!partialWarning) setTimeout(() => setResetFeedback(null), 5000);
      }
    } catch (err) {
      setResetFeedback({
        email: getDisplayLoginId(target) || target.email,
        status: 'error',
        message: formatStaffLifecycleError(
          err,
          isCurrentlyActive ? `deactivate ${target.name}` : `reactivate ${target.name}`
        ),
      });
    } finally {
      setTogglingUserId(null);
    }
  };

  const handleRevokeSessions = async (target: User) => {
    if (!canManageStaffTarget(currentUser, target)) {
      setResetFeedback({
        email: getDisplayLoginId(target) || target.email,
        status: 'error',
        message: 'Permission denied. Only an active Super Admin can revoke sessions for Super Admin or Owner accounts.',
      });
      return;
    }
    setConfirmRevokeId(null);
    setRevokingUserId(target.id);
    try {
      const res = await revokeStaffSessionsRemote({
        userId: target.id,
        reason: 'Manual session revocation from User Management',
      });
      const partialWarning = formatStaffLifecyclePartialFailures(res.partialFailures);
      if (partialWarning) {
        setResetFeedback({
          email: getDisplayLoginId(target) || target.email,
          status: 'error',
          message: `Session revocation attempted for ${target.name}. ${partialWarning}`,
        });
      } else if (res.reason === 'no_auth_uid') {
        setResetFeedback({
          email: getDisplayLoginId(target) || target.email,
          status: 'error',
          message: `${target.name} does not have an active Firebase Auth identity linked yet.`,
        });
      } else {
        setResetFeedback({
          email: getDisplayLoginId(target) || target.email,
          status: 'success',
          message: `Revoked active sessions and refreshed security claims for ${target.name}. They must sign in again on active devices.`,
        });
        setTimeout(() => setResetFeedback(null), 5000);
      }
    } catch (err) {
      setResetFeedback({
        email: getDisplayLoginId(target) || target.email,
        status: 'error',
        message: formatStaffLifecycleError(err, `revoke sessions for ${target.name}`),
      });
    } finally {
      setRevokingUserId(null);
    }
  };

  // Modular user model edits
  const [editingUser, setEditingUser] = React.useState<User | null>(null);
  const [showAddModal, setShowAddModal] = React.useState(false);

  // Form states
  const [fullName, setFullName] = React.useState('');
  const [userLoginId, setUserLoginId] = React.useState('');
  const [userEmail, setUserEmail] = React.useState('');
  const [userRole, setUserRole] = React.useState<UserRole>('carpenter');
  const [initials, setInitials] = React.useState('');
  const [userStatus, setUserStatus] = React.useState<UserStatus>('ACTIVE');
  const [userPhone, setUserPhone] = React.useState('');
  const [userDepartment, setUserDepartment] = React.useState('');
  const [userHourlyRate, setUserHourlyRate] = React.useState('');
  const [userNotes, setUserNotes] = React.useState('');
  const [customMrpAccess, setCustomMrpAccess] = React.useState(false);
  const [loginPassword, setLoginPassword] = React.useState('');
  const [mustChangePassword, setMustChangePassword] = React.useState(true);
  const [showLoginPassword, setShowLoginPassword] = React.useState(false);
  const [passwordUpdateError, setPasswordUpdateError] = React.useState<string | null>(null);
  const [isSavingUserEdit, setIsSavingUserEdit] = React.useState(false);
  const createIdempotencyKeyRef = React.useRef<string>('');
  const editIdempotencyKeyRef = React.useRef<string>('');
  const statusIdempotencyKeyRef = React.useRef<string>('');

  // Self-service password change modal state
  const [showMyPasswordModal, setShowMyPasswordModal] = React.useState(false);
  const [myCurrentPassword, setMyCurrentPassword] = React.useState('');
  const [myNewPassword, setMyNewPassword] = React.useState('');
  const [myConfirmPassword, setMyConfirmPassword] = React.useState('');
  const [showMyPasswords, setShowMyPasswords] = React.useState(false);
  const [myPasswordError, setMyPasswordError] = React.useState<string | null>(null);
  const [isChangingMyPassword, setIsChangingMyPassword] = React.useState(false);

  const resetMyPasswordModal = () => {
    setMyCurrentPassword('');
    setMyNewPassword('');
    setMyConfirmPassword('');
    setShowMyPasswords(false);
    setMyPasswordError(null);
    setShowMyPasswordModal(false);
  };

  const handleChangeMyPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isChangingMyPassword) return;
    setMyPasswordError(null);
    if (!myCurrentPassword) {
      setMyPasswordError('Please enter your current password.');
      return;
    }
    const policy = validateStaffPasswordPolicy(myNewPassword);
    if (!policy.valid) {
      setMyPasswordError(policy.error || 'New password does not meet security requirements.');
      return;
    }
    if (myNewPassword !== myConfirmPassword) {
      setMyPasswordError('New password and confirmation do not match.');
      return;
    }
    if (myNewPassword === myCurrentPassword) {
      setMyPasswordError('New password must be different from your current password.');
      return;
    }
    setIsChangingMyPassword(true);
    try {
      await changeOwnPasswordRemote({
        currentPassword: myCurrentPassword,
        newPassword: myNewPassword,
      });
      resetMyPasswordModal();
      setResetFeedback({
        email: getDisplayLoginId(currentUser) || currentUser.email,
        status: 'success',
        message: 'Your password was updated. Please sign in again if prompted on other devices.',
      });
      setTimeout(() => setResetFeedback(null), 5000);
    } catch (err) {
      setMyPasswordError(formatChangePasswordError(err));
    } finally {
      setIsChangingMyPassword(false);
    }
  };

  // Compute metric cards
  const totalUsers = users.length;
  const activeUsersCount = users.filter((u) => (u.status || (u.is_active ? 'ACTIVE' : 'INACTIVE')) === 'ACTIVE').length;
  const inactiveUsersCount = totalUsers - activeUsersCount;
  const rolesCount = new Set(users.map((u) => u.role)).size;
  const effectiveServerNowMs = presenceNowMs + serverTimeOffsetMs;
  const onlineStaffCount = users.filter((u) =>
    resolveStaffPresenceFromMap(u, presenceMap, effectiveServerNowMs).isOnline
  ).length;

  // Filter users list
  const filteredUsers = users.filter((user) => {
    const currentStatus = (user.status || (user.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
    const q = searchTerm.trim().toLowerCase();
    const loginIdDisplay = getDisplayLoginId(user).toLowerCase();
    const contactEmailDisplay = getDisplayContactEmail(user).toLowerCase();
    const matchesSearch =
      !q ||
      user.name.toLowerCase().includes(q) ||
      loginIdDisplay.includes(q) ||
      contactEmailDisplay.includes(q) ||
      user.email.toLowerCase().includes(q);

    const matchesRole =
      roleFilter === 'All Roles' ||
      user.role === roleFilter ||
      user.custom_role_id === roleFilter ||
      (roleFilter === 'cnc_workshop' && user.role === 'cnc_manager');

    let matchesStatus = true;
    if (statusFilter !== 'All Statuses') {
      matchesStatus = currentStatus === statusFilter.toUpperCase();
    }

    return matchesSearch && matchesRole && matchesStatus;
  });

  const handleEditClick = (u: User) => {
    if (!canManageStaffTarget(currentUser, u)) {
      setResetFeedback({
        email: getDisplayLoginId(u) || u.email,
        status: 'error',
        message: 'Permission denied. Only an active Super Admin can modify Super Admin or Owner accounts.',
      });
      return;
    }
    setEditingUser(u);
    setFullName(u.name);
    setUserLoginId(getDisplayLoginId(u));
    setUserEmail(getDisplayContactEmail(u));
    setUserRole(u.role);
    setInitials(u.initials);
    setUserStatus(u.status || (u.is_active ? 'ACTIVE' : 'INACTIVE'));
    setUserPhone(u.phone || '');
    setUserDepartment(u.department || '');
    setUserHourlyRate(
      typeof u.hourly_rate === 'number' && Number.isFinite(u.hourly_rate) ? String(u.hourly_rate) : ''
    );
    setUserNotes(u.notes || '');
    const existingPerms = Array.isArray(u.permissions)
      ? u.permissions.map((p) => String(p).trim().toLowerCase())
      : [];
    setCustomMrpAccess(existingPerms.includes('mrp') || existingPerms.includes('*'));
    setLoginPassword('');
    setMustChangePassword(true);
    setShowLoginPassword(false);
    setPasswordUpdateError(null);
    setIsSavingUserEdit(false);
    editIdempotencyKeyRef.current = `upd_${generateUUID().replace(/-/g, '').slice(0, 16)}`;
    statusIdempotencyKeyRef.current = `sts_${generateUUID().replace(/-/g, '').slice(0, 16)}`;
    setShowAddModal(false);
  };

  const startAddNewUser = () => {
    setEditingUser(null);
    setFullName('');
    setUserLoginId('');
    setUserEmail('');
    setUserRole('carpenter');
    setInitials('');
    setUserStatus('ACTIVE');
    setUserPhone('');
    setUserDepartment('');
    setUserHourlyRate('');
    setUserNotes('');
    setCustomMrpAccess(false);
    setLoginPassword('');
    setMustChangePassword(true);
    setShowLoginPassword(false);
    setPasswordUpdateError(null);
    setIsSavingUserEdit(false);
    createIdempotencyKeyRef.current = `crt_${generateUUID().replace(/-/g, '').slice(0, 16)}`;
    setShowAddModal(true);
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingUserEdit) return;
    setPasswordUpdateError(null);

    if (!fullName.trim() || !userLoginId.trim() || !initials.trim()) {
      setPasswordUpdateError('Name, Login ID, and 2-character initials are required.');
      return;
    }

    if (initials.trim().length !== 2) {
      setPasswordUpdateError('Initials must be exactly 2 uppercase characters.');
      return;
    }

    const loginIdClean = userLoginId.trim();
    const loginIdNormalized = normalizeLoginId(loginIdClean);
    const loginIdError = validateAssignedLoginId(loginIdNormalized);
    if (loginIdError) {
      setPasswordUpdateError(loginIdError);
      return;
    }

    const duplicateLoginId = users.find(
      (u) => normalizeLoginId(getDisplayLoginId(u)) === loginIdNormalized
    );
    if (duplicateLoginId) {
      setPasswordUpdateError(
        `Login ID "${loginIdNormalized}" is already assigned to ${duplicateLoginId.name}. Every Login ID must be unique.`
      );
      return;
    }

    if (!canAssignStaffRole(currentUser, userRole)) {
      setPasswordUpdateError('Permission denied. Only an active Super Admin can assign the Super Admin role.');
      return;
    }

    const emailClean = userEmail.trim().toLowerCase();
    if (emailClean) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)) {
        setPasswordUpdateError('Contact email format is invalid.');
        return;
      }
      if (emailClean.endsWith('@example.com') || isInternalSyntheticAuthEmail(emailClean)) {
        setPasswordUpdateError('Placeholder or internal synthetic emails cannot be set as contact email. Leave it blank to use the assigned Login ID.');
        return;
      }
      if (!isSuperAdmin && isOwnerEmail(emailClean)) {
        setPasswordUpdateError('Permission denied. The Owner email address is reserved.');
        return;
      }
      const existingEmail = users.find((u) => (u.email || '').trim().toLowerCase() === emailClean);
      if (existingEmail) {
        setPasswordUpdateError(`Contact email "${emailClean}" is already used by ${existingEmail.name}.`);
        return;
      }
    }

    const departmentClean = userDepartment.trim();
    if (departmentClean.length > 64) {
      setPasswordUpdateError('Department cannot exceed 64 characters.');
      return;
    }

    const hourlyRateRaw = userHourlyRate.trim();
    let hourlyRateValue: number | undefined;
    if (hourlyRateRaw) {
      const parsed = Number(hourlyRateRaw);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
        setPasswordUpdateError('Hourly rate must be a valid number between 0 and 1,000,000.');
        return;
      }
      hourlyRateValue = parsed;
    }

    const notesClean = userNotes.trim();
    if (notesClean.length > 1000) {
      setPasswordUpdateError('Notes cannot exceed 1,000 characters.');
      return;
    }

    const canSetNewUserCredentials = canManageStaffCredentials(currentUser);
    const hasExplicitPassword = canSetNewUserCredentials && loginPassword.length > 0;
    if (hasExplicitPassword) {
      const policy = validateStaffPasswordPolicy(loginPassword);
      if (!policy.valid) {
        setPasswordUpdateError(
          policy.error ||
            'Password must be 8 to 128 characters with at least two character types (uppercase, lowercase, numbers, or symbols).'
        );
        return;
      }
    }

    if (!createIdempotencyKeyRef.current) {
      createIdempotencyKeyRef.current = `crt_${generateUUID().replace(/-/g, '').slice(0, 16)}`;
    }
    const newUserId = 'user_' + generateUUID().split('-')[0];
    const isCustomRoleSelection = activeCustomOnlyRoles.some((r) => r.id === userRole);
    const baselineRole: UserRole = isCustomRoleSelection ? 'staff' : userRole;
    setIsSavingUserEdit(true);
    try {
      const result = await createStaffAccountRemote({
        userId: newUserId,
        name: fullName.trim(),
        loginId: loginIdClean,
        ...(emailClean ? { email: emailClean } : {}),
        role: baselineRole,
        initials: initials.trim().toUpperCase(),
        status: userStatus,
        ...(userPhone.trim() ? { phone: userPhone.trim() } : {}),
        ...(departmentClean ? { department: departmentClean } : {}),
        ...(hourlyRateValue !== undefined ? { hourlyRate: hourlyRateValue } : {}),
        ...(notesClean ? { notes: notesClean } : {}),
        ...(customMrpAccess ? { permissions: ['mrp'] } : {}),
        ...(hasExplicitPassword ? { initialPassword: loginPassword, mustChangePassword } : {}),
        idempotencyKey: createIdempotencyKeyRef.current,
      });

      let createdUser = staffAccountSummaryToUser(result.user);
      const partialFailures: StaffLifecyclePartialFailure[] = [...(result.partialFailures || [])];
      let customRoleErrorMessage: string | null = null;

      if (isCustomRoleSelection) {
        try {
          const assignRes = await assignUserRoleRemote({
            userId: createdUser.id,
            roleId: userRole,
            ...(departmentClean ? { department: departmentClean } : {}),
          });
          createdUser = {
            ...createdUser,
            role: assignRes.roleId,
            custom_role_id: assignRes.roleId,
            custom_role_name: assignRes.roleName,
            ...(assignRes.department ? { department: assignRes.department } : {}),
          };
          if (assignRes.partialFailures?.length) {
            partialFailures.push(...assignRes.partialFailures);
          }
        } catch (assignErr) {
          customRoleErrorMessage = formatStaffLifecycleError(assignErr, 'assign the selected custom role');
        }
      }

      if (onUserSyncedFromServer) {
        onUserSyncedFromServer(createdUser, true);
      }

      const partialWarning = formatStaffLifecyclePartialFailures(partialFailures);
      const hasIssue = Boolean(partialWarning || customRoleErrorMessage);
      setResetFeedback({
        email: result.loginId || loginIdNormalized,
        status: hasIssue ? 'error' : 'success',
        message: customRoleErrorMessage
          ? `Created "${createdUser.name}" (${result.loginId || loginIdNormalized}) with baseline role "staff", but custom role assignment failed: ${customRoleErrorMessage}. Reassign the role from Edit User Authorization.`
          : partialWarning
            ? `Created staff account "${createdUser.name}" (${result.loginId || loginIdNormalized}). ${partialWarning}`
            : hasExplicitPassword
              ? `Created staff account "${createdUser.name}" with Login ID "${result.loginId || loginIdNormalized}"${createdUser.custom_role_name ? ` and role "${createdUser.custom_role_name}"` : ''} and assigned password.`
              : `Created staff account "${createdUser.name}" (Login ID: ${result.loginId || loginIdNormalized})${createdUser.custom_role_name ? ` with role "${createdUser.custom_role_name}"` : ''}.`,
      });
      if (!hasIssue) {
        setTimeout(() => setResetFeedback(null), 5000);
      }
      createIdempotencyKeyRef.current = '';
      setLoginPassword('');
      setMustChangePassword(true);
      setShowLoginPassword(false);
      setShowAddModal(false);
    } catch (createErr) {
      setPasswordUpdateError(formatStaffLifecycleError(createErr, 'create this staff account'));
    } finally {
      setIsSavingUserEdit(false);
    }
  };

  const handleSaveUserEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser || isSavingUserEdit) return;
    setPasswordUpdateError(null);

    if (!fullName.trim() || !initials.trim()) {
      setPasswordUpdateError('Full Name and 2-character initials are required.');
      return;
    }

    if (initials.trim().length !== 2) {
      setPasswordUpdateError('Initials must be exactly 2 uppercase characters.');
      return;
    }

    if (!canManageStaffTarget(currentUser, editingUser)) {
      setPasswordUpdateError('Permission denied. Only an active Super Admin can modify Super Admin or Owner accounts.');
      return;
    }

    if (userRole !== editingUser.role && !canAssignStaffRole(currentUser, userRole)) {
      setPasswordUpdateError('Permission denied. Only an active Super Admin can assign the Super Admin role.');
      return;
    }

    // Safety guard: prevent self-demotion or self-locking
    if (editingUser.id === currentUser.id && userStatus !== 'ACTIVE') {
      setPasswordUpdateError('Security Protection: You cannot suspend or deactivate your own active account.');
      return;
    }

    const previousStatus = (editingUser.status || (editingUser.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase() as UserStatus;
    const statusChanged = previousStatus !== userStatus;
    if (
      previousStatus === 'ACTIVE' &&
      userStatus !== 'ACTIVE' &&
      !canDeactivateStaffTarget(currentUser, editingUser)
    ) {
      setPasswordUpdateError('Permission denied. You are not authorized to deactivate this account.');
      return;
    }

    const canManageEditingCredentials = canManageStaffCredentials(currentUser, editingUser);
    const previousLoginIdNormalized = normalizeLoginId(getDisplayLoginId(editingUser));
    const loginIdClean = userLoginId.trim();
    const loginIdNormalized = normalizeLoginId(loginIdClean);
    const hasExplicitNewPassword = canManageEditingCredentials && loginPassword.length > 0;
    const loginIdChanged = Boolean(loginIdNormalized) && loginIdNormalized !== previousLoginIdNormalized;

    if (loginIdClean || hasExplicitNewPassword) {
      const loginIdError = validateAssignedLoginId(loginIdNormalized);
      if (loginIdError) {
        setPasswordUpdateError(loginIdError);
        return;
      }
      const duplicateLoginId = users.find(
        (u) =>
          u.id !== editingUser.id &&
          normalizeLoginId(getDisplayLoginId(u)) === loginIdNormalized
      );
      if (duplicateLoginId) {
        setPasswordUpdateError(
          `Login ID "${loginIdNormalized}" is already assigned to ${duplicateLoginId.name}. Every Login ID must be unique.`
        );
        return;
      }
    }

    const emailClean = userEmail.trim().toLowerCase();
    const previousContactEmail = getDisplayContactEmail(editingUser).trim().toLowerCase();
    const emailChanged = emailClean !== previousContactEmail;
    if (emailClean) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)) {
        setPasswordUpdateError('Contact email format is invalid.');
        return;
      }
      if (emailClean.endsWith('@example.com') || isInternalSyntheticAuthEmail(emailClean)) {
        setPasswordUpdateError('Placeholder or internal synthetic emails cannot be set as contact email. Leave it blank to use the assigned Login ID.');
        return;
      }
      if (!isSuperAdmin && isOwnerEmail(emailClean) && !isOwnerEmail(editingUser.email)) {
        setPasswordUpdateError('Permission denied. The Owner email address is reserved.');
        return;
      }
      const duplicateEmail = users.find(
        (u) => u.id !== editingUser.id && (u.email || '').trim().toLowerCase() === emailClean
      );
      if (duplicateEmail) {
        setPasswordUpdateError(
          `Contact email "${emailClean}" is already registered to ${duplicateEmail.name}.`
        );
        return;
      }
    }

    const departmentClean = userDepartment.trim();
    if (departmentClean.length > 64) {
      setPasswordUpdateError('Department cannot exceed 64 characters.');
      return;
    }

    const hourlyRateRaw = userHourlyRate.trim();
    let nextHourlyRate: number | null = null;
    if (hourlyRateRaw) {
      const parsed = Number(hourlyRateRaw);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
        setPasswordUpdateError('Hourly rate must be a valid number between 0 and 1,000,000.');
        return;
      }
      nextHourlyRate = parsed;
    }

    const notesClean = userNotes.trim();
    if (notesClean.length > 1000) {
      setPasswordUpdateError('Notes cannot exceed 1,000 characters.');
      return;
    }

    if (hasExplicitNewPassword) {
      const policy = validateStaffPasswordPolicy(loginPassword);
      if (!policy.valid) {
        setPasswordUpdateError(
          policy.error ||
            'Password must be 8 to 128 characters with at least two character types (uppercase, lowercase, numbers, or symbols).'
        );
        return;
      }
    }

    const preservedOtherPerms = Array.isArray(editingUser.permissions)
      ? editingUser.permissions
          .map((p) => String(p).trim().toLowerCase())
          .filter((p) => Boolean(p) && p !== 'mrp')
      : [];
    const nextPermissions = customMrpAccess
      ? Array.from(new Set([...preservedOtherPerms, 'mrp']))
      : preservedOtherPerms;
    const prevPermsSorted = Array.isArray(editingUser.permissions)
      ? Array.from(new Set(editingUser.permissions.map((p) => String(p).trim().toLowerCase()).filter(Boolean))).sort()
      : [];
    const nextPermsSorted = [...nextPermissions].sort();
    const permissionsChanged =
      prevPermsSorted.length !== nextPermsSorted.length ||
      prevPermsSorted.some((p, i) => p !== nextPermsSorted[i]);

    const nameChanged = fullName.trim() !== editingUser.name;
    const initialsChanged = initials.trim().toUpperCase() !== editingUser.initials;
    const roleChanged = userRole !== editingUser.role;
    const nextPhone = userPhone.trim();
    const prevPhone = (editingUser.phone || '').trim();
    const phoneChanged = nextPhone !== prevPhone;
    const prevDepartment = (editingUser.department || '').trim();
    const departmentChanged = departmentClean !== prevDepartment;
    const prevHourlyRate =
      typeof editingUser.hourly_rate === 'number' && Number.isFinite(editingUser.hourly_rate)
        ? editingUser.hourly_rate
        : null;
    const hourlyRateChanged = nextHourlyRate !== prevHourlyRate;
    const prevNotes = (editingUser.notes || '').trim();
    const notesChanged = notesClean !== prevNotes;

    const isCustomRoleSelection = activeCustomOnlyRoles.some((r) => r.id === userRole);
    const customRoleAssigned = roleChanged && isCustomRoleSelection;
    const builtInRoleChanged = roleChanged && !isCustomRoleSelection;
    const updatePayload: Parameters<typeof updateStaffAccountRemote>[0] = {
      userId: editingUser.id,
      ...(nameChanged ? { name: fullName.trim() } : {}),
      ...(loginIdChanged && loginIdClean ? { loginId: loginIdClean } : {}),
      ...(emailChanged ? { email: emailClean || null } : {}),
      ...(builtInRoleChanged ? { role: userRole } : {}),
      ...(initialsChanged ? { initials: initials.trim().toUpperCase() } : {}),
      ...(phoneChanged ? { phone: nextPhone || null } : {}),
      ...(departmentChanged ? { department: departmentClean || null } : {}),
      ...(hourlyRateChanged ? { hourlyRate: nextHourlyRate } : {}),
      ...(notesChanged ? { notes: notesClean || null } : {}),
      ...(permissionsChanged ? { permissions: nextPermissions } : {}),
    };
    const hasProfileChanges = Object.keys(updatePayload).length > 1;

    setIsSavingUserEdit(true);
    let workingUser: User = editingUser;
    const partialFailures: StaffLifecyclePartialFailure[] = [];

    try {
      // 1. Profile / role / Login ID / email / permissions update via Stage 1 callable (status handled separately below)
      if (hasProfileChanges) {
        if (!editIdempotencyKeyRef.current) {
          editIdempotencyKeyRef.current = `upd_${generateUUID().replace(/-/g, '').slice(0, 16)}`;
        }
        const updateRes = await updateStaffAccountRemote({
          ...updatePayload,
          idempotencyKey: editIdempotencyKeyRef.current,
        });
        workingUser = staffAccountSummaryToUser(updateRes.user, workingUser);
        if (builtInRoleChanged) {
          workingUser = { ...workingUser, custom_role_id: '', custom_role_name: '' };
        }
        if (departmentChanged && !departmentClean) {
          workingUser = { ...workingUser, department: undefined };
        }
        if (hourlyRateChanged && nextHourlyRate === null) {
          workingUser = { ...workingUser, hourly_rate: undefined };
        }
        if (notesChanged && !notesClean) {
          workingUser = { ...workingUser, notes: undefined };
        }
        if (updateRes.partialFailures?.length) {
          partialFailures.push(...updateRes.partialFailures);
        }
        editIdempotencyKeyRef.current = '';
      }

      // 1b. Assign custom role via dedicated RBAC backend callable
      if (customRoleAssigned) {
        const assignRes = await assignUserRoleRemote({
          userId: editingUser.id,
          roleId: userRole,
          ...(departmentClean ? { department: departmentClean } : {}),
        });
        workingUser = {
          ...workingUser,
          role: assignRes.roleId,
          custom_role_id: assignRes.roleId,
          custom_role_name: assignRes.roleName,
          ...(assignRes.department !== undefined ? { department: assignRes.department } : {}),
        };
        if (assignRes.partialFailures?.length) {
          partialFailures.push(...assignRes.partialFailures);
        }
      }

      // 2. Status transitions strictly via dedicated deactivate / reactivate Stage 1 callables
      if (statusChanged) {
        if (!statusIdempotencyKeyRef.current) {
          statusIdempotencyKeyRef.current = `sts_${generateUUID().replace(/-/g, '').slice(0, 16)}`;
        }
        if (userStatus === 'ACTIVE') {
          const reactRes = await reactivateStaffAccountRemote({
            userId: editingUser.id,
            idempotencyKey: statusIdempotencyKeyRef.current,
          });
          workingUser = { ...workingUser, status: 'ACTIVE', is_active: true };
          if (reactRes.partialFailures?.length) {
            partialFailures.push(...reactRes.partialFailures);
          }
        } else {
          const deactRes = await deactivateStaffAccountRemote({
            userId: editingUser.id,
            status: userStatus as StaffLifecycleInactiveStatus,
            idempotencyKey: statusIdempotencyKeyRef.current,
          });
          workingUser = { ...workingUser, status: deactRes.status, is_active: false };
          if (deactRes.partialFailures?.length) {
            partialFailures.push(...deactRes.partialFailures);
          }
        }
        statusIdempotencyKeyRef.current = '';
      }

      // 3. Explicit password set/reset via Phase 1 credential callable
      let passwordActionMsg: string | null = null;
      if (hasExplicitNewPassword && canManageEditingCredentials) {
        try {
          const pwRes = await setStaffLoginPasswordRemote({
            userId: workingUser.id,
            ...(loginIdNormalized ? { loginId: loginIdNormalized } : {}),
            newPassword: loginPassword,
            mustChangePassword,
          });
          workingUser = {
            ...workingUser,
            auth_uid: pwRes.uid || workingUser.auth_uid,
            password_configured: true,
            must_change_password: Boolean(pwRes.mustChangePassword),
            activation_status: 'ACTIVE',
          };
          if (pwRes.partialFailures?.length) {
            partialFailures.push(...pwRes.partialFailures);
          }
          passwordActionMsg =
            pwRes.action === 'updated_existing_uid'
              ? `Updated Login ID "${pwRes.loginId || loginIdNormalized}" and password for ${workingUser.name} (existing UID preserved).`
              : `Configured Login ID "${pwRes.loginId || loginIdNormalized}" and password for ${workingUser.name}.`;
        } catch (passwordErr) {
          if (onUserSyncedFromServer && (hasProfileChanges || customRoleAssigned || statusChanged)) {
            onUserSyncedFromServer(workingUser, false);
          }
          setPasswordUpdateError(formatStaffPasswordUpdateError(passwordErr));
          return;
        }
      }

      if (
        onUserSyncedFromServer &&
        (hasProfileChanges || customRoleAssigned || statusChanged || hasExplicitNewPassword)
      ) {
        onUserSyncedFromServer(workingUser, false);
      }

      const partialWarning = formatStaffLifecyclePartialFailures(partialFailures);
      if (partialWarning) {
        setResetFeedback({
          email: loginIdNormalized || workingUser.email,
          status: 'error',
          message: `Updated ${workingUser.name}. ${partialWarning}`,
        });
      } else if (passwordActionMsg) {
        setResetFeedback({
          email: loginIdNormalized || workingUser.email,
          status: 'success',
          message: passwordActionMsg,
        });
        setTimeout(() => setResetFeedback(null), 5000);
      } else if (statusChanged) {
        setResetFeedback({
          email: loginIdNormalized || workingUser.email,
          status: 'success',
          message: `Updated account status for ${workingUser.name} to ${userStatus}.`,
        });
        setTimeout(() => setResetFeedback(null), 5000);
      } else if (customRoleAssigned) {
        setResetFeedback({
          email: loginIdNormalized || workingUser.email,
          status: 'success',
          message: `Assigned custom role "${workingUser.custom_role_name || workingUser.role}" to ${workingUser.name}.`,
        });
        setTimeout(() => setResetFeedback(null), 5000);
      } else if (loginIdChanged) {
        setResetFeedback({
          email: loginIdNormalized,
          status: 'success',
          message: `Assigned Login ID "${loginIdNormalized}" to ${workingUser.name}.`,
        });
        setTimeout(() => setResetFeedback(null), 5000);
      } else if (hasProfileChanges) {
        setResetFeedback({
          email: loginIdNormalized || workingUser.email,
          status: 'success',
          message: `Updated profile settings for ${workingUser.name}.`,
        });
        setTimeout(() => setResetFeedback(null), 5000);
      }

      setLoginPassword('');
      setMustChangePassword(true);
      setShowLoginPassword(false);
      setEditingUser(null);
    } catch (updateErr) {
      if (onUserSyncedFromServer && workingUser !== editingUser) {
        onUserSyncedFromServer(workingUser, false);
      }
      setPasswordUpdateError(formatStaffLifecycleError(updateErr, 'update this staff account'));
    } finally {
      setIsSavingUserEdit(false);
    }
  };

  return (
    <div id="users-management-tab" className="space-y-6">
      
      {/* Page Title & Controls */}
      <div className="flex justify-between items-center flex-wrap gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-black font-display text-stone-900 tracking-tight">Access &amp; User Control</h1>
            <span className="bg-amber-100 text-amber-900 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider border border-amber-200">
              Admin Only
            </span>
          </div>
          <p className="text-stone-500 text-xs mt-1">
            Private management directory, role-based authorization, and security audit logs
          </p>
        </div>

        <div className="flex items-center gap-2">
          {/* Sub-tab switcher */}
          <div className="bg-stone-200/80 p-1 rounded-xl flex items-center gap-1 text-xs font-bold">
            <button
              id="subtab-users-btn"
              onClick={() => setActiveSubTab('users')}
              className={`px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 cursor-pointer ${
                activeSubTab === 'users' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              <Users size={13} />
              <span>Staff Directory ({totalUsers})</span>
            </button>
            <button
              id="subtab-roles-btn"
              onClick={() => setActiveSubTab('roles')}
              className={`px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 cursor-pointer ${
                activeSubTab === 'roles' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              <Shield size={13} />
              <span>Roles &amp; Permissions ({localRoles.length})</span>
            </button>
            <button
              id="subtab-audit-btn"
              onClick={() => setActiveSubTab('audit_logs')}
              className={`px-3 py-1.5 rounded-lg transition flex items-center gap-1.5 cursor-pointer ${
                activeSubTab === 'audit_logs' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              <History size={13} />
              <span>Audit Logs ({auditLogs.length})</span>
            </button>
          </div>

          <button
            id="change-my-password-btn"
            type="button"
            onClick={() => {
              setMyPasswordError(null);
              setShowMyPasswordModal(true);
            }}
            className="flex items-center gap-1.5 bg-white hover:bg-stone-50 text-stone-700 font-bold py-2.5 px-3.5 rounded-xl border border-stone-200 shadow-xs transition text-xs cursor-pointer"
            title="Change your own account password"
          >
            <KeyRound size={14} className="text-[#593622]" />
            <span>My Password</span>
          </button>

          {activeSubTab === 'users' && (
            <button
              id="add-user-btn"
              onClick={startAddNewUser}
              className="flex items-center gap-2 bg-[#593622] hover:bg-[#402414] text-white font-bold py-2.5 px-4 rounded-xl shadow transition text-xs cursor-pointer"
            >
              <PlusCircle size={15} />
              Add Authorized User
            </button>
          )}
        </div>
      </div>

      {/* Feedback Notification */}
      {resetFeedback && (
        <div
          className={`border p-3.5 rounded-xl flex items-center justify-between text-xs font-semibold ${
            resetFeedback.status === 'error'
              ? 'bg-rose-50 border-rose-200 text-rose-900'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {resetFeedback.status === 'error' ? (
              <ShieldAlert size={16} className="text-rose-600 shrink-0" />
            ) : (
              <CheckCircle2 size={16} className="text-emerald-600 shrink-0" />
            )}
            <span>{resetFeedback.message}</span>
          </div>
          <button
            onClick={() => setResetFeedback(null)}
            className={
              resetFeedback.status === 'error'
                ? 'text-rose-700 hover:text-rose-900'
                : 'text-emerald-700 hover:text-emerald-900'
            }
          >
            <X size={14} />
          </button>
        </div>
      )}

      {activeSubTab === 'users' ? (
        <>
          {/* KPI Counters row */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-xs flex items-center justify-between">
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase font-mono tracking-wider">Total Users</span>
                <strong className="text-xl font-bold font-display text-stone-800 tracking-tight mt-0.5 block">{totalUsers}</strong>
              </div>
              <div className="bg-stone-50 text-stone-500 p-2.5 rounded-lg border border-stone-150">
                <Users size={16} />
              </div>
            </div>

            <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-xs flex items-center justify-between">
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase font-mono tracking-wider">Active / Online Now</span>
                <div className="flex items-baseline gap-2 mt-0.5">
                  <strong className="text-xl font-bold font-display text-green-700 tracking-tight">{activeUsersCount}</strong>
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">
                    {onlineStaffCount} Online
                  </span>
                </div>
              </div>
              <div className="bg-green-50 text-green-700 p-2.5 rounded-lg border border-green-150">
                <Check size={17} />
              </div>
            </div>

            <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-xs flex items-center justify-between">
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase font-mono tracking-wider">Inactive / Suspended</span>
                <strong className="text-xl font-bold font-display text-stone-800 tracking-tight mt-0.5 block text-rose-700">{inactiveUsersCount}</strong>
              </div>
              <div className="bg-rose-50 text-rose-700 p-2.5 rounded-lg border border-rose-150">
                <ShieldAlert size={17} />
              </div>
            </div>

            <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-xs flex items-center justify-between">
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase font-mono tracking-wider">Roles Active</span>
                <strong className="text-xl font-bold font-display text-stone-800 tracking-tight mt-0.5 block">{rolesCount}</strong>
              </div>
              <div className="bg-[#fcf8f2] text-amber-700 p-2.5 rounded-lg border border-amber-200/40">
                <Shield size={17} />
              </div>
            </div>
          </div>

          {/* Filter Bar */}
          <div className="bg-white p-4 rounded-2xl border border-stone-200/80 shadow-xs flex flex-col sm:flex-row gap-3">
            <div className="flex-1 relative">
              <Search className="absolute left-3.5 top-3.5 text-stone-400" size={15} />
              <input
                id="search-users-input"
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search by staff name, Login ID, or contact email..."
                className="w-full pl-9 pr-3 py-2.5 bg-stone-50 border border-stone-200 focus:border-[#593622] rounded-xl text-xs focus:outline-none transition font-semibold"
              />
            </div>

            <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
              <select
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
                className="px-3.5 py-2.5 bg-stone-50 border border-stone-200 rounded-xl text-xs font-semibold text-stone-700 focus:outline-none focus:border-[#593622] transition shrink-0 min-w-[140px]"
              >
                <option value="All Roles">All Roles</option>
                <option value="super_admin">Super Admin</option>
                <option value="admin">Administrator</option>
                <option value="manager">Manager</option>
                <option value="wood_tab_manager">Wood Tab Manager</option>
                <option value="cnc_workshop">CNC Workshop</option>
                <option value="cnc_operator">CNC Operator</option>
                <option value="carpenter">Carpenter</option>
                <option value="polish_person">Polish Person</option>
                <option value="qc_staff">QC Staff</option>
                <option value="staff">Staff</option>
                {activeCustomOnlyRoles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} (Custom)
                  </option>
                ))}
              </select>

              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="px-3.5 py-2.5 bg-stone-50 border border-stone-200 rounded-xl text-xs font-semibold text-stone-700 focus:outline-none focus:border-[#593622] transition shrink-0 min-w-[130px]"
              >
                <option value="All Statuses">All Statuses</option>
                <option value="ACTIVE">ACTIVE</option>
                <option value="INACTIVE">INACTIVE</option>
                <option value="SUSPENDED">SUSPENDED</option>
                <option value="LOCKED">LOCKED</option>
              </select>
            </div>
          </div>

          {/* Users Table */}
          <div className="bg-white rounded-2xl border border-stone-200/80 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table id="users-data-table" className="w-full text-left text-xs text-stone-600 border-collapse">
                <thead>
                  <tr className="bg-stone-50 border-b border-stone-100 font-mono text-[10px] uppercase text-stone-400 font-black">
                    <th className="py-3 px-4">Authorized User</th>
                    <th className="py-3 px-4">Login ID &amp; Contact</th>
                    <th className="py-3 px-4">Role / Permissions</th>
                    <th className="py-3 px-4 text-center">Initials</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4">Last Seen</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 font-sans">
                  {filteredUsers.map((user) => {
                    const status = (user.status || (user.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
                    const isSelf = currentUser.id === user.id;
                    const canManageRow = canManageStaffTarget(currentUser, user);
                    const canDeleteRow = canDeleteStaffTarget(currentUser, user);
                    const isProtectedRow = isProtectedSuperAdminTarget(user);
                    const displayLoginId = getDisplayLoginId(user);
                    const displayContactEmail = getDisplayContactEmail(user);
                    const presence = resolveStaffPresenceFromMap(user, presenceMap, effectiveServerNowMs);
                    const presenceTitle = presence.isOnline
                      ? `Online (${presence.activeSessionsCount} active session${presence.activeSessionsCount > 1 ? 's' : ''}${presence.lastHeartbeatMs ? `, heartbeat ${formatLastSeenIST(presence.lastHeartbeatMs)}` : ''})`
                      : presenceError
                        ? `Offline (${presenceError})`
                        : 'Offline';

                    return (
                      <tr key={user.id} className="hover:bg-stone-50/50 transition">
                        <td className="py-3.5 px-4 font-bold text-stone-900">
                          <div className="flex items-center gap-2.5">
                            <div className="relative h-7 w-7 shrink-0">
                              <div className="h-7 w-7 rounded-full bg-[#fcf8f2] text-amber-900 font-black flex items-center justify-center text-[10px] uppercase tracking-wide border border-amber-200">
                                {user.initials}
                              </div>
                              <span
                                title={presenceTitle}
                                className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-white ${
                                  presence.isOnline ? 'bg-emerald-500' : 'bg-stone-300'
                                }`}
                              />
                            </div>
                            <div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-bold">
                                  {user.name} {isSelf ? '(You)' : ''}
                                </span>
                                <span
                                  title={presenceTitle}
                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-bold border ${
                                    presence.isOnline
                                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                      : 'bg-stone-100 text-stone-500 border-stone-200'
                                  }`}
                                >
                                  <span
                                    className={`h-1.5 w-1.5 rounded-full ${
                                      presence.isOnline ? 'bg-emerald-500' : 'bg-stone-400'
                                    }`}
                                  />
                                  {presence.isOnline ? 'Online' : 'Offline'}
                                </span>
                              </div>
                              {(user.password_configured || user.auth_uid || displayLoginId) && (
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span
                                    className={`text-[10px] font-medium flex items-center gap-1 ${
                                      user.password_configured ? 'text-emerald-600' : 'text-amber-600'
                                    }`}
                                  >
                                    <KeyRound size={10} />{' '}
                                    {user.password_configured ? 'Password Configured' : 'Password Not Set'}
                                  </span>
                                  {user.must_change_password && (
                                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 uppercase">
                                      Change Required
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="space-y-0.5">
                            {displayLoginId ? (
                              <div className="font-mono font-bold text-stone-900 flex items-center gap-1">
                                <UserCheck size={11} className="text-[#593622] shrink-0" />
                                <span>{displayLoginId}</span>
                              </div>
                            ) : (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                                Login ID unassigned
                              </span>
                            )}
                            {displayContactEmail && (
                              <div className="font-mono text-[10px] text-stone-500 flex items-center gap-1">
                                <Mail size={10} className="text-stone-400 shrink-0" />
                                <span>{displayContactEmail}</span>
                              </div>
                            )}
                          </div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="flex flex-col items-start gap-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span
                                className={`px-2 py-0.5 rounded text-[9px] font-black border uppercase tracking-wider ${
                                  user.role === 'admin' || user.role === 'super_admin'
                                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                                    : user.role === 'manager'
                                    ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                    : user.role === 'wood_tab_manager'
                                    ? 'bg-orange-50 text-orange-800 border-orange-200'
                                    : user.role === 'cnc_workshop' || user.role === 'cnc_manager' || user.role === 'cnc_operator'
                                    ? 'bg-cyan-50 text-cyan-800 border-cyan-200'
                                    : user.role === 'carpenter'
                                    ? 'bg-amber-50 text-amber-800 border-amber-250'
                                    : user.custom_role_id
                                    ? 'bg-sky-50 text-sky-800 border-sky-200'
                                    : 'bg-teal-50 text-teal-800 border-teal-200'
                                }`}
                              >
                                {user.custom_role_name
                                  ? user.custom_role_name
                                  : user.role === 'cnc_workshop' || user.role === 'cnc_manager'
                                  ? 'CNC WORKSHOP'
                                  : user.role === 'cnc_operator'
                                  ? 'CNC OPERATOR'
                                  : getCustomRoleLabel(user.role, localRoles)}
                              </span>
                              {user.custom_role_id && (
                                <span className="px-1.5 py-0.5 rounded text-[8px] font-bold uppercase tracking-wider bg-sky-50 text-sky-700 border border-sky-200">
                                  Custom
                                </span>
                              )}
                              {Array.isArray(user.permissions) && user.permissions.includes('mrp') && (
                                <span className="px-1.5 py-0.5 rounded text-[8px] font-mono font-bold uppercase bg-amber-50 text-amber-800 border border-amber-200">
                                  mrp
                                </span>
                              )}
                            </div>
                            {user.department && (
                              <span className="text-[10px] text-stone-500 font-medium">
                                {user.department}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 font-mono font-bold text-stone-800 text-center">{user.initials}</td>
                        <td className="py-3.5 px-4">
                          {status === 'ACTIVE' ? (
                            <span className="bg-green-50 text-green-800 border border-green-200 font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1 text-[10px]">
                              <span className="h-1.5 w-1.5 bg-green-600 rounded-full" /> ACTIVE
                            </span>
                          ) : status === 'SUSPENDED' ? (
                            <span className="bg-rose-50 text-rose-800 border border-rose-200 font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1 text-[10px]">
                              <span className="h-1.5 w-1.5 bg-rose-600 rounded-full" /> SUSPENDED
                            </span>
                          ) : status === 'LOCKED' ? (
                            <span className="bg-amber-50 text-amber-800 border border-amber-200 font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1 text-[10px]">
                              <span className="h-1.5 w-1.5 bg-amber-600 rounded-full" /> LOCKED
                            </span>
                          ) : (
                            <span className="bg-stone-100 text-stone-600 border border-stone-200 font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1 text-[10px]">
                              <span className="h-1.5 w-1.5 bg-stone-400 rounded-full" /> INACTIVE
                            </span>
                          )}
                        </td>
                        <td
                          className="py-3.5 px-4 font-mono text-stone-400 text-[10px]"
                          title={
                            parseLastSeenTimestamp(user.last_seen)
                              ? `${formatLastSeenIST(user.last_seen)} (IST)`
                              : 'Never active yet'
                          }
                        >
                          {formatLastSeenIST(user.last_seen)}
                        </td>
                        <td className="py-3.5 px-4 text-right shrink-0">
                          <div className="flex items-center justify-end gap-1.5">
                            {/* Edit User */}
                            {canManageRow ? (
                              <button
                                type="button"
                                onClick={() => handleEditClick(user)}
                                className="bg-stone-100 hover:bg-[#593622] hover:text-white p-1.5 rounded-lg text-stone-600 transition cursor-pointer"
                                title="Edit User Authorization & Credentials"
                              >
                                <Edit2 size={12} strokeWidth={2.5} />
                              </button>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[9px] font-bold uppercase tracking-wider bg-stone-100 text-stone-400 border border-stone-200 select-none"
                                title={isProtectedRow ? 'Protected Super Admin / Owner account' : 'Read-only account'}
                              >
                                <Lock size={10} /> Protected
                              </span>
                            )}

                            {/* Quick Activate / Deactivate */}
                            {canManageRow && !isSelf && (
                              confirmToggleStatusId === user.id ? (
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={togglingUserId === user.id}
                                    onClick={() => handleQuickToggleStatus(user)}
                                    className={`${
                                      status === 'ACTIVE'
                                        ? 'bg-stone-700 hover:bg-stone-800'
                                        : 'bg-emerald-600 hover:bg-emerald-700'
                                    } disabled:opacity-60 text-white font-mono px-2 py-1 text-[9px] font-black rounded uppercase shadow-sm cursor-pointer transition whitespace-nowrap`}
                                  >
                                    {togglingUserId === user.id
                                      ? '...'
                                      : status === 'ACTIVE'
                                      ? 'Deactivate'
                                      : 'Activate'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={togglingUserId === user.id}
                                    onClick={() => setConfirmToggleStatusId(null)}
                                    className="bg-stone-100 hover:bg-stone-200 text-stone-600 px-2 py-1 text-[9px] font-bold rounded uppercase cursor-pointer transition whitespace-nowrap"
                                  >
                                    No
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={togglingUserId === user.id}
                                  onClick={() => setConfirmToggleStatusId(user.id)}
                                  className={`p-1.5 rounded-lg transition cursor-pointer disabled:opacity-50 ${
                                    status === 'ACTIVE'
                                      ? 'bg-stone-100 hover:bg-stone-700 hover:text-white text-stone-600'
                                      : 'bg-emerald-50 hover:bg-emerald-600 hover:text-white text-emerald-700'
                                  }`}
                                  title={status === 'ACTIVE' ? 'Deactivate Account & Revoke Sessions' : 'Reactivate Account'}
                                >
                                  <Power size={12} strokeWidth={2.5} />
                                </button>
                              )
                            )}

                            {/* Revoke Sessions & Re-Sync Claims */}
                            {canManageRow && Boolean(user.auth_uid) && (
                              confirmRevokeId === user.id ? (
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={revokingUserId === user.id}
                                    onClick={() => handleRevokeSessions(user)}
                                    className="bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white font-mono px-2 py-1 text-[9px] font-black rounded uppercase shadow-sm cursor-pointer transition whitespace-nowrap"
                                    title="Confirm revoking all active sessions and re-syncing claims"
                                  >
                                    {revokingUserId === user.id ? 'Revoking...' : 'Revoke'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={revokingUserId === user.id}
                                    onClick={() => setConfirmRevokeId(null)}
                                    className="bg-stone-100 hover:bg-stone-200 text-stone-600 px-2 py-1 text-[9px] font-bold rounded uppercase cursor-pointer transition whitespace-nowrap"
                                  >
                                    No
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={revokingUserId === user.id}
                                  onClick={() => setConfirmRevokeId(user.id)}
                                  className="bg-amber-50 hover:bg-amber-600 hover:text-white disabled:opacity-50 p-1.5 rounded-lg text-amber-700 transition cursor-pointer"
                                  title="Revoke Active Sessions & Re-sync Security Claims"
                                >
                                  <LogOut size={12} strokeWidth={2.5} />
                                </button>
                              )
                            )}

                            {/* Delete User */}
                            {canDeleteRow && (
                              confirmDeleteId === user.id ? (
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      setConfirmDeleteId(null);
                                      const res = await onDeleteUser(user.id);
                                      if (res && typeof res === 'object') {
                                        if (!res.ok) {
                                          setResetFeedback({
                                            email: displayLoginId || user.email,
                                            status: 'error',
                                            message: res.error || `Unable to delete ${user.name}.`,
                                          });
                                        } else if (res.warning) {
                                          setResetFeedback({
                                            email: displayLoginId || user.email,
                                            status: 'error',
                                            message: `Archived ${user.name}. ${res.warning}`,
                                          });
                                        } else {
                                          setResetFeedback({
                                            email: displayLoginId || user.email,
                                            status: 'success',
                                            message: `Archived staff account "${user.name}".`,
                                          });
                                          setTimeout(() => setResetFeedback(null), 5000);
                                        }
                                      }
                                    }}
                                    className="bg-rose-600 hover:bg-rose-700 text-white font-mono px-2 py-1 text-[9px] font-black rounded uppercase shadow-sm cursor-pointer transition whitespace-nowrap"
                                  >
                                    Confirm
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="bg-stone-100 hover:bg-stone-200 text-stone-600 px-2 py-1 text-[9px] font-bold rounded uppercase cursor-pointer transition whitespace-nowrap"
                                  >
                                    No
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(user.id)}
                                  className="bg-rose-50 hover:bg-rose-600 hover:text-white p-1.5 rounded-lg text-rose-600 transition cursor-pointer"
                                  title="Revoke and Delete User Record"
                                >
                                  <Trash2 size={12} strokeWidth={2.5} />
                                </button>
                              )
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : activeSubTab === 'roles' ? (
        <RoleManagementPanel
          currentUser={currentUser}
          users={users}
          roles={localRoles}
          onRolesUpdated={handleRolesUpdated}
          onUserRoleAssigned={(uid, roleId, roleName, department) => {
            const existing = users.find((u) => u.id === uid);
            if (existing && onUserSyncedFromServer) {
              onUserSyncedFromServer(
                {
                  ...existing,
                  role: roleId,
                  custom_role_id: localRoles.some((r) => r.id === roleId && r.isSystem) ? '' : roleId,
                  custom_role_name: localRoles.some((r) => r.id === roleId && r.isSystem) ? '' : roleName,
                  ...(department ? { department } : {}),
                },
                false
              );
            }
          }}
        />
      ) : (
        /* AUDIT LOGS SUB-VIEW */
        <div className="bg-white rounded-2xl border border-stone-200/80 shadow-xs p-6 space-y-4">
          <div className="flex justify-between items-center flex-wrap gap-2 border-b border-stone-100 pb-3">
            <div>
              <h2 className="text-sm font-black uppercase tracking-wider text-stone-900 flex items-center gap-1.5">
                <History className="text-amber-700 shrink-0" size={16} />
                <span>Immutable Security &amp; Access Audit Trail</span>
              </h2>
              <p className="text-xs text-stone-500 mt-0.5">
                Real-time ledger recording logins, access denials, role shifts, and sensitive operations.
              </p>
            </div>
            <span className="bg-stone-100 font-mono text-[10px] text-stone-600 font-bold px-2 py-1 rounded">
              {auditLogs.length} Events Recorded
            </span>
          </div>

          {auditLogs.length === 0 ? (
            <div className="p-8 text-center text-stone-400 text-xs">
              No audit logs captured yet. Authentication attempts and management actions will appear here in real-time.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table id="audit-logs-table" className="w-full text-left text-xs text-stone-600 border-collapse">
                <thead>
                  <tr className="bg-stone-50 border-b border-stone-100 font-mono text-[10px] uppercase text-stone-400 font-black">
                    <th className="py-2.5 px-3">Event Type</th>
                    <th className="py-2.5 px-3">Target / Identity</th>
                    <th className="py-2.5 px-3">Role</th>
                    <th className="py-2.5 px-3">Details &amp; Outcome</th>
                    <th className="py-2.5 px-3 text-right">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 font-sans">
                  {auditLogs.map((log) => {
                    const isDenial = log.event_type === 'LOGIN_DENIED' || log.event_type === 'ACCESS_DENIED';
                    const isSuccess = log.event_type === 'LOGIN_SUCCESS';

                    return (
                      <tr key={log.id} className={`transition ${isDenial ? 'bg-rose-50/30' : ''}`}>
                        <td className="py-2.5 px-3 font-mono text-[11px] font-bold">
                          <span
                            className={`px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider ${
                              isDenial
                                ? 'bg-rose-100 text-rose-800'
                                : isSuccess
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-stone-100 text-stone-700'
                            }`}
                          >
                            {log.event_type}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 font-mono text-stone-700">{log.user_email || log.user_id || 'Anonymous/Guest'}</td>
                        <td className="py-2.5 px-3 font-bold text-stone-600 uppercase text-[10px]">
                          {log.user_role || 'N/A'}
                        </td>
                        <td className="py-2.5 px-3 text-stone-800 font-medium">{log.details}</td>
                        <td className="py-2.5 px-3 text-right font-mono text-[10px] text-stone-400 whitespace-nowrap">
                          {new Date(log.timestamp).toLocaleString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* User Creation & Edit Modal */}
      {(showAddModal || editingUser) && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full max-h-[90vh] overflow-y-auto p-6 shadow-2xl border border-stone-200 space-y-4">
            <div className="flex items-center justify-between border-b border-stone-100 pb-2">
              <strong className="text-stone-900 text-sm font-black font-display uppercase tracking-tight">
                {editingUser ? 'Edit User Authorization' : 'Add Authorized Management Account'}
              </strong>
              <button
                type="button"
                disabled={isSavingUserEdit}
                onClick={() => {
                  setShowAddModal(false);
                  setEditingUser(null);
                  setLoginPassword('');
                  setShowLoginPassword(false);
                  setPasswordUpdateError(null);
                }}
                className="text-stone-400 hover:text-stone-600"
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={editingUser ? handleSaveUserEdit : handleCreateUser} className="space-y-3.5 text-xs font-sans">
              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Full Name *</label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="e.g. Suresh Kumar"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">
                  Contact Email (Optional — Preserved for Business Contact)
                </label>
                <input
                  type="email"
                  value={userEmail}
                  onChange={(e) => setUserEmail(e.target.value)}
                  placeholder="Optional e.g. suresh@gmail.com"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Role *</label>
                  <select
                    value={userRole === 'cnc_manager' ? 'cnc_workshop' : userRole}
                    onChange={(e) => setUserRole(e.target.value as any)}
                    className="w-full p-2 bg-stone-50 border border-stone-250 focus:outline-none rounded-xl font-bold text-stone-700"
                  >
                    {(canAssignSuperAdmin || userRole === 'super_admin') && (
                      <option value="super_admin">Super Admin (Full Access)</option>
                    )}
                    <option value="admin">Administrator (Full Access)</option>
                    <option value="manager">Manager (CRM &amp; Orders)</option>
                    <option value="wood_tab_manager">Wood Tab Manager (Wood Only)</option>
                    <option value="cnc_workshop">CNC Workshop</option>
                    <option value="cnc_operator">CNC Operator (CNC Floor Access)</option>
                    <option value="carpenter">Carpenter</option>
                    <option value="polish_person">Polish Person</option>
                    <option value="qc_staff">QC Staff</option>
                    <option value="staff">Staff</option>
                    {activeCustomOnlyRoles.length > 0 && (
                      <optgroup label="Custom Roles">
                        {activeCustomOnlyRoles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Initials (2 chars) *</label>
                  <input
                    type="text"
                    required
                    maxLength={2}
                    value={initials}
                    onChange={(e) => setInitials(e.target.value)}
                    placeholder="SM"
                    className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-black font-mono tracking-widest text-center uppercase"
                  />
                </div>
              </div>

              {/* Status lifecycle selector */}
              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Account Status *</label>
                <select
                  value={userStatus}
                  disabled={Boolean(editingUser && editingUser.id === currentUser.id)}
                  onChange={(e) => setUserStatus(e.target.value as UserStatus)}
                  className="w-full p-2 bg-stone-50 border border-stone-250 focus:outline-none rounded-xl font-bold text-stone-700 disabled:bg-stone-100 disabled:text-stone-500"
                >
                  <option value="ACTIVE">ACTIVE (Authorized to enter app)</option>
                  <option value="INACTIVE">INACTIVE (Access blocked)</option>
                  <option value="SUSPENDED">SUSPENDED (Access blocked)</option>
                  <option value="LOCKED">LOCKED (Security lock)</option>
                </select>
                {editingUser && editingUser.id === currentUser.id && (
                  <p className="text-[10px] text-amber-800 mt-1">
                    Security protection prevents deactivating or suspending your own active account.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Phone Number (Optional)</label>
                  <input
                    type="tel"
                    value={userPhone}
                    onChange={(e) => setUserPhone(e.target.value)}
                    placeholder="9876543210"
                    className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Department (Optional)</label>
                  <input
                    type="text"
                    maxLength={64}
                    value={userDepartment}
                    onChange={(e) => setUserDepartment(e.target.value)}
                    placeholder="e.g. Production"
                    className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Hourly Rate (Optional)</label>
                <input
                  type="number"
                  min={0}
                  max={1000000}
                  step="any"
                  value={userHourlyRate}
                  onChange={(e) => setUserHourlyRate(e.target.value)}
                  placeholder="e.g. 250"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1 font-sans">Admin Notes (Optional)</label>
                <textarea
                  rows={2}
                  maxLength={1000}
                  value={userNotes}
                  onChange={(e) => setUserNotes(e.target.value)}
                  placeholder="Shift info, workstation notes, or remarks..."
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-medium resize-none"
                />
              </div>

              {userRole !== 'admin' && userRole !== 'super_admin' && userRole !== 'wood_tab_manager' && (
                <div className="pt-1">
                  <div className="flex items-start gap-1.5 select-none bg-amber-50/70 border border-amber-200/80 rounded-xl p-2.5">
                    <input
                      type="checkbox"
                      id="customMrpAccessToggle"
                      checked={customMrpAccess}
                      onChange={() => setCustomMrpAccess(!customMrpAccess)}
                      className="h-4 w-4 mt-0.5 text-amber-700 rounded border-stone-300 focus:ring-amber-500 cursor-pointer"
                    />
                    <label htmlFor="customMrpAccessToggle" className="font-bold text-stone-700 font-sans cursor-pointer text-[11px] leading-tight select-none">
                      Grant Wood &amp; BOM MRP Access (<span className="font-mono text-amber-800">mrp</span>)
                      <span className="block font-normal text-[10px] text-stone-500 mt-0.5">
                        Allows Wood inventory, BOM planning, and Purchase Requisition operations without full Admin access.
                      </span>
                    </label>
                  </div>
                </div>
              )}

              {/* LOGIN CREDENTIALS: LOGIN ID + PASSWORD */}
              <div className="rounded-xl border border-stone-200 bg-stone-50/90 p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-black text-stone-800 tracking-wider uppercase flex items-center gap-1.5">
                    <KeyRound size={12} className="text-[#593622]" />
                    <span>Login Credentials</span>
                  </span>
                  {canManageStaffCredentials(currentUser, editingUser ?? undefined) && (
                    <span className="bg-amber-100 text-amber-900 px-1.5 py-0.5 rounded text-[9px] font-mono font-bold uppercase border border-amber-200">
                      {isSuperAdmin ? 'Super Admin Managed' : 'Admin Managed'}
                    </span>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label
                      htmlFor="user-login-id-input"
                      className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase font-sans"
                    >
                      Login ID {!editingUser && '*'}
                    </label>
                    {editingUser && !userLoginId && (
                      <button
                        type="button"
                        onClick={() => {
                          const suggested = suggestLoginIdFromUser({
                            ...editingUser,
                            name: fullName,
                            email: userEmail || editingUser.email,
                          });
                          if (suggested) setUserLoginId(suggested);
                        }}
                        className="text-[10px] font-bold text-[#593622] hover:underline cursor-pointer"
                      >
                        Suggest ID
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <UserCheck className="absolute left-3 top-2.5 text-stone-400" size={13} />
                    <input
                      id="user-login-id-input"
                      type="text"
                      required={!editingUser}
                      disabled={Boolean(editingUser) && !canManageStaffCredentials(currentUser, editingUser)}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={userLoginId}
                      onChange={(e) => {
                        setUserLoginId(e.target.value);
                        if (passwordUpdateError) setPasswordUpdateError(null);
                      }}
                      placeholder="e.g. suresh.mgr"
                      className="w-full pl-8 pr-3 py-2 bg-white border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-mono font-semibold text-xs disabled:bg-stone-100 disabled:text-stone-500"
                    />
                  </div>
                  <p className="text-[10px] text-stone-500 mt-1">
                    Unique 3–64 character ID using letters, numbers, dots (.), underscores (_), or hyphens (-).
                  </p>
                </div>

                {canManageStaffCredentials(currentUser, editingUser ?? undefined) && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="edit-user-login-password"
                      className="block text-[10px] font-bold text-stone-700 tracking-wider uppercase"
                    >
                      {editingUser ? 'New / Reset Login Password' : 'Initial Login Password (Optional)'}
                    </label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-2.5 text-stone-400" size={13} />
                      <input
                        id="edit-user-login-password"
                        type={showLoginPassword ? 'text' : 'password'}
                        value={loginPassword}
                        onChange={(e) => {
                          setLoginPassword(e.target.value);
                          if (passwordUpdateError) setPasswordUpdateError(null);
                        }}
                        autoComplete="new-password"
                        minLength={8}
                        maxLength={128}
                        placeholder={
                          editingUser
                            ? 'Leave blank to keep existing password'
                            : '8–128 chars, 2+ char types (or set later)'
                        }
                        className="w-full pl-8 pr-9 py-2 bg-white border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => setShowLoginPassword((prev) => !prev)}
                        className="absolute right-2.5 top-2 text-stone-400 hover:text-stone-700 cursor-pointer"
                        aria-label={showLoginPassword ? 'Hide login password' : 'Show login password'}
                        title={showLoginPassword ? 'Hide password' : 'Show password'}
                      >
                        {showLoginPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                    <p className="text-[10px] text-stone-500 leading-snug">
                      {editingUser
                        ? '8–128 characters with at least two character types (uppercase, lowercase, numbers, or symbols). Leave blank to keep existing password.'
                        : '8–128 characters with at least two character types (uppercase, lowercase, numbers, or symbols), or assign later from Edit User Authorization.'}
                    </p>
                    {loginPassword.length > 0 && (
                      <label className="flex items-center gap-2 pt-1 cursor-pointer select-none text-[11px] font-semibold text-stone-700">
                        <input
                          type="checkbox"
                          checked={mustChangePassword}
                          onChange={(e) => setMustChangePassword(e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-stone-300 text-[#593622] focus:ring-[#593622] cursor-pointer"
                        />
                        <span>Require password change on next login</span>
                      </label>
                    )}
                  </div>
                )}

                {passwordUpdateError && (
                  <p
                    id="edit-user-password-error"
                    className="text-[11px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5"
                  >
                    {passwordUpdateError}
                  </p>
                )}
              </div>

              <div className="flex gap-2 justify-end pt-3 border-t border-stone-100">
                <button
                  type="button"
                  disabled={isSavingUserEdit}
                  onClick={() => {
                    setShowAddModal(false);
                    setEditingUser(null);
                    setLoginPassword('');
                    setShowLoginPassword(false);
                    setPasswordUpdateError(null);
                  }}
                  className="px-4 py-2 rounded-xl border text-stone-500 font-bold hover:bg-stone-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingUserEdit}
                  className="bg-[#593622] hover:bg-[#402414] text-white font-bold px-4 py-2 rounded-xl shadow-sm cursor-pointer disabled:opacity-60"
                >
                  {isSavingUserEdit ? 'Saving...' : editingUser ? 'Save Settings' : 'Create Account'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Self-Service Password Change Modal */}
      {showMyPasswordModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-6 shadow-2xl border border-stone-200 space-y-4">
            <div className="flex items-center justify-between border-b border-stone-100 pb-2">
              <strong className="text-stone-900 text-sm font-black font-display uppercase tracking-tight flex items-center gap-1.5">
                <KeyRound size={15} className="text-[#593622]" />
                <span>Change My Password</span>
              </strong>
              <button
                type="button"
                disabled={isChangingMyPassword}
                onClick={resetMyPasswordModal}
                className="text-stone-400 hover:text-stone-600"
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleChangeMyPassword} className="space-y-3 text-xs font-sans">
              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1">
                  Current Password *
                </label>
                <input
                  type={showMyPasswords ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={myCurrentPassword}
                  onChange={(e) => {
                    setMyCurrentPassword(e.target.value);
                    if (myPasswordError) setMyPasswordError(null);
                  }}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1">
                  New Password *
                </label>
                <input
                  type={showMyPasswords ? 'text' : 'password'}
                  required
                  minLength={8}
                  maxLength={128}
                  autoComplete="new-password"
                  value={myNewPassword}
                  onChange={(e) => {
                    setMyNewPassword(e.target.value);
                    if (myPasswordError) setMyPasswordError(null);
                  }}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold text-stone-600 tracking-wider uppercase mb-1">
                  Confirm New Password *
                </label>
                <input
                  type={showMyPasswords ? 'text' : 'password'}
                  required
                  minLength={8}
                  maxLength={128}
                  autoComplete="new-password"
                  value={myConfirmPassword}
                  onChange={(e) => {
                    setMyConfirmPassword(e.target.value);
                    if (myPasswordError) setMyPasswordError(null);
                  }}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold"
                />
              </div>

              <label className="flex items-center gap-2 cursor-pointer select-none text-[11px] font-semibold text-stone-600">
                <input
                  type="checkbox"
                  checked={showMyPasswords}
                  onChange={(e) => setShowMyPasswords(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-stone-300 text-[#593622] focus:ring-[#593622] cursor-pointer"
                />
                <span>Show passwords</span>
              </label>

              <p className="text-[10px] text-stone-500 leading-snug">
                Use 8–128 characters with at least two character types (uppercase, lowercase, numbers, or symbols).
              </p>

              {myPasswordError && (
                <p className="text-[11px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                  {myPasswordError}
                </p>
              )}

              <div className="flex gap-2 justify-end pt-2 border-t border-stone-100">
                <button
                  type="button"
                  disabled={isChangingMyPassword}
                  onClick={resetMyPasswordModal}
                  className="px-4 py-2 rounded-xl border text-stone-500 font-bold hover:bg-stone-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isChangingMyPassword}
                  className="bg-[#593622] hover:bg-[#402414] text-white font-bold px-4 py-2 rounded-xl shadow-sm cursor-pointer disabled:opacity-60"
                >
                  {isChangingMyPassword ? 'Updating...' : 'Update Password'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
}
