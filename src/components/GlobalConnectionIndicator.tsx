/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Wifi, WifiOff, Loader2, Clock, AlertCircle } from 'lucide-react';
import type { ConnectionMonitorSnapshot } from '../db/connectionMonitor';
import { formatLastSeenIST } from '../utils/lastSeen';

interface GlobalConnectionIndicatorProps {
  snapshot: ConnectionMonitorSnapshot;
  variant?: 'light' | 'dark';
}

export function GlobalConnectionIndicator({
  snapshot,
  variant = 'light',
}: GlobalConnectionIndicatorProps) {
  const [open, setOpen] = React.useState(false);
  const containerRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  const { state, lastConnectedAt, errorMessage, rtdbConfigured } = snapshot;

  const stateConfig =
    state === 'online'
      ? {
          label: 'Online',
          dotClass: 'bg-emerald-500',
          pulseClass: 'bg-emerald-400',
          badgeLight: 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100/70',
          badgeDark: 'bg-emerald-950/60 text-emerald-300 border-emerald-700/60 hover:bg-emerald-900/60',
          icon: <Wifi size={12} className="shrink-0" />,
          detail: 'Connected to Firebase Realtime Database.',
        }
      : state === 'connecting'
        ? {
            label: 'Connecting',
            dotClass: 'bg-amber-500',
            pulseClass: 'bg-amber-400',
            badgeLight: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100/70',
            badgeDark: 'bg-amber-950/60 text-amber-300 border-amber-700/60 hover:bg-amber-900/60',
            icon: <Loader2 size={12} className="shrink-0 animate-spin" />,
            detail: 'Establishing Firebase Realtime Database connection...',
          }
        : {
            label: 'Offline',
            dotClass: 'bg-rose-500',
            pulseClass: 'bg-rose-400',
            badgeLight: 'bg-rose-50 text-rose-800 border-rose-200 hover:bg-rose-100/70',
            badgeDark: 'bg-rose-950/60 text-rose-300 border-rose-700/60 hover:bg-rose-900/60',
            icon: <WifiOff size={12} className="shrink-0" />,
            detail: errorMessage || 'Firebase Realtime Database is unavailable.',
          };

  const formattedLastConnected = lastConnectedAt ? formatLastSeenIST(lastConnectedAt) : 'Not connected yet';

  return (
    <div ref={containerRef} className="relative inline-flex items-center">
      <button
        id="global-connection-indicator"
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-label={`Firebase connection status: ${stateConfig.label}`}
        title={`${stateConfig.label} — ${stateConfig.detail}`}
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-bold transition cursor-pointer select-none ${
          variant === 'dark' ? stateConfig.badgeDark : stateConfig.badgeLight
        }`}
      >
        <span className="relative flex h-2 w-2 shrink-0">
          {state !== 'offline' && (
            <span
              className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${stateConfig.pulseClass}`}
            />
          )}
          <span className={`relative inline-flex rounded-full h-2 w-2 ${stateConfig.dotClass}`} />
        </span>
        {stateConfig.icon}
        <span>{stateConfig.label}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Firebase connection details"
          className="absolute right-0 top-full mt-2 w-72 rounded-xl bg-white border border-stone-200 shadow-xl p-3.5 text-left z-50"
        >
          <div className="flex items-center justify-between pb-2.5 border-b border-stone-100">
            <span className="text-[11px] font-black uppercase tracking-wider text-stone-500 font-mono">
              Firebase Connection
            </span>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${stateConfig.badgeLight}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${stateConfig.dotClass}`} />
              {stateConfig.label}
            </span>
          </div>

          <div className="pt-2.5 space-y-2 text-xs">
            <div className="flex items-start gap-2 text-stone-700">
              {state === 'offline' ? (
                <AlertCircle size={14} className="text-rose-500 shrink-0 mt-0.5" />
              ) : (
                <Wifi size={14} className={state === 'online' ? 'text-emerald-600 shrink-0 mt-0.5' : 'text-amber-500 shrink-0 mt-0.5'} />
              )}
              <p className="text-[11px] leading-snug font-medium">{stateConfig.detail}</p>
            </div>

            <div className="flex items-center justify-between pt-1.5 border-t border-stone-100 text-[11px] text-stone-500">
              <span className="inline-flex items-center gap-1 font-medium">
                <Clock size={12} className="text-stone-400" />
                Last Connected (IST)
              </span>
              <span className="font-mono font-semibold text-stone-700">{formattedLastConnected}</span>
            </div>

            {!rtdbConfigured && (
              <p className="text-[10px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5 leading-snug">
                Enable Firebase Realtime Database and add <code className="font-mono">databaseURL</code> to Firebase configuration to activate live presence.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
