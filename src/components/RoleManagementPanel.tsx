/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import {
  Shield,
  PlusCircle,
  Search,
  Copy,
  Edit2,
  Users,
  Lock,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  X,
  UserPlus,
  Check,
  Trash2,
} from 'lucide-react';
import type { User } from '../types';
import {
  BUILT_IN_ROLE_DEFINITIONS,
  RBAC_ACTIONS,
  RBAC_ACTION_LABELS,
  RBAC_MODULES,
  RBAC_MODULE_LABELS,
  countGrantedPermissions,
  isPermissionWithinActorAuthority,
  mergeRoleDefinitions,
  type CustomRoleDefinition,
  type RbacAction,
  type RbacModule,
  type RbacPermissionMatrix,
  type RoleScope,
} from '../rbac';
import { isProtectedSuperAdminTarget, isSuperAdminUser } from '../permissions';
import {
  assignUserRoleRemote,
  createCustomRoleRemote,
  deleteCustomRoleRemote,
  duplicateCustomRoleRemote,
  formatStaffLifecycleError,
  listRolesAndAssignmentsRemote,
  updateCustomRoleRemote,
} from '../db/staffAuthService';

interface RoleManagementPanelProps {
  currentUser: User;
  users: User[];
  roles: CustomRoleDefinition[];
  onRolesUpdated: (nextRoles: CustomRoleDefinition[]) => void;
  onUserRoleAssigned?: (userId: string, roleId: string, roleName: string, department?: string) => void;
}

const SCOPE_LABELS: Record<RoleScope, string> = {
  all: 'All Records',
  assigned: 'Assigned Only',
  department: 'Department',
};

