/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Info,
  Loader2,
  ShieldAlert,
  X,
} from 'lucide-react';
import {
  HardwareJobStatus,
  HardwareStockStatus,
  HardwareTransactionType,
} from '../../types';
import { HardwareJobPresentationStatus } from './hardwareUIServiceBoundary';

export const StockStatusBadge: React.FC<{ status: HardwareStockStatus }> = ({ status }) => {
  if (status === 'OUT OF STOCK') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-50 text-red-700 border border-red-200 text-[10px] font-bold uppercase tracking-wide whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-red-600" />
        Out of Stock
      </span>
    );
  }
  if (status === 'REORDER') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-bold uppercase tracking-wide whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-600" />
        Reorder
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold uppercase tracking-wide whitespace-nowrap">
      <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
      Adequate
    </span>
  );
};

export const JobPresentationStatusBadge: React.FC<{
  status: HardwareJobPresentationStatus | HardwareJobStatus;
}> = ({ status }) => {
  if (status === 'Completed') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-100/80 text-emerald-800 border border-emerald-200 text-[11px] font-bold whitespace-nowrap">
        Completed
      </span>
    );
  }
  if (status === 'In Progress') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-100/80 text-sky-800 border border-sky-200 text-[11px] font-bold whitespace-nowrap">
        In Progress
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100/80 text-amber-800 border border-amber-200 text-[11px] font-bold whitespace-nowrap">
      Pending
    </span>
  );
};

export const LedgerTxTypeBadge: React.FC<{
  txType: HardwareTransactionType;
  negativeOverride?: boolean;
}> = ({ txType, negativeOverride }) => {
  if (txType === 'ISSUE' && negativeOverride) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-200 text-[11px] font-bold whitespace-nowrap">
        Issue (Override)
      </span>
    );
  }
  switch (txType) {
    case 'PURCHASE':
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-bold whitespace-nowrap">
          Purchase
        </span>
      );
    case 'ISSUE':
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded bg-orange-100 text-orange-800 border border-orange-200 text-[11px] font-bold whitespace-nowrap">
          Issue
        </span>
      );
    case 'RETURN':
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded bg-sky-100 text-sky-800 border border-sky-200 text-[11px] font-bold whitespace-nowrap">
          Return
        </span>
      );
    case 'ADJUSTMENT':
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded bg-purple-100 text-purple-800 border border-purple-200 text-[11px] font-bold whitespace-nowrap">
          Adjustment
        </span>
      );
    case 'OPENING':
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded bg-stone-100 text-stone-700 border border-stone-200 text-[11px] font-bold whitespace-nowrap">
          Opening
        </span>
      );
    case 'REVERSAL':
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded bg-stone-200/80 text-stone-800 border border-stone-300 text-[11px] font-bold whitespace-nowrap">
          Reversal
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded bg-stone-100 text-stone-700 text-[11px] font-bold">
          {txType}
        </span>
      );
  }
};

export const FeedbackBanner: React.FC<{
  type: 'success' | 'error' | 'info' | 'warning';
  message: string;
  onDismiss?: () => void;
}> = ({ type, message, onDismiss }) => {
  const styles =
    type === 'error'
      ? 'bg-red-50 border-red-200 text-red-900'
      : type === 'warning'
      ? 'bg-amber-50 border-amber-200 text-amber-900'
      : type === 'success'
      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
      : 'bg-sky-50 border-sky-200 text-sky-900';

  const Icon =
    type === 'error'
      ? ShieldAlert
      : type === 'warning'
      ? AlertTriangle
      : type === 'success'
      ? CheckCircle2
      : Info;

  return (
    <div className={`border rounded-lg px-3.5 py-2.5 text-xs flex items-start justify-between gap-3 ${styles}`}>
      <div className="flex items-start gap-2">
        <Icon size={15} className="shrink-0 mt-0.5" />
        <span className="font-medium leading-relaxed">{message}</span>
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="text-current opacity-70 hover:opacity-100 shrink-0 cursor-pointer"
          aria-label="Dismiss notification"
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
};

export const HardwareModal: React.FC<{
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  maxWidthClass?: string;
  children: React.ReactNode;
}> = ({ open, title, subtitle, onClose, maxWidthClass = 'max-w-2xl', children }) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
    >
      <div
        className={`bg-white border border-stone-200 rounded-xl shadow-xl w-full ${maxWidthClass} max-h-[90vh] flex flex-col overflow-hidden`}
      >
        <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-stone-200 bg-[#faf7f4]">
          <div>
            <h3 className="text-sm font-bold text-stone-900">{title}</h3>
            {subtitle && <p className="text-xs text-stone-500 mt-0.5">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-stone-500 hover:text-stone-900 hover:bg-stone-200/60 transition cursor-pointer"
            aria-label="Close modal"
          >
            <X size={16} />
          </button>
        </div>
        <div className="p-5 overflow-y-auto flex-1">{children}</div>
      </div>
    </div>
  );
};

export const PaginationFooter: React.FC<{
  totalItems: number;
  page: number;
  pageSize: number;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextSize: number) => void;
  leftNote?: string;
}> = ({ totalItems, page, pageSize, onPageChange, onPageSizeChange, leftNote }) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIdx = totalItems === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const endIdx = Math.min(totalItems, safePage * pageSize);

  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 py-3 border-t border-stone-200 bg-[#faf7f4]/60 text-xs text-stone-600">
      <div>
        Showing <span className="font-semibold text-stone-900">{startIdx}</span>–
        <span className="font-semibold text-stone-900">{endIdx}</span> of{' '}
        <span className="font-semibold text-stone-900">{totalItems}</span>
        {leftNote ? <span className="text-stone-400"> · {leftNote}</span> : null}
      </div>
      <div className="flex items-center gap-3 flex-wrap">
        {onPageSizeChange && (
          <label className="flex items-center gap-1.5">
            <span className="text-stone-500">Rows:</span>
            <select
              value={pageSize}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
              className="bg-white border border-stone-200 rounded px-2 py-1 text-xs font-medium text-stone-800"
            >
              <option value={10}>10 / page</option>
              <option value={25}>25 / page</option>
              <option value={50}>50 / page</option>
            </select>
          </label>
        )}
        <span className="font-medium text-stone-700">
          Page {safePage} of {totalPages}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-stone-200 bg-white text-stone-700 hover:bg-stone-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            <ChevronLeft size={13} />
            Previous
          </button>
          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => onPageChange(safePage + 1)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-stone-200 bg-white text-stone-700 hover:bg-stone-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            Next
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </div>
  );
};

export const HardwareEmptyState: React.FC<{
  icon?: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}> = ({ icon, title, description, action }) => (
  <div className="flex flex-col items-center justify-center text-center py-12 px-6">
    {icon && <div className="p-3 rounded-xl bg-stone-100 text-stone-500 mb-3">{icon}</div>}
    <h4 className="text-sm font-bold text-stone-900">{title}</h4>
    <p className="text-xs text-stone-500 mt-1 max-w-md">{description}</p>
    {action && <div className="mt-4">{action}</div>}
  </div>
);

export const HardwareLoadingSpinner: React.FC<{ label?: string }> = ({ label = 'Loading hardware records...' }) => (
  <div className="flex items-center justify-center gap-2 py-12 text-xs text-stone-500 font-medium">
    <Loader2 size={16} className="animate-spin text-[#7c2d12]" />
    <span>{label}</span>
  </div>
);
