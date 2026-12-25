/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { User, HardwarePermissionsMap } from '../types';
import { hasPermission, isUserAuthorized, getRoleDisplayName, type AuthorizableUser } from '../permissions';
import type { CustomRoleDefinition } from '../rbac';
import { isAdminRole } from './cncHelpers';
import { hasAnyHardwareViewCapability } from './hardwarePermissions';
import { motion } from 'motion/react';
import {
  LayoutDashboard,
  ClipboardList,
  PlusSquare,
  Calendar,
  Users,
  LineChart,
  Settings,
  HelpCircle,
  LogOut,
  Bell,
  HardHat,
  Menu,
  X,
  Contact,
  FileText,
  Boxes,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Trees,
  Cpu,
  Wrench,
} from 'lucide-react';
import React from 'react';
import { PWAInstallButton } from './PWAInstallButton';
import { GlobalConnectionIndicator } from './GlobalConnectionIndicator';
import type { ConnectionMonitorSnapshot } from '../db/connectionMonitor';

interface SidebarProps {
  currentUser: User;
  currentTab: string;
  onTabChange: (tab: string) => void;
  onLogout: () => void;
  notificationsCount?: number;
  hardwarePermissions?: HardwarePermissionsMap;
  hardwareIsSuperAdmin?: boolean;
  connectionSnapshot?: ConnectionMonitorSnapshot;
  customRoles?: CustomRoleDefinition[];
}

export const ALL_NAV_ITEMS = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'crm', label: 'CRM', icon: Contact },
  { id: 'orders', label: 'Orders', icon: ClipboardList },
  { id: 'cnc_workshop', label: 'CNC Workshop', icon: Cpu },
  { id: 'customers', label: 'Customers', icon: Contact },
  { id: 'wood_management', label: 'Wood Management', icon: Trees },
  { id: 'create_order', label: 'Work Order', icon: HardHat },
  { id: 'calendar', label: 'Calendar', icon: Calendar },
  { id: 'users', label: 'Users', icon: Users },
  { id: 'carpenter-reports', label: 'Carpenter Reports', icon: LineChart },
  { id: 'settings', label: 'Settings', icon: Settings },
  { id: 'detail_order_form', label: 'Detail Order Form', icon: FileText },
  { id: 'mrp', label: 'Material Planning (MRP)', icon: Boxes },
  { id: 'hardware', label: 'Hardware Management', icon: Wrench },
  { id: 'my_orders', label: 'My Orders', icon: ClipboardList },
  { id: 'profile', label: 'Profile', icon: Users },
];

export const MANAGER_NAV_ORDER = ['crm', 'orders', 'create_order', 'detail_order_form'] as const;

export function getNavItemsForUser(
  userOrRole: string | AuthorizableUser,
  hardwarePermissions?: HardwarePermissionsMap,
  hardwareIsSuperAdmin = false,
  customRoles?: CustomRoleDefinition[]
) {
  const userObj: AuthorizableUser | null =
    typeof userOrRole === 'object' && userOrRole !== null ? userOrRole : null;
  const role = typeof userOrRole === 'string' ? userOrRole : String(userObj?.role || '');
  const canSeeTab = (tabId: string): boolean =>
    userObj ? isUserAuthorized(userObj, tabId, customRoles) : hasPermission(role, tabId);

  const canSeeHardware = hardwareIsSuperAdmin || hasAnyHardwareViewCapability(hardwarePermissions);
  const hardwareNav = ALL_NAV_ITEMS.find((item) => item.id === 'hardware');

  const hasCustomRole = Boolean(userObj?.custom_role_id && String(userObj.custom_role_id).trim());

  // For workers (carpenter, polish_person, qc_staff) without a custom role override, show their worker items (+ Hardware / custom granted tabs)
  if (['carpenter', 'polish_person', 'qc_staff'].includes(role) && !hasCustomRole) {
    const base = ALL_NAV_ITEMS.filter(
      (item) =>
        ['my_orders', 'profile'].includes(item.id) ||
        (Boolean(userObj?.permissions?.length) && item.id !== 'hardware' && canSeeTab(item.id))
    );
    return canSeeHardware && hardwareNav ? [...base, hardwareNav] : base;
  }
  // For manager specifically (without custom role override), preserve exact requested order: CRM -> Orders -> Work Order -> Detail Order Form (+ custom granted tabs / Hardware)
  if (role === 'manager' && !hasCustomRole) {
    const base = MANAGER_NAV_ORDER
      .map((id) => ALL_NAV_ITEMS.find((item) => item.id === id))
      .filter((item): item is typeof ALL_NAV_ITEMS[number] => Boolean(item && canSeeTab(item.id)));
    const customExtras = userObj?.permissions?.length
      ? ALL_NAV_ITEMS.filter(
          (item) =>
            !MANAGER_NAV_ORDER.includes(item.id as (typeof MANAGER_NAV_ORDER)[number]) &&
            item.id !== 'my_orders' &&
            item.id !== 'profile' &&
            item.id !== 'hardware' &&
            canSeeTab(item.id)
        )
      : [];
    const combined = [...base, ...customExtras];
    return canSeeHardware && hardwareNav ? [...combined, hardwareNav] : combined;
  }
  // For admin, wood_tab_manager, and custom roles, filter by permission (+ independent Hardware link if granted)
  const base = ALL_NAV_ITEMS.filter((item) => {
    if (item.id === 'my_orders' || item.id === 'profile' || item.id === 'hardware') return false;
    return canSeeTab(item.id);
  });
  const withHardware = canSeeHardware && hardwareNav ? [...base, hardwareNav] : base;
  if (withHardware.length === 0) {
    const profileNav = ALL_NAV_ITEMS.find((item) => item.id === 'profile');
    return profileNav ? [profileNav] : [];
  }
  return withHardware;
}

