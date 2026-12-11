/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { Calendar, Check, RotateCcw, X } from 'lucide-react';
import {
  CNC_DATE_FILTER_OPTIONS,
  CNCDashboardDatePreset,
  isValidYMD,
} from './cncDashboardDateFilter';
import { getKolkataDateString } from './DateRangeFilter';

export interface CNCDateFilterBarProps {
  preset: CNCDashboardDatePreset;
  customStartDate: string;
  customEndDate: string;
  activeRangeLabel: string;
  onApplyFilter: (
    preset: CNCDashboardDatePreset,
    customStart?: string,
    customEnd?: string
  ) => void;
}

export const CNCDateFilterBar: React.FC<CNCDateFilterBarProps> = ({
  preset,
  customStartDate,
  customEndDate,
  activeRangeLabel,
  onApplyFilter,
}) => {
  const todayYMD = getKolkataDateString();

  const [isCustomEditorOpen, setIsCustomEditorOpen] = useState<boolean>(
    preset === 'custom'
  );
  const [draftStart, setDraftStart] = useState<string>(
    isValidYMD(customStartDate) ? customStartDate : todayYMD
  );
  const [draftEnd, setDraftEnd] = useState<string>(
    isValidYMD(customEndDate) ? customEndDate : todayYMD
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (preset === 'custom') {
      if (isValidYMD(customStartDate)) setDraftStart(customStartDate);
      if (isValidYMD(customEndDate)) setDraftEnd(customEndDate);
    }
  }, [preset, customStartDate, customEndDate]);

  const handleSelectPreset = (selected: CNCDashboardDatePreset) => {
    setValidationError(null);
    if (selected === 'custom') {
      const seedStart = isValidYMD(customStartDate) ? customStartDate : todayYMD;
      const seedEnd =
        isValidYMD(customEndDate) && customEndDate >= seedStart
          ? customEndDate
          : seedStart;
      setDraftStart(seedStart);
      setDraftEnd(seedEnd);
      setIsCustomEditorOpen(true);
      return;
    }

    setIsCustomEditorOpen(false);
    onApplyFilter(selected);
  };

  const handleDraftStartChange = (nextStart: string) => {
    setDraftStart(nextStart);
    setValidationError(null);
    if (nextStart && (!draftEnd || draftEnd < nextStart)) {
      setDraftEnd(nextStart);
    }
  };

  const handleDraftEndChange = (nextEnd: string) => {
    if (nextEnd && draftStart && nextEnd < draftStart) {
      setValidationError('End date cannot be earlier than start date.');
      return;
    }
    setValidationError(null);
    setDraftEnd(nextEnd);
  };

  const isDraftRangeValid =
    isValidYMD(draftStart) &&
    isValidYMD(draftEnd) &&
    draftEnd >= draftStart;

  const handleApplyCustom = () => {
    if (!isValidYMD(draftStart) || !isValidYMD(draftEnd)) {
      setValidationError('Please select both a valid start date and end date.');
      return;
    }
    if (draftEnd < draftStart) {
      setValidationError('End date cannot be earlier than start date.');
      return;
    }
    setValidationError(null);
    onApplyFilter('custom', draftStart, draftEnd);
    setIsCustomEditorOpen(false);
  };

  const handleCancelCustom = () => {
    setValidationError(null);
    setDraftStart(isValidYMD(customStartDate) ? customStartDate : todayYMD);
    setDraftEnd(isValidYMD(customEndDate) ? customEndDate : todayYMD);
    setIsCustomEditorOpen(false);
  };

  const handleResetFilter = () => {
    setValidationError(null);
    setDraftStart(todayYMD);
    setDraftEnd(todayYMD);
    setIsCustomEditorOpen(false);
    onApplyFilter('today');
  };

  return (
    <div
      className="bg-white p-3.5 sm:p-4 rounded-2xl border border-stone-200/80 shadow-xs space-y-3"
      role="region"
      aria-label="CNC Dashboard Date Filter"
    >
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        {/* Left: Title + Active Range Display */}
        <div className="flex items-center justify-between sm:justify-start gap-2.5 flex-wrap">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-xl bg-teal-50 text-[#115e59] border border-teal-100 flex items-center justify-center shrink-0">
              <Calendar size={14} />
            </div>
            <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">
              Date Range
            </span>
          </div>

          <span
            data-testid="cnc-active-date-range"
            className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-teal-50 text-[#115e59] border border-teal-200 flex items-center gap-1.5"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-[#115e59]" />
            <span>{activeRangeLabel}</span>
          </span>

          {preset === 'custom' && !isCustomEditorOpen && (
            <button
              type="button"
              onClick={() => handleSelectPreset('custom')}
              className="px-2 py-0.5 rounded-lg text-[11px] font-bold text-[#115e59] bg-teal-50/70 hover:bg-teal-100 border border-teal-200 transition cursor-pointer"
            >
              Edit Dates
            </button>
          )}

          {preset !== 'today' && !isCustomEditorOpen && (
            <button
              type="button"
              onClick={handleResetFilter}
              className="px-2 py-0.5 rounded-lg text-[11px] font-semibold text-slate-600 hover:text-slate-900 bg-stone-100 hover:bg-stone-200 border border-stone-200 inline-flex items-center gap-1 transition cursor-pointer"
              title="Reset date filter to Today"
            >
              <RotateCcw size={11} />
              <span>Reset</span>
            </button>
          )}
        </div>

        {/* Right: 8 Date Filter Preset Pills */}
        <div className="flex items-center flex-wrap bg-stone-100/90 p-1 rounded-xl gap-1">
          {CNC_DATE_FILTER_OPTIONS.map((option) => {
            const isApplied = preset === option.id;
            const isCustomEditing =
              option.id === 'custom' && isCustomEditorOpen && !isApplied;

            return (
              <button
                key={option.id}
                type="button"
                onClick={() => handleSelectPreset(option.id)}
                aria-pressed={isApplied}
                className={`whitespace-nowrap px-2.5 sm:px-3 py-1.5 text-xs font-bold transition rounded-lg cursor-pointer ${
                  isApplied
                    ? 'bg-[#115e59] text-white shadow-xs'
                    : isCustomEditing
                    ? 'bg-teal-50 text-[#115e59] border border-teal-300'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-stone-200/70'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Custom Range Picker Row (Draft state until Apply is clicked) */}
      {isCustomEditorOpen && (
        <div className="pt-2.5 border-t border-stone-100 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center flex-wrap gap-2.5">
            <label className="flex items-center gap-1.5 text-xs">
              <span className="font-bold text-slate-600">Start Date:</span>
              <input
                type="date"
                value={draftStart}
                onChange={(e) => handleDraftStartChange(e.target.value)}
                aria-label="Custom range start date"
                className="px-2.5 py-1.5 bg-stone-50 border border-stone-300 rounded-xl text-xs font-semibold text-slate-800 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#115e59]/25 focus:border-[#115e59]"
              />
            </label>

            <label className="flex items-center gap-1.5 text-xs">
              <span className="font-bold text-slate-600">End Date:</span>
              <input
                type="date"
                value={draftEnd}
                min={draftStart || undefined}
                onChange={(e) => handleDraftEndChange(e.target.value)}
                aria-label="Custom range end date"
                className="px-2.5 py-1.5 bg-stone-50 border border-stone-300 rounded-xl text-xs font-semibold text-slate-800 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#115e59]/25 focus:border-[#115e59]"
              />
            </label>

            {validationError && (
              <span className="text-[11px] font-semibold text-rose-600">
                {validationError}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleApplyCustom}
              disabled={!isDraftRangeValid}
              className="px-3.5 py-1.5 bg-[#115e59] hover:bg-[#0f4c4a] disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer shadow-xs"
            >
              <Check size={13} />
              <span>Apply</span>
            </button>

            <button
              type="button"
              onClick={handleCancelCustom}
              className="px-3 py-1.5 bg-stone-100 hover:bg-stone-200 text-slate-700 rounded-xl text-xs font-bold inline-flex items-center gap-1 transition cursor-pointer"
            >
              <X size={13} />
              <span>Cancel</span>
            </button>

            <button
              type="button"
              onClick={handleResetFilter}
              className="px-3 py-1.5 bg-white hover:bg-stone-50 text-slate-600 border border-stone-200 rounded-xl text-xs font-bold inline-flex items-center gap-1 transition cursor-pointer"
            >
              <RotateCcw size={12} />
              <span>Reset</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
