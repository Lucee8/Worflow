/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { MonitorDown } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  variant?: 'sidebar' | 'banner';
}

export function PWAInstallButton({ variant = 'sidebar' }: PWAInstallButtonProps) {
  const { canInstall, isInstalled, isInstalling, promptInstall } = usePWAInstall();

  if (isInstalled || !canInstall) {
    return null;
  }

  if (variant === 'banner') {
    return (
      <button
        type="button"
        onClick={() => void promptInstall()}
        disabled={isInstalling}
        className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#593622] hover:bg-[#402414] text-white text-[11px] font-bold shadow-xs transition cursor-pointer disabled:opacity-60"
      >
        <MonitorDown size={13} />
        <span>{isInstalling ? 'Installing...' : 'Install Windows App'}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void promptInstall()}
      disabled={isInstalling}
      className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-amber-300 hover:text-amber-200 bg-[#593622]/40 hover:bg-[#593622]/70 border border-amber-500/30 text-xs font-semibold tracking-wide transition cursor-pointer disabled:opacity-60"
    >
      <MonitorDown size={15} className="text-amber-400 shrink-0" />
      <span>{isInstalling ? 'Installing App...' : 'Install Desktop App'}</span>
    </button>
  );
}