export default function Sidebar({
  currentUser,
  currentTab,
  onTabChange,
  onLogout,
  notificationsCount = 3,
  hardwarePermissions,
  hardwareIsSuperAdmin = false,
  connectionSnapshot,
  customRoles,
}: SidebarProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [confirmLogout, setConfirmLogout] = React.useState(false);
  const [switcherExpanded, setSwitcherExpanded] = React.useState(true);
  const isAdmin = isAdminRole(currentUser.role);

  // Auto-reset logout confirmation banner after 3.5 seconds
  React.useEffect(() => {
    if (confirmLogout) {
      const timer = setTimeout(() => setConfirmLogout(false), 3500);
      return () => clearTimeout(timer);
    }
  }, [confirmLogout]);

  // Dynamically filter navigation links based on centralized RBAC permissions + custom roles + Hardware capabilities
  const navItems = React.useMemo(
    () => getNavItemsForUser(currentUser, hardwarePermissions, hardwareIsSuperAdmin, customRoles),
    [currentUser, hardwareIsSuperAdmin, hardwarePermissions, customRoles]
  );

  const handleLinkClick = (tabId: string) => {
    onTabChange(tabId);
    setMobileMenuOpen(false);
  };

  return (
    <>
      {/* Top Header Bar for Mobile viewports */}
      <header className="lg:hidden h-16 bg-[#120803] border-b border-stone-900/60 px-4 flex items-center justify-end sticky top-0 z-40">

        <div className="flex items-center gap-3">
          {connectionSnapshot && (
            <GlobalConnectionIndicator snapshot={connectionSnapshot} variant="dark" />
          )}

          {/* Mobile Notification Badge */}
          <button className="relative p-1 text-stone-300 hover:text-white" onClick={() => alert("Notification center: 3 new staging updates require QA check.")}>
            <Bell size={18} />
            {notificationsCount > 0 && (
              <span className="absolute -top-1 -right-1 bg-rose-600 text-white font-mono text-[9px] font-bold h-4 w-4 rounded-full flex items-center justify-center">
                {notificationsCount}
              </span>
            )}
          </button>

          {/* Hamburger toggle */}
          <button
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="p-1.5 text-stone-200 hover:text-white border border-stone-700 rounded-lg"
            aria-label="Toggle navigation menu"
          >
            {mobileMenuOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </header>

      {/* sliding mobile sidebar drawer overlay */}
      {mobileMenuOpen && (
        <div
          className="lg:hidden fixed inset-0 z-30 bg-black/60 backdrop-blur-xs"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Primary Left Sidebar for Desktop. Animated/drawer on mobile. */}
      <aside
        className={`fixed lg:sticky top-14 lg:top-0 left-0 bottom-0 z-30 lg:z-10 w-64 bg-[#1a110a] text-stone-300 flex flex-col justify-between border-r border-stone-900/40 transition-transform duration-300 lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        } ${mobileMenuOpen ? 'h-[calc(100vh-56px)]' : 'h-screen'}`}
      >
        {/* User context profile card inside sidebar */}
        <div className="px-4 py-3.5 bg-[#120803] border-b border-stone-900/40 lg:block">
          <div className="flex items-center gap-3">
            {/* Simple User Initials Avatar with custom background */}
            <div className="h-10 w-10 rounded-xl bg-[#593622] text-amber-300 font-bold flex items-center justify-center text-xs shadow border border-stone-800">
              {currentUser.initials}
            </div>
            <div className="flex-1 min-w-0">
              <span className="font-bold text-stone-100 text-xs block truncate">
                {currentUser.name} {currentUser.id === 'user_admin' ? '(You)' : ''}
              </span>
              <span className="text-[10px] text-amber-400/90 font-bold block uppercase tracking-wider">
                {getRoleDisplayName(currentUser.role)}
              </span>
            </div>
          </div>
        </div>

        {/* Scaled Interactive Menu Navigation Links */}
        <nav className="flex-1 px-3 py-6 space-y-1.5 overflow-y-auto">
          {navItems.map((item) => {
            const IconComponent = item.icon;
            const isActive = currentTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleLinkClick(item.id)}
                className="w-full relative flex items-center gap-3.5 px-3.5 py-3 rounded-xl text-xs font-semibold tracking-wide transition-colors group outline-none"
                style={{ contentVisibility: 'auto' }}
              >
                {isActive && (
                  <motion.div
                    layoutId="desktopActiveTabIndicator"
                    className="absolute inset-0 bg-[#593622] rounded-xl border-l-4 border-amber-500 z-0 shadow-sm"
                    transition={{ type: 'spring', stiffness: 350, damping: 28 }}
                  />
                )}
                <span className="relative z-10 flex items-center gap-3.5 w-full">
                  <IconComponent
                    size={16}
                    className={isActive ? 'text-amber-400 font-extrabold' : 'text-stone-500 group-hover:text-stone-300 transition-colors'}
                  />
                  <span className={isActive ? 'text-amber-300 font-extrabold' : 'text-stone-450 group-hover:text-stone-200 transition-colors'}>
                    {item.label}
                  </span>
                </span>
              </button>
            );
          })}
        </nav>

        {/* Workspace Switcher / Admin Panels (Visible to Admins only) */}
        {isAdmin && (
          <div className="px-3 py-3 mx-3 mb-3 rounded-xl bg-[#23170e]/40 border border-stone-900/60 font-sans shadow-inner">
            <button
              onClick={() => setSwitcherExpanded(!switcherExpanded)}
              className="w-full flex items-center justify-between text-[10px] font-black tracking-wider text-amber-500/80 uppercase group hover:text-amber-400 transition"
            >
              <span className="flex items-center gap-1.5">
                <Boxes size={12} className="text-amber-500 animate-pulse" />
                Workspace Switcher
              </span>
              <span className="text-[10px] text-stone-500 group-hover:text-stone-300 transition-colors">
                {switcherExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </span>
            </button>
            
            {switcherExpanded && (
              <div className="mt-2.5 space-y-1.5">
                <a
                  href="https://bhisez-furniture.vercel.app/?view=admin"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between px-3 py-2 rounded-lg text-stone-300 hover:text-white bg-stone-950/40 hover:bg-[#593622]/40 border border-stone-900/50 hover:border-amber-500/30 text-[11px] font-bold transition group"
                >
                  <span className="truncate">Furniture Admin</span>
                  <ArrowUpRight size={11} className="text-stone-500 group-hover:text-amber-400 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-all shrink-0" />
                </a>

                <a
                  href="https://geetas-s-masale-v0-1.onrender.com/admin"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between px-3 py-2 rounded-lg text-stone-300 hover:text-white bg-stone-950/40 hover:bg-[#593622]/40 border border-stone-900/50 hover:border-amber-500/30 text-[11px] font-bold transition group"
                >
                  <span className="truncate">Masale Admin</span>
                  <ArrowUpRight size={11} className="text-stone-500 group-hover:text-amber-400 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-all shrink-0" />
                </a>
              </div>
            )}
          </div>
        )}

        {/* Dedicated Support & Actions block */}
        <div className="p-4 border-t border-stone-900/30 space-y-1.5">
          <PWAInstallButton variant="sidebar" />

          <button
            onClick={() => {
              alert(
                'Help & Staging Guidelines:\n- Admin creates orders and authorizes Dispatches.\n- Carpenters logs Carpentry status along with real photographic uploads.\n- Polish staff tracks and marks Quality passes.'
              );
            }}
            className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-stone-800/30 text-xs font-semibold tracking-wide transition"
          >
            <HelpCircle size={15} className="text-stone-500" />
            Help Guide
          </button>

          <button
            onClick={() => {
              if (confirmLogout) {
                onLogout();
                setConfirmLogout(false);
              } else {
                setConfirmLogout(true);
              }
            }}
            className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-xs font-semibold tracking-wide transition-all ${
              confirmLogout
                ? 'bg-rose-600 text-white shadow-md animate-pulse'
                : 'text-rose-400 hover:text-rose-300 hover:bg-rose-950/25'
            }`}
          >
            <LogOut size={15} className={confirmLogout ? 'text-white font-bold' : 'text-rose-500'} />
            <span>{confirmLogout ? 'Click again to Sign Out' : 'Logout'}</span>
          </button>
        </div>
      </aside>
    </>
  );
}
