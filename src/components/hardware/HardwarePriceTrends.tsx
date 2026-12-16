/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Download, TrendingUp } from 'lucide-react';
import { hasHardwareCapability } from '../hardwarePermissions';
import { HardwarePermissionsMap } from '../../types';
import { roundRate } from '../hardwareAccounting';
import { HardwareEmptyState } from './HardwareUICommon';
import {
  computeAllExcelPriceTrendRows,
  computePriceTrendSeriesBoundary,
  exportHardwarePriceTrendsReportBoundary,
  formatDateShort,
  formatINR,
  formatQtyNum,
  formatRateINR,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
  PurchaseTrendPoint,
} from './hardwareUIServiceBoundary';

interface HardwarePriceTrendsProps {
  workspace: HardwareWorkspaceState;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  initialItemId?: string;
  onFeedback?: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

export default function HardwarePriceTrends({
  workspace,
  permissions,
  isSuperAdmin = false,
  initialItemId = '',
  onFeedback,
}: HardwarePriceTrendsProps) {
  const canExport = isSuperAdmin || hasHardwareCapability(permissions, 'reports.export');
  const [exporting, setExporting] = useState(false);

  const activeItems = useMemo(
    () => workspace.items.filter((i) => !i.is_archived),
    [workspace.items]
  );

  const [selectedItemId, setSelectedItemId] = useState(
    initialItemId || (activeItems[0]?.id ?? '')
  );

  useEffect(() => {
    if (initialItemId) {
      setSelectedItemId(initialItemId);
    } else if (!selectedItemId && activeItems.length > 0) {
      setSelectedItemId(activeItems[0].id);
    }
  }, [initialItemId, activeItems, selectedItemId]);

  const selectedItem = useMemo(
    () => activeItems.find((i) => i.id === selectedItemId) || activeItems[0] || null,
    [activeItems, selectedItemId]
  );

  const scopedLedgerSource = useMemo(
    () =>
      workspace.purchaseLedger.length > 0 ? workspace.purchaseLedger : workspace.ledger,
    [workspace.purchaseLedger, workspace.ledger]
  );

  const fullLedgerForMatrix = useMemo(
    () => (workspace.ledger.length > 0 ? workspace.ledger : scopedLedgerSource),
    [workspace.ledger, scopedLedgerSource]
  );

  const allItemsMatrix = useMemo(
    () => computeAllExcelPriceTrendRows(activeItems, fullLedgerForMatrix),
    [activeItems, fullLedgerForMatrix]
  );

  const matrixStats = useMemo(() => {
    const upCount = allItemsMatrix.filter(
      (r) => r.change_vs_previous_inr !== null && r.change_vs_previous_inr > 0.0001
    ).length;
    const pctList = allItemsMatrix
      .map((r) => r.pct_change_vs_previous)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const avgPct =
      pctList.length > 0 ? pctList.reduce((s, v) => s + v, 0) / pctList.length : null;
    return { upCount, avgPct };
  }, [allItemsMatrix]);

  const trend = useMemo(() => {
    if (!selectedItem) return null;

    if (workspace.priceTrendsProjection) {
      const projSummary = workspace.priceTrendsProjection.summaries.find(
        (s) => s.item_id === selectedItem.id
      );
      const projPointsRaw = workspace.priceTrendsProjection.pointsByItemId[selectedItem.id] || [];
      if (projSummary) {
        const points: PurchaseTrendPoint[] = projPointsRaw.map((pt) => ({
          tx_id: pt.tx_id,
          date: pt.transaction_date,
          date_label: formatDateShort(pt.transaction_date),
          supplier_name: pt.supplier_name,
          quantity: pt.quantity,
          unit_rate_excl_gst: pt.unit_rate_excl_gst,
          pct_change_vs_prev: pt.pct_change_vs_prev,
        }));
        const cutoff = new Date();
        cutoff.setMonth(cutoff.getMonth() - 6);
        const cutoffStr = cutoff.toISOString().slice(0, 10);
        const lastSix = points.filter((p) => p.date >= cutoffStr);
        const sixMonthAverageRate =
          lastSix.length > 0
            ? lastSix.reduce((s, p) => s + p.unit_rate_excl_gst, 0) / lastSix.length
            : null;
        const sixMonthVariancePct =
          sixMonthAverageRate && sixMonthAverageRate > 0 && points.length > 0
            ? ((points[points.length - 1].unit_rate_excl_gst - sixMonthAverageRate) /
                sixMonthAverageRate) *
              100
            : null;

        const firstRate = projSummary.first_purchase_rate;
        const pctVsFirst =
          firstRate !== null && firstRate > 0
            ? roundRate(((projSummary.latest_unit_cost - firstRate) / firstRate) * 100)
            : null;

        return {
          summary: {
            item_id: projSummary.item_id,
            item_name: projSummary.item_name,
            unit: projSummary.unit,
            latest_unit_cost: projSummary.latest_unit_cost,
            first_purchase_rate: projSummary.first_purchase_rate,
            previous_purchase_rate: projSummary.previous_purchase_rate,
            pct_change_vs_previous: projSummary.pct_change_vs_previous,
            pct_change_vs_first: pctVsFirst,
            purchase_count: projSummary.purchase_count,
          },
          points,
          sixMonthAverageRate,
          sixMonthVariancePct,
        };
      }
    }

    return computePriceTrendSeriesBoundary(selectedItem, scopedLedgerSource);
  }, [selectedItem, workspace.priceTrendsProjection, scopedLedgerSource]);

  const selectedMatrixRow = useMemo(
    () => allItemsMatrix.find((r) => r.item_id === selectedItem?.id) || null,
    [allItemsMatrix, selectedItem]
  );

  const chartSvg = useMemo(() => {
    if (!trend || trend.points.length === 0) return null;
    const pts = trend.points;
    const width = 460;
    const height = 180;
    const padX = 36;
    const padY = 24;
    const minRate = Math.min(...pts.map((p) => p.unit_rate_excl_gst));
    const maxRate = Math.max(...pts.map((p) => p.unit_rate_excl_gst));
    const range = Math.max(1, maxRate - minRate);

    const coords = pts.map((p, idx) => {
      const x =
        pts.length === 1
          ? width / 2
          : padX + (idx / (pts.length - 1)) * (width - padX * 2);
      const y =
        maxRate === minRate
          ? height / 2
          : height - padY - ((p.unit_rate_excl_gst - minRate) / range) * (height - padY * 2);
      return { x, y, point: p };
    });

    const polylinePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    return { width, height, padX, padY, coords, polylinePoints };
  }, [trend]);

  const handleExport = async (format: 'csv' | 'json') => {
    if (!selectedItem || !trend || !canExport) return;
    setExporting(true);
    try {
      await exportHardwarePriceTrendsReportBoundary({
        item: selectedItem,
        points: trend.points,
        summary: trend.summary,
        format,
      });
      onFeedback?.({
        type: 'success',
        message: `Exported ${format.toUpperCase()} price trends report for ${selectedItem.name}.`,
      });
    } catch (err) {
      onFeedback?.({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setExporting(false);
    }
  };

  if (!selectedItem || !trend) {
    return (
      <div className="bg-white border border-stone-200 rounded-xl p-6">
        <HardwareEmptyState
          icon={<TrendingUp size={20} />}
          title="No hardware items available"
          description="Add hardware items and record purchase invoices to track excl.-GST unit rate trends."
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Selector & Export Bar */}
      <div className="bg-white border border-stone-200 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 flex-1">
          <label className="text-xs font-semibold text-stone-700">Hardware Item:</label>
          <select
            value={selectedItem.id}
            onChange={(e) => setSelectedItemId(e.target.value)}
            className="flex-1 min-w-[240px] max-w-md px-3 py-1.5 text-xs bg-stone-50 border border-stone-200 rounded-lg font-medium text-stone-900"
          >
            {activeItems.map((item) => (
              <option key={item.id} value={item.id}>
                {item.item_code || item.id} · {item.name} (Unit: {item.unit})
              </option>
            ))}
          </select>
          <span className="px-2.5 py-1 rounded bg-[#faf7f4] border border-stone-200 text-[11px] font-semibold text-stone-700">
            Unit: {selectedItem.unit} · Excl. GST
          </span>
        </div>

        {canExport && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExport('csv')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-800 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              <Download size={13} />
              Export CSV
            </button>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExport('json')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              <Download size={13} />
              Export JSON
            </button>
          </div>
        )}
      </div>

      {/* KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-stone-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-stone-600">Latest Unit Rate (Excl. GST)</div>
          <div className="text-2xl font-bold text-[#7c2d12] font-mono mt-1.5 tabular-nums">
            {formatRateINR(trend.summary.latest_unit_cost)} / {selectedItem.unit}
          </div>
          <div className="text-[11px] text-stone-500 mt-1">
            {trend.summary.purchase_count} recorded purchase{trend.summary.purchase_count === 1 ? '' : 's'}
          </div>
        </div>

        <div className="bg-white border border-stone-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-stone-600">6-Month Average Rate</div>
          <div className="text-2xl font-bold text-stone-900 font-mono mt-1.5 tabular-nums">
            {trend.sixMonthAverageRate !== null
              ? `${formatRateINR(trend.sixMonthAverageRate)} / ${selectedItem.unit}`
              : '—'}
          </div>
          <div className="text-[11px] text-stone-500 mt-1">
            First known rate:{' '}
            {selectedMatrixRow?.first_known_rate !== null && selectedMatrixRow?.first_known_rate !== undefined
              ? formatRateINR(selectedMatrixRow.first_known_rate)
              : trend.summary.first_purchase_rate !== null
              ? formatRateINR(trend.summary.first_purchase_rate)
              : '—'}
          </div>
        </div>

        <div className="bg-white border border-stone-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-stone-600">Change vs Previous Purchase</div>
          <div
            className={`text-2xl font-bold font-mono mt-1.5 tabular-nums ${
              (trend.summary.pct_change_vs_previous ?? 0) > 0
                ? 'text-rose-700'
                : (trend.summary.pct_change_vs_previous ?? 0) < 0
                ? 'text-emerald-700'
                : 'text-stone-900'
            }`}
          >
            {trend.summary.pct_change_vs_previous !== null
              ? `${trend.summary.pct_change_vs_previous > 0 ? '+' : ''}${trend.summary.pct_change_vs_previous.toFixed(1)}%`
              : '—'}
          </div>
          <div className="text-[11px] text-stone-500 mt-1">
            Vs first known:{' '}
            {selectedMatrixRow?.pct_change_vs_first_known !== null &&
            selectedMatrixRow?.pct_change_vs_first_known !== undefined
              ? `${selectedMatrixRow.pct_change_vs_first_known > 0 ? '+' : ''}${selectedMatrixRow.pct_change_vs_first_known.toFixed(1)}%`
              : '—'}
          </div>
        </div>

        <div className="bg-white border border-stone-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-stone-600">Latest Rate Minus Avg Cost</div>
          <div
            className={`text-2xl font-bold font-mono mt-1.5 tabular-nums ${
              (selectedMatrixRow?.latest_minus_avg_cost ?? 0) > 0
                ? 'text-rose-700'
                : (selectedMatrixRow?.latest_minus_avg_cost ?? 0) < 0
                ? 'text-emerald-700'
                : 'text-stone-900'
            }`}
          >
            {selectedMatrixRow?.latest_minus_avg_cost !== null &&
            selectedMatrixRow?.latest_minus_avg_cost !== undefined
              ? `${selectedMatrixRow.latest_minus_avg_cost > 0 ? '+' : ''}${formatINR(selectedMatrixRow.latest_minus_avg_cost, 2)}`
              : '—'}
          </div>
          <div className="text-[11px] text-stone-500 mt-1">
            Avg cost in stock: {formatRateINR(selectedItem.avg_unit_cost)}
          </div>
        </div>
      </div>

      {/* Selected Item Chart + Historical Purchase Table */}
      <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
        <div className="xl:col-span-2 bg-white border border-stone-200 rounded-xl p-4 flex flex-col justify-between">
          <div>
            <h4 className="text-xs font-bold text-stone-900 mb-3">Rate Progression (Excl. GST)</h4>
            {!chartSvg ? (
              <div className="py-12 text-center text-xs text-stone-500 bg-[#faf7f4] rounded-lg border border-stone-200">
                No non-reversed PURCHASE entries found for this item.
              </div>
            ) : (
              <div className="bg-[#faf7f4] border border-stone-200 rounded-lg p-3">
                <svg
                  viewBox={`0 0 ${chartSvg.width} ${chartSvg.height}`}
                  className="w-full h-44"
                  role="img"
                  aria-label="Purchase rate progression chart"
                >
                  <line
                    x1={chartSvg.padX}
                    y1={chartSvg.padY}
                    x2={chartSvg.width - chartSvg.padX}
                    y2={chartSvg.padY}
                    stroke="#e7e5e4"
                    strokeDasharray="3 3"
                  />
                  <line
                    x1={chartSvg.padX}
                    y1={chartSvg.height / 2}
                    x2={chartSvg.width - chartSvg.padX}
                    y2={chartSvg.height / 2}
                    stroke="#e7e5e4"
                    strokeDasharray="3 3"
                  />
                  <line
                    x1={chartSvg.padX}
                    y1={chartSvg.height - chartSvg.padY}
                    x2={chartSvg.width - chartSvg.padX}
                    y2={chartSvg.height - chartSvg.padY}
                    stroke="#d6d3d1"
                  />
                  {chartSvg.coords.length > 1 && (
                    <polyline
                      fill="none"
                      stroke="#7c2d12"
                      strokeWidth="2.5"
                      points={chartSvg.polylinePoints}
                    />
                  )}
                  {chartSvg.coords.map((c) => (
                    <g key={c.point.tx_id}>
                      <circle cx={c.x} cy={c.y} r="4" fill="#7c2d12" />
                      <text
                        x={c.x}
                        y={chartSvg.height - 6}
                        textAnchor="middle"
                        fontSize="10"
                        fill="#78716c"
                      >
                        {c.point.date.slice(5)}
                      </text>
                    </g>
                  ))}
                </svg>
              </div>
            )}
          </div>
          <p className="text-[11px] text-stone-500 mt-3 leading-relaxed">
            Only active non-reversed purchases with unit <strong>{selectedItem.unit}</strong> are plotted. GST is excluded from all valuation trends.
          </p>
        </div>

        <div className="xl:col-span-3 bg-white border border-stone-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4]">
            <h4 className="text-xs font-bold text-stone-900">Historical Purchase Rates</h4>
          </div>
          {trend.points.length === 0 ? (
            <HardwareEmptyState
              title="No purchase history yet"
              description="Record a supplier purchase against this SKU to populate historical rates."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-[#faf7f4]/50 text-stone-500 text-[11px] font-semibold">
                    <th className="py-2.5 px-3.5">Date</th>
                    <th className="py-2.5 px-3">Supplier</th>
                    <th className="py-2.5 px-3 text-right">Qty</th>
                    <th className="py-2.5 px-3 text-right">Unit Rate (Excl. GST)</th>
                    <th className="py-2.5 px-3 text-right">Change</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {[...trend.points].reverse().map((pt) => (
                    <tr key={pt.tx_id} className="hover:bg-stone-50/70">
                      <td className="py-2.5 px-3.5 whitespace-nowrap text-stone-700">{pt.date_label}</td>
                      <td className="py-2.5 px-3 font-medium text-stone-900">{pt.supplier_name}</td>
                      <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                        {formatQtyNum(pt.quantity)} {selectedItem.unit}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-900 whitespace-nowrap tabular-nums">
                        {formatRateINR(pt.unit_rate_excl_gst)}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono font-semibold whitespace-nowrap tabular-nums ${
                          (pt.pct_change_vs_prev ?? 0) > 0
                            ? 'text-rose-700'
                            : (pt.pct_change_vs_prev ?? 0) < 0
                            ? 'text-emerald-700'
                            : 'text-stone-500'
                        }`}
                      >
                        {pt.pct_change_vs_prev === null
                          ? 'Base'
                          : `${pt.pct_change_vs_prev > 0 ? '+' : ''}${pt.pct_change_vs_prev.toFixed(1)}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* All Items Price Trend Comparison Matrix (Workbook Price Trend Sheet) */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-bold text-stone-900">
              All Items Price Trend Matrix (How Hardware Prices Have Moved)
            </h4>
            <p className="text-[11px] text-stone-500">
              Automatic from Items opening rates and Purchases · Click any row to inspect rate chart above
            </p>
          </div>
          <div className="flex items-center gap-4 text-[11px] text-stone-600 tabular-nums">
            <span>
              Items Price UP: <strong className="font-mono text-rose-700">{matrixStats.upCount}</strong>
            </span>
            <span>
              Avg vs Previous:{' '}
              <strong className="font-mono text-stone-900">
                {matrixStats.avgPct !== null
                  ? `${matrixStats.avgPct > 0 ? '+' : ''}${matrixStats.avgPct.toFixed(1)}%`
                  : '—'}
              </strong>
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-stone-200 bg-[#faf7f4]/60 text-stone-500 text-[11px] font-semibold">
                <th className="py-2 px-3">Item Code</th>
                <th className="py-2 px-3">Item Name</th>
                <th className="py-2 px-3 text-right">First Known Rate</th>
                <th className="py-2 px-3 text-right">Prev Rate</th>
                <th className="py-2 px-3 text-right">Latest Rate</th>
                <th className="py-2 px-3">Latest Date</th>
                <th className="py-2 px-3 text-right">Chg vs Prev (₹ / %)</th>
                <th className="py-2 px-3 text-right">Chg vs First (₹ / %)</th>
                <th className="py-2 px-3">Trend</th>
                <th className="py-2 px-3 text-right">Avg Cost</th>
                <th className="py-2 px-3 text-right">Latest − Avg</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {allItemsMatrix.map((row) => {
                const isSelected = row.item_id === selectedItem.id;
                return (
                  <tr
                    key={row.item_id}
                    onClick={() => setSelectedItemId(row.item_id)}
                    className={`cursor-pointer transition ${
                      isSelected ? 'bg-[#faf7f4]' : 'hover:bg-stone-50/70'
                    }`}
                  >
                    <td className="py-2 px-3 font-mono text-[11px] font-bold text-[#7c2d12] whitespace-nowrap">
                      {row.item_code || row.item_id}
                    </td>
                    <td className="py-2 px-3 font-medium text-stone-900">{row.item_name}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                      {row.first_known_rate !== null ? formatRateINR(row.first_known_rate) : '—'}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                      {row.previous_purchase_rate !== null ? formatRateINR(row.previous_purchase_rate) : '—'}
                    </td>
                    <td className="py-2 px-3 text-right font-mono font-bold text-stone-900 tabular-nums whitespace-nowrap">
                      {row.purchase_count > 0 ? formatRateINR(row.latest_unit_cost) : '—'}
                    </td>
                    <td className="py-2 px-3 text-stone-600 whitespace-nowrap">
                      {row.latest_purchase_date ? formatDateShort(row.latest_purchase_date) : '—'}
                    </td>
                    <td
                      className={`py-2 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                        (row.change_vs_previous_inr ?? 0) > 0
                          ? 'text-rose-700'
                          : (row.change_vs_previous_inr ?? 0) < 0
                          ? 'text-emerald-700'
                          : 'text-stone-500'
                      }`}
                    >
                      {row.change_vs_previous_inr !== null && row.pct_change_vs_previous !== null
                        ? `${row.change_vs_previous_inr > 0 ? '+' : ''}${formatINR(row.change_vs_previous_inr, 2)} (${row.pct_change_vs_previous > 0 ? '+' : ''}${row.pct_change_vs_previous.toFixed(1)}%)`
                        : '—'}
                    </td>
                    <td
                      className={`py-2 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                        (row.change_vs_first_known_inr ?? 0) > 0
                          ? 'text-rose-700'
                          : (row.change_vs_first_known_inr ?? 0) < 0
                          ? 'text-emerald-700'
                          : 'text-stone-500'
                      }`}
                    >
                      {row.change_vs_first_known_inr !== null && row.pct_change_vs_first_known !== null
                        ? `${row.change_vs_first_known_inr > 0 ? '+' : ''}${formatINR(row.change_vs_first_known_inr, 2)} (${row.pct_change_vs_first_known > 0 ? '+' : ''}${row.pct_change_vs_first_known.toFixed(1)}%)`
                        : '—'}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      {row.trend ? (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            row.trend === 'UP'
                              ? 'bg-rose-50 text-rose-700 border border-rose-200'
                              : row.trend === 'DOWN'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-stone-100 text-stone-700 border border-stone-200'
                          }`}
                        >
                          {row.trend}
                        </span>
                      ) : (
                        <span className="text-stone-400">—</span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                      {formatRateINR(row.avg_cost_in_stock)}
                    </td>
                    <td
                      className={`py-2 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                        (row.latest_minus_avg_cost ?? 0) > 0
                          ? 'text-rose-700'
                          : (row.latest_minus_avg_cost ?? 0) < 0
                          ? 'text-emerald-700'
                          : 'text-stone-500'
                      }`}
                    >
                      {row.latest_minus_avg_cost !== null
                        ? `${row.latest_minus_avg_cost > 0 ? '+' : ''}${formatINR(row.latest_minus_avg_cost, 2)}`
                        : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
