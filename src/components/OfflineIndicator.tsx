/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

interface OfflineIndicatorProps {
  isSyncingModule?: boolean;
}

export function OfflineIndicator({ isSyncingModule = false }: OfflineIndicatorProps) {
  const isOnline = useOnlineStatus();

  if (isOnline && !isSyncingModule) {
    return null;
  }

  if (!isOnline) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="bg-amber-950 text-amber-100 border-b border-amber-800/60 px-4 py-2 text-xs font-semibold flex items-center justify-center gap-2"
      >
        <WifiOff size={14} className="text-amber-400 shrink-0" />
        <span>
          Offline mode — showing cached workshop records. Updates will sync automatically once reconnected.
        </span>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 right-4 z-40 pointer-events-none flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/95 backdrop-blur-xs border border-stone-200 shadow-md text-[11px] font-semibold text-stone-600"
    >
      <RefreshCw size={12} className="animate-spin text-[#593622]" />
      <span>Syncing module data...</span>
    </div>
  );
}