function computeFallbackRolesWithUsers(
  roles: CustomRoleDefinition[],
  users: User[]
): CustomRoleDefinition[] {
  const merged = mergeRoleDefinitions(roles);
  return merged.map((role) => {
    const matching = users.filter((u) => {
      const effective = (u.custom_role_id || u.role || '').trim().toLowerCase();
      const norm =
        effective === 'cnc_manager'
          ? 'cnc_workshop'
          : effective === 'operator'
            ? 'cnc_operator'
            : effective;
      return norm === role.id;
    });
    return {
      ...role,
      assignedUserCount: role.assignedUserCount ?? matching.length,
      activeUserCount:
        role.activeUserCount ??
        matching.filter((u) => (u.status || (u.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase() === 'ACTIVE')
          .length,
      assignedUsers:
        role.assignedUsers ??
        matching.map((u) => ({
          id: u.id,
          name: u.name,
          loginId: u.login_id,
          status: (u.status || (u.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase(),
          department: u.department,
        })),
    };
  });
}

export default function RoleManagementPanel({
  currentUser,
  users,
  roles,
  onRolesUpdated,
  onUserRoleAssigned,
}: RoleManagementPanelProps) {
  const isSuperAdmin = isSuperAdminUser(currentUser);
  const [serverRoles, setServerRoles] = React.useState<CustomRoleDefinition[] | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [backendNotice, setBackendNotice] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    type: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);

  const [searchTerm, setSearchTerm] = React.useState('');
  const [filterKind, setFilterKind] = React.useState<'all' | 'system' | 'custom' | 'active' | 'inactive'>('all');
  const [expandedRoleId, setExpandedRoleId] = React.useState<string | null>(null);

  // Create / Edit Modal
  const [modalMode, setModalMode] = React.useState<'create' | 'edit' | 'duplicate' | null>(null);
  const [editingRoleId, setEditingRoleId] = React.useState<string | null>(null);
  const [roleName, setRoleName] = React.useState('');
  const [roleSlug, setRoleSlug] = React.useState('');
  const [roleDescription, setRoleDescription] = React.useState('');
  const [roleScope, setRoleScope] = React.useState<RoleScope>('all');
  const [roleDepartment, setRoleDepartment] = React.useState('');
  const [roleMatrix, setRoleMatrix] = React.useState<RbacPermissionMatrix>({});
  const [saving, setSaving] = React.useState(false);

  // Inline Assign User Modal
  const [assignRoleTarget, setAssignRoleTarget] = React.useState<CustomRoleDefinition | null>(null);
  const [assignUserId, setAssignUserId] = React.useState('');
  const [assignReason, setAssignReason] = React.useState('');
  const [assigning, setAssigning] = React.useState(false);

  // Confirm Delete Custom Role Modal
  const [deleteRoleTarget, setDeleteRoleTarget] = React.useState<CustomRoleDefinition | null>(null);
  const [deleting, setDeleting] = React.useState(false);

  const refreshFromServer = React.useCallback(async () => {
    setLoading(true);
    setBackendNotice(null);
    try {
      const res = await listRolesAndAssignmentsRemote();
      setServerRoles(res.roles);
      onRolesUpdated(res.roles);
    } catch (err) {
      setBackendNotice(formatStaffLifecycleError(err, 'load live roles from the backend'));
    } finally {
      setLoading(false);
    }
  }, [onRolesUpdated]);

  React.useEffect(() => {
    void refreshFromServer();
  }, [refreshFromServer]);

  const effectiveRoles = React.useMemo(
    () =>
      serverRoles && serverRoles.length > 0
        ? serverRoles
        : computeFallbackRolesWithUsers(roles.length ? roles : BUILT_IN_ROLE_DEFINITIONS, users),
    [serverRoles, roles, users]
  );

  const filteredRoles = React.useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return effectiveRoles.filter((role) => {
      if (filterKind === 'system' && !role.isSystem) return false;
      if (filterKind === 'custom' && role.isSystem) return false;
      if (filterKind === 'active' && !role.isActive) return false;
      if (filterKind === 'inactive' && role.isActive) return false;
      if (!q) return true;
      return (
        role.name.toLowerCase().includes(q) ||
        role.slug.toLowerCase().includes(q) ||
        role.description.toLowerCase().includes(q) ||
        (role.department || '').toLowerCase().includes(q)
      );
    });
  }, [effectiveRoles, searchTerm, filterKind]);

  const openCreateModal = () => {
    setModalMode('create');
    setEditingRoleId(null);
    setRoleName('');
    setRoleSlug('');
    setRoleDescription('');
    setRoleScope('all');
    setRoleDepartment('');
    setRoleMatrix({ orders: ['view'] });
    setFeedback(null);
  };

  const openEditModal = (role: CustomRoleDefinition) => {
    setModalMode('edit');
    setEditingRoleId(role.id);
    setRoleName(role.name);
    setRoleSlug(role.slug);
    setRoleDescription(role.description);
    setRoleScope(role.scope);
    setRoleDepartment(role.department || '');
    const clonedMatrix: RbacPermissionMatrix = {};
    for (const [m, acts] of Object.entries(role.permissions || {})) {
      if (Array.isArray(acts)) clonedMatrix[m as RbacModule] = [...acts];
    }
    setRoleMatrix(clonedMatrix);
    setFeedback(null);
  };

  const openDuplicateModal = (role: CustomRoleDefinition) => {
    setModalMode('duplicate');
    setEditingRoleId(role.id);
    setRoleName(`${role.name} Copy`);
    setRoleSlug('');
    setRoleDescription(`Duplicated from ${role.name}.`);
    setRoleScope(role.scope);
    setRoleDepartment(role.department || '');
    setRoleMatrix(role.permissions || {});
    setFeedback(null);
  };

  const closeModal = () => {
    setModalMode(null);
    setEditingRoleId(null);
    setSaving(false);
  };

  const toggleAction = (mod: RbacModule, action: RbacAction) => {
    if (!isPermissionWithinActorAuthority(currentUser, mod, action, effectiveRoles)) return;
    setRoleMatrix((prev) => {
      const current = prev[mod] || [];
      const exists = current.includes(action);
      const nextActions = exists ? current.filter((a) => a !== action) : [...current, action];
      const next = { ...prev };
      if (nextActions.length === 0) {
        delete next[mod];
      } else {
        next[mod] = nextActions;
      }
      return next;
    });
  };

  const toggleModuleAll = (mod: RbacModule) => {
    const allowedActions = RBAC_ACTIONS.filter((a) =>
      isPermissionWithinActorAuthority(currentUser, mod, a, effectiveRoles)
    );
    if (allowedActions.length === 0) return;
    setRoleMatrix((prev) => {
      const current = prev[mod] || [];
      const allSelected = allowedActions.every((a) => current.includes(a));
      const next = { ...prev };
      if (allSelected) {
        delete next[mod];
      } else {
        next[mod] = [...allowedActions];
      }
      return next;
    });
  };

  const handleSaveRoleModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roleName.trim()) {
      setFeedback({ type: 'error', message: 'Enter a role name.' });
      return;
    }
    if (modalMode !== 'duplicate' && countGrantedPermissions(roleMatrix) === 0) {
      setFeedback({ type: 'error', message: 'Select at least one permission.' });
      return;
    }

    setSaving(true);
    try {
      if (modalMode === 'create') {
        const res = await createCustomRoleRemote({
          name: roleName.trim(),
          slug: roleSlug.trim() || undefined,
          description: roleDescription.trim(),
          scope: roleScope,
          department: roleDepartment.trim() || undefined,
          permissions: roleMatrix,
        });
        setFeedback({
          type: 'success',
          message: `Created custom role "${res.role.name}".`,
        });
      } else if (modalMode === 'edit' && editingRoleId) {
        const res = await updateCustomRoleRemote({
          roleId: editingRoleId,
          name: roleName.trim(),
          description: roleDescription.trim(),
          scope: roleScope,
          department: roleDepartment.trim(),
          permissions: roleMatrix,
        });
        setFeedback({
          type: 'success',
          message: `Updated role "${res.role.name}".`,
        });
      } else if (modalMode === 'duplicate' && editingRoleId) {
        const res = await duplicateCustomRoleRemote({
          sourceRoleId: editingRoleId,
          name: roleName.trim(),
          slug: roleSlug.trim() || undefined,
          description: roleDescription.trim(),
        });
        setFeedback({
          type: res.strippedPermissionCount > 0 ? 'warning' : 'success',
          message:
            res.strippedPermissionCount > 0
              ? `Duplicated "${res.role.name}". ${res.strippedPermissionCount} restricted permission(s) outside your authority were removed.`
              : `Duplicated role as "${res.role.name}".`,
        });
      }
      closeModal();
      await refreshFromServer();
    } catch (err) {
      setFeedback({
        type: 'error',
        message: formatStaffLifecycleError(err, `${modalMode || 'save'} role`),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (role: CustomRoleDefinition) => {
    try {
      const nextActive = !role.isActive;
      await updateCustomRoleRemote({
        roleId: role.id,
        isActive: nextActive,
      });
      setFeedback({
        type: 'success',
        message: `${role.name} is now ${nextActive ? 'Active' : 'Inactive'}.`,
      });
      await refreshFromServer();
    } catch (err) {
      setFeedback({
        type: 'error',
        message: formatStaffLifecycleError(err, `change status for role "${role.name}"`),
      });
    }
  };

  const handleConfirmDeleteRole = async () => {
    if (!deleteRoleTarget) return;
    setDeleting(true);
    try {
      const res = await deleteCustomRoleRemote({ roleId: deleteRoleTarget.id });
      setFeedback({
        type: 'success',
        message: `Deleted custom role "${res.roleName}".`,
      });
      setDeleteRoleTarget(null);
      await refreshFromServer();
    } catch (err) {
      setFeedback({
        type: 'error',
        message: formatStaffLifecycleError(err, `delete role "${deleteRoleTarget.name}"`),
      });
      setDeleteRoleTarget(null);
    } finally {
      setDeleting(false);
    }
  };

  const handleAssignSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignRoleTarget || !assignUserId) return;
    setAssigning(true);
    try {
      const res = await assignUserRoleRemote({
        userId: assignUserId,
        roleId: assignRoleTarget.id,
        department: assignRoleTarget.department,
        reason: assignReason.trim() || undefined,
      });
      onUserRoleAssigned?.(res.userId, res.roleId, res.roleName, res.department);
      if (res.partialFailure) {
        setFeedback({
          type: 'warning',
          message: `Role assigned to "${res.roleName}", but follow-up sync had warnings: ${res.partialFailures.map((p) => p.message).join(' ')}`,
        });
      } else {
        setFeedback({
          type: 'success',
          message: `Assigned "${res.roleName}" successfully. Sessions were refreshed to apply the new permissions.`,
        });
      }
      setAssignRoleTarget(null);
      setAssignUserId('');
      setAssignReason('');
      await refreshFromServer();
    } catch (err) {
      setFeedback({
        type: 'error',
        message: formatStaffLifecycleError(err, `assign role "${assignRoleTarget.name}"`),
      });
    } finally {
      setAssigning(false);
    }
  };

  const assignableUsers = React.useMemo(
    () =>
      users.filter((u) => {
        if (u.id === currentUser.id) return false;
        if (!isSuperAdmin && isProtectedSuperAdminTarget(u)) return false;
        return true;
      }),
    [users, currentUser.id, isSuperAdmin]
  );

  const systemCount = effectiveRoles.filter((r) => r.isSystem).length;
  const customCount = effectiveRoles.filter((r) => !r.isSystem).length;

  return (
    <div className="space-y-5">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
        <div>
          <h2 className="text-base font-bold text-stone-900 flex items-center gap-2">
            <Shield className="w-4 h-4 text-[#442b1a]" />
            Roles &amp; Permissions Matrix
          </h2>
          <p className="text-xs text-stone-500 mt-0.5">
            {systemCount} system roles • {customCount} custom roles • {RBAC_MODULES.length} modules × {RBAC_ACTIONS.length} actions
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void refreshFromServer()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-xl border border-stone-200 text-stone-700 hover:bg-stone-50 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl bg-[#442b1a] text-white hover:bg-[#321e11] transition-colors cursor-pointer shadow-xs"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            Create Custom Role
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`flex items-start justify-between gap-3 rounded-xl px-4 py-3 text-xs border ${
            feedback.type === 'success'
              ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
              : feedback.type === 'warning'
                ? 'bg-amber-50 text-amber-900 border-amber-200'
                : 'bg-red-50 text-red-900 border-red-200'
          }`}
        >
          <div className="flex items-start gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="p-0.5 opacity-60 hover:opacity-100 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {backendNotice && (
        <div className="flex items-start gap-2 rounded-xl px-4 py-3 text-xs bg-amber-50 text-amber-900 border border-amber-200">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">Showing local role baseline: </span>
            {backendNotice}
          </div>
        </div>
      )}

      {/* Search & Filter */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search roles by name, slug, or department..."
            className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-stone-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#442b1a]/20 focus:border-[#442b1a]"
          />
        </div>
        <select
          value={filterKind}
          onChange={(e) => setFilterKind(e.target.value as typeof filterKind)}
          className="px-3 py-2 text-xs bg-white border border-stone-200 rounded-xl font-medium text-stone-700 focus:outline-none focus:ring-2 focus:ring-[#442b1a]/20"
        >
          <option value="all">All Roles ({effectiveRoles.length})</option>
          <option value="system">System Roles ({systemCount})</option>
          <option value="custom">Custom Roles ({customCount})</option>
          <option value="active">Active Only</option>
          <option value="inactive">Inactive Only</option>
        </select>
      </div>

      {/* Role Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {filteredRoles.map((role) => {
          const isExpanded = expandedRoleId === role.id;
          const grantedCount = countGrantedPermissions(role.permissions || {});
          const assignedUsers = role.assignedUsers || [];
          const canEditRole =
            role.id !== 'super_admin' && (role.id !== 'admin' || isSuperAdmin);
          const canDeactivate = !role.isProtected && !role.isSystem;
          const canDeleteRole =
            !role.isProtected &&
            !role.isSystem &&
            isPermissionWithinActorAuthority(currentUser, 'role_management', 'delete', effectiveRoles);

          return (
            <div
              key={role.id}
              className={`bg-white rounded-2xl border transition-shadow ${
                role.isActive ? 'border-stone-200/90 shadow-xs' : 'border-stone-200/60 opacity-75'
              }`}
            >
              <div className="p-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-sm font-bold text-stone-900 truncate">{role.name}</h3>
                      {role.isProtected && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide rounded-full bg-amber-100 text-amber-900 border border-amber-200">
                          <Lock className="w-2.5 h-2.5" /> Protected
                        </span>
                      )}
                      {role.isSystem ? (
                        <span className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded-full bg-stone-100 text-stone-700">
                          System
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded-full bg-sky-100 text-sky-800">
                          Custom
                        </span>
                      )}
                      {!role.isActive && (
                        <span className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded-full bg-red-100 text-red-700">
                          Inactive
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] font-mono text-stone-400 mt-0.5">{role.slug}</p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      title="Assign user to this role"
                      disabled={!role.isActive || (role.id === 'super_admin' && !isSuperAdmin)}
                      onClick={() => {
                        setAssignRoleTarget(role);
                        setAssignUserId('');
                        setAssignReason('');
                      }}
                      className="p-1.5 rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 disabled:opacity-30 cursor-pointer"
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Duplicate role"
                      onClick={() => openDuplicateModal(role)}
                      className="p-1.5 rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    {canEditRole && (
                      <button
                        type="button"
                        title="Edit role & permissions"
                        onClick={() => openEditModal(role)}
                        className="p-1.5 rounded-lg text-stone-500 hover:bg-stone-100 hover:text-[#442b1a] cursor-pointer"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {canDeactivate && (
                      <button
                        type="button"
                        title={role.isActive ? 'Deactivate role' : 'Reactivate role'}
                        onClick={() => void handleToggleActive(role)}
                        className={`p-1.5 rounded-lg cursor-pointer ${
                          role.isActive
                            ? 'text-stone-500 hover:bg-red-50 hover:text-red-700'
                            : 'text-emerald-600 hover:bg-emerald-50'
                        }`}
                      >
                        {role.isActive ? (
                          <XCircle className="w-3.5 h-3.5" />
                        ) : (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                    {canDeleteRole && (
                      <button
                        type="button"
                        title="Delete custom role"
                        onClick={() => setDeleteRoleTarget(role)}
                        className="p-1.5 rounded-lg text-stone-500 hover:bg-red-50 hover:text-red-700 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <p className="text-xs text-stone-600 leading-relaxed min-h-[2rem]">
                  {role.description || 'No description provided.'}
                </p>

                <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-stone-100 text-[11px] text-stone-600">
                  <span className="font-semibold text-stone-800">
                    {role.isWildcard ? 'All Permissions (*)' : `${grantedCount} Actions`}
                  </span>
                  <span className="text-stone-300">•</span>
                  <span>
                    Scope: <strong className="text-stone-800">{SCOPE_LABELS[role.scope] || role.scope}</strong>
                    {role.department ? ` (${role.department})` : ''}
                  </span>
                  <span className="text-stone-300">•</span>
                  <button
                    type="button"
                    onClick={() => setExpandedRoleId(isExpanded ? null : role.id)}
                    className="inline-flex items-center gap-1 font-semibold text-[#442b1a] hover:underline cursor-pointer"
                  >
                    <Users className="w-3 h-3" />
                    {role.assignedUserCount ?? assignedUsers.length} User
                    {(role.assignedUserCount ?? assignedUsers.length) === 1 ? '' : 's'}
                    {isExpanded ? (
                      <ChevronUp className="w-3 h-3" />
                    ) : (
                      <ChevronDown className="w-3 h-3" />
                    )}
                  </button>
                </div>

                {isExpanded && (
                  <div className="bg-stone-50 border border-stone-200/70 rounded-xl p-3 space-y-2">
                    <div className="text-[11px] font-bold uppercase tracking-wide text-stone-500">
                      Assigned Users ({assignedUsers.length})
                    </div>
                    {assignedUsers.length === 0 ? (
                      <p className="text-xs text-stone-500">No users currently assigned to this role.</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {assignedUsers.map((u) => (
                          <span
                            key={u.id}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white border border-stone-200 rounded-lg text-[11px] text-stone-800"
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                u.status === 'ACTIVE' ? 'bg-emerald-500' : 'bg-stone-300'
                              }`}
                            />
                            <span className="font-medium">{u.name}</span>
                            {u.loginId && <span className="text-stone-400 font-mono">({u.loginId})</span>}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Create / Edit / Duplicate Modal */}
      {modalMode && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-xl border border-stone-200 w-full max-w-4xl max-h-[92vh] flex flex-col">
            <div className="flex items-center justify-between px-5 py-4 border-b border-stone-200">
              <div>
                <h3 className="text-base font-bold text-stone-900">
                  {modalMode === 'create'
                    ? 'Create Custom Role'
                    : modalMode === 'duplicate'
                      ? 'Duplicate Role'
                      : `Edit Role — ${roleName}`}
                </h3>
                <p className="text-xs text-stone-500">
                  Configure scope and granular module permissions. Restricted actions outside your authority are locked.
                </p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                className="p-1.5 rounded-lg text-stone-500 hover:bg-stone-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveRoleModal(e)} className="flex-1 overflow-y-auto p-5 space-y-5">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">Role Name</label>
                  <input
                    type="text"
                    required
                    value={roleName}
                    onChange={(e) => setRoleName(e.target.value)}
                    placeholder="e.g., Accounts Executive"
                    className="w-full px-3 py-2 text-xs border border-stone-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#442b1a]/20"
                  />
                </div>
                {modalMode !== 'edit' && (
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">
                      Role ID / Slug <span className="font-normal text-stone-400">(optional)</span>
                    </label>
                    <input
                      type="text"
                      value={roleSlug}
                      onChange={(e) => setRoleSlug(e.target.value)}
                      placeholder="auto-generated from name"
                      className="w-full px-3 py-2 text-xs font-mono border border-stone-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#442b1a]/20"
                    />
                  </div>
                )}
                <div className="md:col-span-2">
                  <label className="block text-xs font-semibold text-stone-700 mb-1">Description</label>
                  <input
                    type="text"
                    value={roleDescription}
                    onChange={(e) => setRoleDescription(e.target.value)}
                    placeholder="Briefly describe what this role is responsible for"
                    className="w-full px-3 py-2 text-xs border border-stone-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#442b1a]/20"
                  />
                </div>
                {modalMode !== 'duplicate' && (
                  <>
                    <div>
                      <label className="block text-xs font-semibold text-stone-700 mb-1">Access Scope</label>
                      <select
                        value={roleScope}
                        onChange={(e) => setRoleScope(e.target.value as RoleScope)}
                        className="w-full px-3 py-2 text-xs border border-stone-200 rounded-xl bg-white"
                      >
                        <option value="all">All Records</option>
                        <option value="assigned">Assigned Records Only</option>
                        <option value="department">Department Records Only</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-stone-700 mb-1">
                        Department <span className="font-normal text-stone-400">(optional)</span>
                      </label>
                      <input
                        type="text"
                        value={roleDepartment}
                        onChange={(e) => setRoleDepartment(e.target.value)}
                        placeholder="e.g., CNC Workshop, Accounts, Dispatch"
                        className="w-full px-3 py-2 text-xs border border-stone-200 rounded-xl"
                      />
                    </div>
                  </>
                )}
              </div>

              {modalMode !== 'duplicate' && (
                <div className="border border-stone-200 rounded-xl overflow-hidden">
                  <div className="px-4 py-2.5 bg-stone-50 border-b border-stone-200 flex items-center justify-between">
                    <span className="text-xs font-bold text-stone-800">
                      Permissions Matrix ({countGrantedPermissions(roleMatrix)} actions selected)
                    </span>
                    <span className="text-[11px] text-stone-500">Click module name to toggle row</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-stone-50/60 border-b border-stone-200 text-stone-500">
                          <th className="text-left px-3 py-2 font-semibold sticky left-0 bg-stone-50">Module</th>
                          {RBAC_ACTIONS.map((action) => (
                            <th key={action} className="px-2 py-2 font-semibold text-center whitespace-nowrap">
                              {RBAC_ACTION_LABELS[action]}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {RBAC_MODULES.map((mod) => {
                          const rowActions = roleMatrix[mod] || [];
                          return (
                            <tr key={mod} className="hover:bg-stone-50/70">
                              <td className="px-3 py-2 sticky left-0 bg-white font-medium text-stone-800 whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => toggleModuleAll(mod)}
                                  className="hover:text-[#442b1a] hover:underline cursor-pointer text-left"
                                >
                                  {RBAC_MODULE_LABELS[mod]}
                                </button>
                              </td>
                              {RBAC_ACTIONS.map((action) => {
                                const allowed = isPermissionWithinActorAuthority(
                                  currentUser,
                                  mod,
                                  action,
                                  effectiveRoles
                                );
                                const checked = rowActions.includes(action);
                                return (
                                  <td key={action} className="px-2 py-2 text-center">
                                    <button
                                      type="button"
                                      disabled={!allowed}
                                      onClick={() => toggleAction(mod, action)}
                                      title={
                                        allowed
                                          ? `${RBAC_MODULE_LABELS[mod]}: ${RBAC_ACTION_LABELS[action]}`
                                          : 'Outside your authority'
                                      }
                                      className={`w-6 h-6 inline-flex items-center justify-center rounded-md border transition-colors ${
                                        checked
                                          ? 'bg-[#442b1a] border-[#442b1a] text-white'
                                          : allowed
                                            ? 'bg-white border-stone-300 hover:border-[#442b1a]'
                                            : 'bg-stone-100 border-stone-200 text-stone-300 cursor-not-allowed'
                                      }`}
                                    >
                                      {checked ? (
                                        <Check className="w-3.5 h-3.5" />
                                      ) : !allowed ? (
                                        <Lock className="w-2.5 h-2.5" />
                                      ) : null}
                                    </button>
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-stone-200">
                <button
                  type="button"
                  onClick={closeModal}
                  className="px-4 py-2 text-xs font-semibold rounded-xl border border-stone-200 text-stone-700 hover:bg-stone-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-semibold rounded-xl bg-[#442b1a] text-white hover:bg-[#321e11] disabled:opacity-50 cursor-pointer"
                >
                  {saving
                    ? 'Saving...'
                    : modalMode === 'create'
                      ? 'Create Role'
                      : modalMode === 'duplicate'
                        ? 'Duplicate Role'
                        : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Assign User Modal */}
      {assignRoleTarget && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl border border-stone-200 w-full max-w-md p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-stone-900">
                  Assign User to {assignRoleTarget.name}
                </h3>
                <p className="text-xs text-stone-500">
                  Updates role assignment, syncs claims, and revokes active sessions.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAssignRoleTarget(null)}
                className="p-1 rounded-lg hover:bg-stone-100 cursor-pointer"
              >
                <X className="w-4 h-4 text-stone-500" />
              </button>
            </div>
            <form onSubmit={(e) => void handleAssignSubmit(e)} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">Select Staff User</label>
                <select
                  required
                  value={assignUserId}
                  onChange={(e) => setAssignUserId(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-stone-200 rounded-xl bg-white"
                >
                  <option value="">Choose a user...</option>
                  {assignableUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name} {u.login_id ? `(@${u.login_id})` : ''} — currently {u.custom_role_name || u.role}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">
                  Reason <span className="font-normal text-stone-400">(optional, recorded in Audit Log)</span>
                </label>
                <input
                  type="text"
                  value={assignReason}
                  onChange={(e) => setAssignReason(e.target.value)}
                  placeholder="e.g., Department transfer"
                  className="w-full px-3 py-2 text-xs border border-stone-200 rounded-xl"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAssignRoleTarget(null)}
                  className="px-3.5 py-2 text-xs font-semibold rounded-xl border border-stone-200 text-stone-700 hover:bg-stone-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={assigning || !assignUserId}
                  className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-[#442b1a] text-white hover:bg-[#321e11] disabled:opacity-50 cursor-pointer"
                >
                  {assigning ? 'Assigning...' : 'Assign Role'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirm Delete Custom Role Modal */}
      {deleteRoleTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-stone-200 w-full max-w-md p-5 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <div className="p-2 rounded-xl bg-red-50 text-red-700 shrink-0">
                  <Trash2 className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-stone-900">Delete Custom Role</h3>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Permanently delete <strong>{deleteRoleTarget.name}</strong> ({deleteRoleTarget.slug}).
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDeleteRoleTarget(null)}
                className="p-1 rounded-lg text-stone-500 hover:bg-stone-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {(deleteRoleTarget.assignedUserCount ?? deleteRoleTarget.assignedUsers?.length ?? 0) > 0 ? (
              <div className="rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2.5 text-xs text-amber-900">
                This role still has{' '}
                <strong>
                  {deleteRoleTarget.assignedUserCount ?? deleteRoleTarget.assignedUsers?.length ?? 0}
                </strong>{' '}
                assigned user(s). Reassign all users to another role before deleting.
              </div>
            ) : (
              <p className="text-xs text-stone-600 leading-relaxed">
                No users are currently assigned to this role. This action cannot be undone and will be recorded in the audit log.
              </p>
            )}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeleteRoleTarget(null)}
                className="px-3.5 py-2 text-xs font-semibold rounded-xl border border-stone-200 text-stone-700 hover:bg-stone-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting || (deleteRoleTarget.assignedUserCount ?? deleteRoleTarget.assignedUsers?.length ?? 0) > 0}
                onClick={() => void handleConfirmDeleteRole()}
                className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 cursor-pointer"
              >
                {deleting ? 'Deleting...' : 'Delete Role'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
