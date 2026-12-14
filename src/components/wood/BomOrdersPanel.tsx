/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bookmark,
  CheckCircle2,
  ClipboardCheck,
  Download,
  Hammer,
  Layers,
  Package,
  Plus,
  RotateCcw,
  Search,
  Send,
  ShoppingCart,
  Trash2,
  Unlock,
  Wrench,
} from 'lucide-react';
import {
  HardwareIssueAllocation,
  HardwareItemV2,
  HardwareJob,
  HardwareStaffMember,
  Order,
  OrderFlowProductLine,
  ProjectBOMLineItem,
  ProjectBOMRecord,
  StatusLog,
  User,
  WoodAllocation,
  WoodItemV2,
} from '../../types';
import {
  createHardwareJobTransaction,
  recordIssueTransaction,
  recordReturnTransaction,
} from '../../db/hardwareService';
import {
  consumeWoodForBomTransaction,
  parseFriendlyWoodError,
  releaseWoodReservationTransaction,
  reserveWoodForBomTransaction,
  returnWoodAgainstAllocationTransaction,
  saveProjectBomTransaction,
} from '../../db/woodService';
import { generateSafeFirestoreId } from '../../db/activityService';
import {
  BomLineEvaluation,
  buildCombinedPurchaseRequisition,
  evaluateProjectBomSummary,
  findLinkedHardwareJobForLine,
  formatPurchaseRequisitionCsv,
} from '../mrpBomHelpers';
import {
  computeWoodFreeStock,
  roundQty,
  WOOD_RETURN_REASONS,
} from '../woodAccounting';
import {
  formatDateShort,
  formatINR,
  formatQtyNum,
  HARDWARE_RETURN_REASONS,
  parseFriendlyHardwareError,
  todayISTDateString,
} from '../hardware/hardwareUIServiceBoundary';
import { HardwareEmptyState, HardwareModal } from '../hardware/HardwareUICommon';

interface BomOrdersPanelProps {
  orderLines: OrderFlowProductLine[];
  includeDispatched: boolean;
  onToggleIncludeDispatched: (next: boolean) => void;
  activeOrderId: string;
  onSelectOrderId: (orderId: string) => void;
  bomByProjectId: ReadonlyMap<string, ProjectBOMRecord>;
  woodItems: WoodItemV2[];
  woodAllocations: WoodAllocation[];
  hardwareItems: HardwareItemV2[];
  hardwareJobs: HardwareJob[];
  hardwareAllocations: HardwareIssueAllocation[];
  hardwareStaff: HardwareStaffMember[];
  canManageHardwareJobs: boolean;
  canIssueHardware: boolean;
  canOverrideNegativeHardware: boolean;
  canReturnHardware: boolean;
  canSeeHardwareValuation: boolean;
  currentUser?: User | null;
  onOrderUpdate?: (updatedOrder: Order, newLog?: StatusLog) => void;
  onNotify: (type: 'success' | 'error' | 'info' | 'warning', message: string) => void;
}

const READINESS_BADGE: Record<string, string> = {
  'Issued / Fulfilled': 'bg-emerald-50 text-emerald-800 border-emerald-200',
  'Reserved & Ready': 'bg-sky-50 text-sky-800 border-sky-200',
  'Ready for Production': 'bg-emerald-50 text-emerald-700 border-emerald-200',
  'Partially Available': 'bg-amber-50 text-amber-800 border-amber-200',
  'Procurement Required': 'bg-red-50 text-red-800 border-red-200',
  'No Requirements': 'bg-stone-100 text-stone-600 border-stone-200',
};

const LINE_STATUS_BADGE: Record<string, string> = {
  ISSUED: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  RESERVED: 'bg-sky-100 text-sky-800 border-sky-200',
  READY: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  PARTIAL: 'bg-amber-100 text-amber-800 border-amber-200',
  SHORTAGE: 'bg-red-100 text-red-800 border-red-200',
  UNLINKED: 'bg-stone-100 text-stone-700 border-stone-200',
};

export const BomOrdersPanel: React.FC<BomOrdersPanelProps> = ({
  orderLines,
  includeDispatched,
  onToggleIncludeDispatched,
  activeOrderId,
  onSelectOrderId,
  bomByProjectId,
  woodItems,
  woodAllocations,
  hardwareItems,
  hardwareJobs,
  hardwareAllocations,
  hardwareStaff,
  canManageHardwareJobs,
  canIssueHardware,
  canOverrideNegativeHardware,
  canReturnHardware,
  canSeeHardwareValuation,
  currentUser,
  onOrderUpdate,
  onNotify,
}) => {
  const [orderSearch, setOrderSearch] = useState('');
  const [addType, setAddType] = useState<'wood' | 'hardware'>('wood');
  const [addMasterId, setAddMasterId] = useState('');
  const [addCustomName, setAddCustomName] = useState('');
  const [addUnit, setAddUnit] = useState('sheets');
  const [addQty, setAddQty] = useState('1');
  const [addNotes, setAddNotes] = useState('');

  const [busyAction, setBusyAction] = useState(false);
  const [reqModalOpen, setReqModalOpen] = useState(false);

  // Action modal for Reserve / Release / Consume / Return Wood / Issue HW / Return HW / Earmark HW / Edit Qty
  const [actionModal, setActionModal] = useState<{
    kind:
      | 'reserve_wood'
      | 'release_wood'
      | 'consume_wood'
      | 'return_wood'
      | 'issue_hw'
      | 'return_hw'
      | 'earmark_hw'
      | 'edit_qty';
    evalRow: BomLineEvaluation;
  } | null>(null);
  const [modalQty, setModalQty] = useState('1');
  const [modalReason, setModalReason] = useState('');
  const [modalStaffId, setModalStaffId] = useState('');
  const [modalAllocId, setModalAllocId] = useState('');
  const [modalOverrideReason, setModalOverrideReason] = useState('');

  const activeWoodOptions = useMemo(
    () => woodItems.filter((w) => !w.is_archived).sort((a, b) => a.name.localeCompare(b.name)),
    [woodItems]
  );

  const activeHwOptions = useMemo(
    () => hardwareItems.filter((h) => !h.is_archived).sort((a, b) => a.name.localeCompare(b.name)),
    [hardwareItems]
  );

  const selectedLine = useMemo(
    () => orderLines.find((l) => l.order_id === activeOrderId) || orderLines[0] || null,
    [orderLines, activeOrderId]
  );

  const siblingLines = useMemo(() => {
    if (!selectedLine) return [];
    return orderLines.filter((l) => l.parent_group_id === selectedLine.parent_group_id);
  }, [orderLines, selectedLine]);

  const activeLineSummaries = useMemo(() => {
    const map = new Map<string, ReturnType<typeof evaluateProjectBomSummary>>();
    for (const line of orderLines) {
      const bomRec = bomByProjectId.get(line.order_id);
      const linkedJob = findLinkedHardwareJobForLine(line, hardwareJobs);
      map.set(
        line.order_id,
        evaluateProjectBomSummary({
          bomItems: bomRec?.items || [],
          orderId: line.order_id,
          orderLineId: line.order_line_id,
          woodInventory: woodItems,
          hardwareInventory: hardwareItems,
          woodAllocations,
          hardwareAllocations,
          linkedHardwareJob: linkedJob,
        })
      );
    }
    return map;
  }, [orderLines, bomByProjectId, woodItems, hardwareItems, woodAllocations, hardwareAllocations, hardwareJobs]);

  const filteredOrderLines = useMemo(() => {
    const q = orderSearch.trim().toLowerCase();
    if (!q) return orderLines;
    return orderLines.filter(
      (l) =>
        l.article_no.toLowerCase().includes(q) ||
        l.customer_name.toLowerCase().includes(q) ||
        l.product_name.toLowerCase().includes(q) ||
        l.order_line_id.toLowerCase().includes(q)
    );
  }, [orderLines, orderSearch]);

  const selectedBomRecord = selectedLine ? bomByProjectId.get(selectedLine.order_id) || null : null;
  const selectedLinkedJob = selectedLine
    ? findLinkedHardwareJobForLine(selectedLine, hardwareJobs)
    : null;
  const selectedSummary = selectedLine ? activeLineSummaries.get(selectedLine.order_id) || null : null;

  const requisitionRows = useMemo(
    () =>
      selectedSummary
        ? buildCombinedPurchaseRequisition(selectedSummary, { canSeeHardwareValuation })
        : [],
    [selectedSummary, canSeeHardwareValuation]
  );

  const handleAddBomLine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedLine) return;
    const reqQty = roundQty(Number(addQty));
    if (!Number.isFinite(reqQty) || reqQty <= 0) {
      onNotify('warning', 'Required quantity must be greater than 0.');
      return;
    }

    let resolvedName = addCustomName.trim();
    let resolvedUnit = addUnit.trim() || 'pcs';
    let resolvedMatId: string | undefined;

    if (addMasterId) {
      if (addType === 'wood') {
        const w = activeWoodOptions.find((x) => x.id === addMasterId);
        if (w) {
          resolvedMatId = w.id;
          resolvedName = w.name;
          resolvedUnit = w.unit;
        }
      } else {
        const h = activeHwOptions.find((x) => x.id === addMasterId);
        if (h) {
          resolvedMatId = h.id;
          resolvedName = h.name;
          resolvedUnit = h.unit;
        }
      }
    }

    if (!resolvedName) {
      onNotify('warning', 'Select a material from master inventory or enter a custom material name.');
      return;
    }

    const existingItems = selectedBomRecord?.items || [];
    const newLine: ProjectBOMLineItem = {
      id: generateSafeFirestoreId('boml'),
      ...(resolvedMatId ? { material_id: resolvedMatId } : {}),
      name: resolvedName,
      type: addType,
      order_line_id: selectedLine.order_line_id,
      required_qty: reqQty,
      reserved_qty: 0,
      issued_qty: 0,
      returned_qty: 0,
      unit: resolvedUnit,
      ...(addNotes.trim() ? { notes: addNotes.trim() } : {}),
      updated_at: new Date().toISOString(),
    };

    setBusyAction(true);
    try {
      await saveProjectBomTransaction({
        actor: currentUser,
        projectId: selectedLine.order_id,
        order_id: selectedLine.order_id,
        order_line_id: selectedLine.order_line_id,
        article_no: selectedLine.article_no,
        items: [...existingItems, newLine],
      });
      onNotify('success', `Added "${resolvedName}" to BOM for ${selectedLine.article_no}.`);
      setAddMasterId('');
      setAddCustomName('');
      setAddQty('1');
      setAddNotes('');
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDeleteBomLine = async (row: BomLineEvaluation) => {
    if (!selectedLine || !selectedBomRecord) return;
    if (row.projectReservedQty > 0 || row.projectNetIssuedQty > 0) {
      onNotify(
        'warning',
        `Cannot remove "${row.bomItem.name}" while stock is reserved (${row.projectReservedQty}) or issued (${row.projectNetIssuedQty}). Release or return first.`
      );
      return;
    }
    setBusyAction(true);
    try {
      const nextItems = selectedBomRecord.items.filter((i) => i.id !== row.bomItem.id);
      await saveProjectBomTransaction({
        actor: currentUser,
        projectId: selectedLine.order_id,
        order_id: selectedLine.order_id,
        order_line_id: selectedLine.order_line_id,
        article_no: selectedLine.article_no,
        items: nextItems,
      });
      onNotify('success', `Removed "${row.bomItem.name}" from BOM.`);
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCreateLinkedHwJob = async () => {
    if (!selectedLine) return;
    setBusyAction(true);
    try {
      const job = await createHardwareJobTransaction({
        actor: currentUser,
        order_id: selectedLine.order_id,
        order_line_id: selectedLine.order_line_id,
        parent_order_id: selectedLine.parent_group_id,
        order_doc_id: selectedLine.order_id,
        product_name: selectedLine.product_name,
        category: selectedLine.category,
        sub_category: selectedLine.sub_category,
        quantity_units: selectedLine.quantity_units,
        customer_name: selectedLine.customer_name,
      });
      onNotify('success', `Created Hardware Job ${job.job_number} for ${selectedLine.article_no}.`);
    } catch (err) {
      onNotify('error', parseFriendlyHardwareError(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleReserveAllAvailableWood = async () => {
    if (!selectedLine || !selectedSummary) return;
    const candidates = selectedSummary.evaluations.filter(
      (ev) => ev.bomItem.type === 'wood' && ev.masterId && ev.reservableMoreQty > 0
    );
    if (candidates.length === 0) {
      onNotify('info', 'No additional unreserved Wood stock is available to reserve for this BOM.');
      return;
    }

    setBusyAction(true);
    let reservedLines = 0;
    try {
      for (const ev of candidates) {
        await reserveWoodForBomTransaction({
          actor: currentUser,
          item_id: ev.masterId!,
          order_id: selectedLine.order_id,
          order_line_id: selectedLine.order_line_id,
          article_no: selectedLine.article_no,
          product_name: selectedLine.product_name,
          bom_line_id: ev.bomItem.id,
          quantity: ev.reservableMoreQty,
        });
        reservedLines += 1;
      }
      onNotify('success', `Reserved available Wood stock across ${reservedLines} BOM line(s).`);
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setBusyAction(false);
    }
  };

  const openModal = (
    kind: NonNullable<typeof actionModal>['kind'],
    evalRow: BomLineEvaluation
  ) => {
    setActionModal({ kind, evalRow });
    setModalOverrideReason('');
    if (kind === 'reserve_wood') {
      setModalQty(String(Math.max(0.01, evalRow.reservableMoreQty || evalRow.remainingRequiredQty)));
      setModalReason('');
    } else if (kind === 'release_wood') {
      setModalQty(String(evalRow.projectReservedQty));
      setModalReason('BOM reservation released back to free store');
    } else if (kind === 'consume_wood') {
      setModalQty(String(Math.max(0.01, evalRow.remainingRequiredQty || 1)));
      setModalReason('');
    } else if (kind === 'return_wood') {
      setModalQty(String(Math.max(0.01, evalRow.projectNetIssuedQty)));
      setModalReason(WOOD_RETURN_REASONS[0]);
    } else if (kind === 'issue_hw') {
      setModalQty(String(Math.max(0.01, evalRow.remainingRequiredQty || 1)));
      setModalStaffId(hardwareStaff.find((s) => s.is_active !== false)?.id || '');
      setModalReason('');
    } else if (kind === 'return_hw') {
      const openAllocs = hardwareAllocations.filter(
        (a) =>
          a.item_id === evalRow.masterId &&
          a.job_id === selectedLinkedJob?.id &&
          !a.is_reversed &&
          Number(a.remaining_returnable_quantity) > 0
      );
      setModalAllocId(openAllocs[0]?.id || '');
      setModalQty(String(openAllocs[0]?.remaining_returnable_quantity || 1));
      setModalReason(HARDWARE_RETURN_REASONS[0]);
    } else if (kind === 'earmark_hw') {
      setModalQty(String(evalRow.projectReservedQty || evalRow.remainingRequiredQty));
      setModalReason('');
    } else if (kind === 'edit_qty') {
      setModalQty(String(evalRow.bomItem.required_qty));
      setModalReason('');
    }
  };

  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actionModal || !selectedLine) return;
    const { kind, evalRow } = actionModal;
    const qtyNum = roundQty(Number(modalQty));

    setBusyAction(true);
    try {
      if (kind === 'reserve_wood') {
        await reserveWoodForBomTransaction({
          actor: currentUser,
          item_id: evalRow.masterId!,
          order_id: selectedLine.order_id,
          order_line_id: selectedLine.order_line_id,
          article_no: selectedLine.article_no,
          product_name: selectedLine.product_name,
          bom_line_id: evalRow.bomItem.id,
          quantity: qtyNum,
        });
        onNotify('success', `Reserved ${qtyNum} ${evalRow.bomItem.unit} of "${evalRow.bomItem.name}".`);
      } else if (kind === 'release_wood') {
        await releaseWoodReservationTransaction({
          actor: currentUser,
          item_id: evalRow.masterId!,
          order_id: selectedLine.order_id,
          order_line_id: selectedLine.order_line_id,
          article_no: selectedLine.article_no,
          bom_line_id: evalRow.bomItem.id,
          quantity: qtyNum,
          reason: modalReason || undefined,
        });
        onNotify('success', `Released ${qtyNum} ${evalRow.bomItem.unit} back to free Wood stock.`);
      } else if (kind === 'consume_wood') {
        await consumeWoodForBomTransaction({
          actor: currentUser,
          item_id: evalRow.masterId!,
          quantity: qtyNum,
          order_id: selectedLine.order_id,
          order_line_id: selectedLine.order_line_id,
          article_no: selectedLine.article_no,
          product_name: selectedLine.product_name,
          bom_line_id: evalRow.bomItem.id,
        });
        onNotify('success', `Consumed ${qtyNum} ${evalRow.bomItem.unit} of "${evalRow.bomItem.name}".`);
      } else if (kind === 'return_wood') {
        const alloc = woodAllocations.find(
          (a) =>
            a.item_id === evalRow.masterId &&
            a.order_id === selectedLine.order_id &&
            (a.order_line_id === selectedLine.order_line_id || a.bom_line_id === evalRow.bomItem.id)
        );
        if (!alloc) throw new Error('No returnable Wood allocation found for this BOM line.');
        await returnWoodAgainstAllocationTransaction({
          actor: currentUser,
          allocation_id: alloc.id,
          quantity: qtyNum,
          reason: modalReason,
        });
        onNotify('success', `Returned ${qtyNum} ${evalRow.bomItem.unit} of "${evalRow.bomItem.name}" at locked rate.`);
      } else if (kind === 'issue_hw') {
        let targetJob = selectedLinkedJob;
        if (!targetJob) {
          if (!canManageHardwareJobs) {
            throw new Error(
              'A Hardware Job must exist before issuing Hardware via BOM (requires jobs.manage).'
            );
          }
          targetJob = await createHardwareJobTransaction({
            actor: currentUser,
            order_id: selectedLine.order_id,
            order_line_id: selectedLine.order_line_id,
            parent_order_id: selectedLine.parent_group_id,
            order_doc_id: selectedLine.order_id,
            product_name: selectedLine.product_name,
            category: selectedLine.category,
            sub_category: selectedLine.sub_category,
            quantity_units: selectedLine.quantity_units,
            customer_name: selectedLine.customer_name,
          });
        }
        const chosenStaff = hardwareStaff.find((s) => s.id === modalStaffId);
        await recordIssueTransaction({
          actor: currentUser,
          item_id: evalRow.masterId!,
          quantity: qtyNum,
          job_id: targetJob.id,
          staff_id: chosenStaff?.id,
          staff_name: chosenStaff?.name,
          override_reason: modalOverrideReason.trim() || undefined,
          notes: `BOM Issue · ${selectedLine.article_no}`,
        });
        // Sync BOM planned issued counter without ever touching mrp_hardware.reserved_stock
        if (selectedBomRecord) {
          const nextItems = selectedBomRecord.items.map((l) =>
            l.id === evalRow.bomItem.id
              ? {
                  ...l,
                  issued_qty: roundQty((Number(l.issued_qty) || 0) + qtyNum),
                  reserved_qty: roundQty(Math.max(0, (Number(l.reserved_qty) || 0) - qtyNum)),
                  updated_at: new Date().toISOString(),
                }
              : l
          );
          await saveProjectBomTransaction({
            actor: currentUser,
            projectId: selectedLine.order_id,
            order_id: selectedLine.order_id,
            order_line_id: selectedLine.order_line_id,
            article_no: selectedLine.article_no,
            items: nextItems,
          });
        }
        onNotify('success', `Issued ${qtyNum} ${evalRow.bomItem.unit} via Hardware V2 (${targetJob.job_number}).`);
      } else if (kind === 'return_hw') {
        if (!modalAllocId) throw new Error('Select a Hardware issue allocation to return against.');
        await recordReturnTransaction({
          actor: currentUser,
          original_issue_tx_id: modalAllocId,
          quantity: qtyNum,
          reason: modalReason,
          notes: `BOM Return · ${selectedLine.article_no}`,
        });
        if (selectedBomRecord) {
          const nextItems = selectedBomRecord.items.map((l) =>
            l.id === evalRow.bomItem.id
              ? {
                  ...l,
                  returned_qty: roundQty((Number(l.returned_qty) || 0) + qtyNum),
                  updated_at: new Date().toISOString(),
                }
              : l
          );
          await saveProjectBomTransaction({
            actor: currentUser,
            projectId: selectedLine.order_id,
            order_id: selectedLine.order_id,
            order_line_id: selectedLine.order_line_id,
            article_no: selectedLine.article_no,
            items: nextItems,
          });
        }
        onNotify('success', `Returned ${qtyNum} ${evalRow.bomItem.unit} via Hardware V2.`);
      } else if (kind === 'earmark_hw' && selectedBomRecord) {
        const nextItems = selectedBomRecord.items.map((l) =>
          l.id === evalRow.bomItem.id
            ? { ...l, reserved_qty: Math.max(0, qtyNum), updated_at: new Date().toISOString() }
            : l
        );
        await saveProjectBomTransaction({
          actor: currentUser,
          projectId: selectedLine.order_id,
          order_id: selectedLine.order_id,
          order_line_id: selectedLine.order_line_id,
          article_no: selectedLine.article_no,
          items: nextItems,
        });
        onNotify('success', `Updated BOM hardware planned earmark (${qtyNum} ${evalRow.bomItem.unit}).`);
      } else if (kind === 'edit_qty' && selectedBomRecord) {
        if (qtyNum <= 0) throw new Error('Required quantity must be positive.');
        const nextItems = selectedBomRecord.items.map((l) =>
          l.id === evalRow.bomItem.id
            ? { ...l, required_qty: qtyNum, updated_at: new Date().toISOString() }
            : l
        );
        await saveProjectBomTransaction({
          actor: currentUser,
          projectId: selectedLine.order_id,
          order_id: selectedLine.order_id,
          order_line_id: selectedLine.order_line_id,
          article_no: selectedLine.article_no,
          items: nextItems,
        });
        onNotify('success', `Updated required quantity for "${evalRow.bomItem.name}".`);
      }

      setActionModal(null);
    } catch (err) {
      const msg =
        kind === 'issue_hw' || kind === 'return_hw'
          ? parseFriendlyHardwareError(err)
          : parseFriendlyWoodError(err);
      onNotify('error', msg);
    } finally {
      setBusyAction(false);
    }
  };

  const handleAdvanceOrderStage = () => {
    if (!selectedLine || !onOrderUpdate) return;
    const prevStage = selectedLine.order.current_status;
    const nextStage = 'Making Started';
    if (prevStage === nextStage) return;
    const updatedOrder: Order = {
      ...selectedLine.order,
      current_status: nextStage,
      stage: nextStage,
    };
    const log: StatusLog = {
      id: generateSafeFirestoreId('log'),
      order_id: selectedLine.order.id,
      stage: nextStage,
      changed_by: currentUser?.id || 'mrp_planner',
      changed_by_name: currentUser?.name || currentUser?.id || 'MRP Planner',
      changed_by_role: currentUser?.role || 'manager',
      timestamp: new Date().toISOString(),
      note: `BOM material requirements verified & staged in MRP (${prevStage} -> ${nextStage})`,
    };
    onOrderUpdate(updatedOrder, log);
    onNotify('success', `Updated Order ${selectedLine.article_no} stage to "${nextStage}".`);
  };

  const handleExportRequisition = () => {
    if (!selectedLine || requisitionRows.length === 0) return;
    const csv = formatPurchaseRequisitionCsv(selectedLine.article_no, requisitionRows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `purchase_req_${selectedLine.article_no.replace(/[^a-zA-Z0-9_-]/g, '_')}_${todayISTDateString()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
      {/* Left Sidebar: Confirmed OrderFlow Product Lines */}
      <div className="xl:col-span-4 bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="p-3.5 border-b border-stone-200 bg-[#faf7f4] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-stone-900 uppercase tracking-wider">
              OrderFlow Product Lines ({filteredOrderLines.length})
            </h3>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-stone-600 cursor-pointer">
              <input
                type="checkbox"
                checked={includeDispatched}
                onChange={(e) => onToggleIncludeDispatched(e.target.checked)}
                className="rounded border-stone-300"
              />
              Include Dispatched
            </label>
          </div>
          <div className="relative">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
            <input
              type="text"
              value={orderSearch}
              onChange={(e) => setOrderSearch(e.target.value)}
              placeholder="Search article, customer, product..."
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-stone-200 rounded-lg bg-white"
            />
          </div>
        </div>

        <div className="max-h-[640px] overflow-y-auto divide-y divide-stone-100">
          {filteredOrderLines.length === 0 ? (
            <HardwareEmptyState
              icon={<Package size={20} />}
              title="No matching OrderFlow lines"
              description="Create an order in OrderFlow or toggle 'Include Dispatched' to view completed orders."
            />
          ) : (
            filteredOrderLines.map((line) => {
              const summary = activeLineSummaries.get(line.order_id);
              const isSelected = selectedLine?.order_id === line.order_id;
              const linkedHwJob = findLinkedHardwareJobForLine(line, hardwareJobs);
              return (
                <button
                  key={`${line.order_id}::${line.order_line_id}`}
                  type="button"
                  onClick={() => onSelectOrderId(line.order_id)}
                  className={`w-full text-left p-3 transition-colors cursor-pointer ${
                    isSelected ? 'bg-[#7c2d12]/[0.06] border-l-4 border-[#7c2d12]' : 'hover:bg-stone-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-bold text-stone-900">
                        {line.article_no}{' '}
                        {line.quotation_ref && (
                          <span className="text-[10px] font-mono text-stone-500 font-normal">
                            · {line.quotation_ref}
                          </span>
                        )}
                      </p>
                      <p className="text-[11px] font-medium text-stone-700 mt-0.5">{line.customer_name}</p>
                      <p className="text-[11px] text-stone-500">{line.product_name} ({line.quantity_units} qty)</p>
                    </div>
                    <span
                      className={`px-1.5 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${
                        READINESS_BADGE[summary?.readiness || 'No Requirements']
                      }`}
                    >
                      {summary?.readiness || 'No Requirements'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-stone-500 mt-2">
                    <span>
                      Stage: <strong className="text-stone-700">{line.current_status}</strong>
                    </span>
                    <span>
                      {summary && summary.totalLines > 0
                        ? `${summary.woodLines}W / ${summary.hardwareLines}HW`
                        : '0 BOM lines'}
                      {linkedHwJob ? ` · ${linkedHwJob.job_number}` : ''}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right Main Area: Active Product Line BOM */}
      <div className="xl:col-span-8 space-y-4">
        {!selectedLine || !selectedSummary ? (
          <div className="bg-white border border-stone-200 rounded-xl">
            <HardwareEmptyState
              icon={<ClipboardCheck size={24} />}
              title="Select an OrderFlow Product Line"
              description="Choose a confirmed order on the left to configure Wood & Hardware BOM requirements, reserve stock, issue materials, and build purchase requisitions."
            />
          </div>
        ) : (
          <>
            {/* Order Header + Sibling Multi-line Switcher + Hardware Job Link */}
            <div className="bg-white border border-stone-200 rounded-xl p-4 space-y-3">
              <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs px-2 py-0.5 rounded bg-stone-100 border border-stone-200 font-bold text-stone-800">
                      {selectedLine.article_no}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded border text-[11px] font-bold ${
                        READINESS_BADGE[selectedSummary.readiness]
                      }`}
                    >
                      {selectedSummary.readiness}
                    </span>
                    <span className="text-[11px] text-stone-500">
                      Delivery: <strong className="text-stone-800">{formatDateShort(selectedLine.delivery_date)}</strong>
                    </span>
                  </div>
                  <h3 className="text-base font-bold text-stone-900 mt-1.5">
                    {selectedLine.customer_name} — {selectedLine.product_name}
                  </h3>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Size: {selectedLine.size} · Primary Material: {selectedLine.material || '—'} · Qty:{' '}
                    <strong className="text-stone-800">{selectedLine.quantity_units}</strong> · Current Stage:{' '}
                    <strong className="text-[#7c2d12]">{selectedLine.current_status}</strong>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {selectedLinkedJob ? (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-stone-100 border border-stone-200 text-xs font-semibold text-stone-800">
                      <Wrench size={13} className="text-[#7c2d12]" />
                      HW Job {selectedLinkedJob.job_number} ({selectedLinkedJob.status})
                    </span>
                  ) : (
                    canManageHardwareJobs && (
                      <button
                        type="button"
                        disabled={busyAction}
                        onClick={handleCreateLinkedHwJob}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-200 bg-white text-xs font-semibold text-stone-700 hover:bg-stone-50 cursor-pointer"
                      >
                        <Wrench size={13} /> Link Hardware Job
                      </button>
                    )
                  )}

                  {onOrderUpdate &&
                    selectedLine.current_status !== 'Making Started' &&
                    selectedLine.current_status !== 'Dispatched' && (
                      <button
                        type="button"
                        onClick={handleAdvanceOrderStage}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#7c2d12] text-white text-xs font-semibold hover:bg-[#5c1f0a] cursor-pointer"
                      >
                        <Send size={13} /> Move to Making Started
                      </button>
                    )}
                </div>
              </div>

              {siblingLines.length > 1 && (
                <div className="pt-2.5 border-t border-stone-100 flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-[11px] font-semibold text-stone-500 mr-1">
                    Linked Order Lines ({siblingLines.length}):
                  </span>
                  {siblingLines.map((sib) => (
                    <button
                      key={sib.order_id}
                      type="button"
                      onClick={() => onSelectOrderId(sib.order_id)}
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer ${
                        sib.order_id === selectedLine.order_id
                          ? 'bg-[#7c2d12] text-white border-[#7c2d12]'
                          : 'bg-[#faf7f4] text-stone-700 border-stone-200 hover:bg-stone-100'
                      }`}
                    >
                      {sib.article_no} · {sib.sub_category || sib.product_name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Add Material Requirement Bar */}
            <form onSubmit={handleAddBomLine} className="bg-white border border-stone-200 rounded-xl p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-bold text-stone-900">Add BOM Requirement (Wood or Hardware)</h4>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={handleReserveAllAvailableWood}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 font-semibold hover:bg-amber-100 disabled:opacity-50 cursor-pointer"
                  >
                    <Bookmark size={13} /> Reserve Available Wood
                  </button>
                  <button
                    type="button"
                    onClick={() => setReqModalOpen(true)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white text-stone-800 font-semibold hover:bg-stone-50 cursor-pointer"
                  >
                    <ShoppingCart size={13} /> Purchase Requisition ({requisitionRows.length})
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                <label className="md:col-span-2 block">
                  <span className="font-semibold text-stone-700">Type</span>
                  <select
                    value={addType}
                    onChange={(e) => {
                      const nextT = e.target.value as 'wood' | 'hardware';
                      setAddType(nextT);
                      setAddMasterId('');
                      setAddUnit(nextT === 'wood' ? 'sheets' : 'pcs');
                    }}
                    className="mt-1 w-full px-2.5 py-2 border border-stone-200 rounded-lg bg-white"
                  >
                    <option value="wood">Wood & Boards</option>
                    <option value="hardware">Hardware</option>
                  </select>
                </label>

                <label className="md:col-span-5 block">
                  <span className="font-semibold text-stone-700">Master Material</span>
                  <select
                    value={addMasterId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setAddMasterId(id);
                      if (addType === 'wood') {
                        const w = activeWoodOptions.find((x) => x.id === id);
                        if (w) setAddUnit(w.unit);
                      } else {
                        const h = activeHwOptions.find((x) => x.id === id);
                        if (h) setAddUnit(h.unit);
                      }
                    }}
                    className="mt-1 w-full px-2.5 py-2 border border-stone-200 rounded-lg bg-white"
                  >
                    <option value="">-- Custom / Unlinked Material Name --</option>
                    {addType === 'wood'
                      ? activeWoodOptions.map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.item_code || w.id} · {w.name} (Free: {formatQtyNum(computeWoodFreeStock(w))} {w.unit})
                          </option>
                        ))
                      : activeHwOptions.map((h) => (
                          <option key={h.id} value={h.id}>
                            {h.item_code || h.id} · {h.name} (Stock: {formatQtyNum(h.available_stock)} {h.unit})
                          </option>
                        ))}
                  </select>
                </label>

                {!addMasterId ? (
                  <label className="md:col-span-3 block">
                    <span className="font-semibold text-stone-700">Custom Material Name *</span>
                    <input
                      type="text"
                      value={addCustomName}
                      onChange={(e) => setAddCustomName(e.target.value)}
                      placeholder="e.g. Custom 12mm Veneer Ply"
                      className="mt-1 w-full px-2.5 py-2 border border-stone-200 rounded-lg"
                    />
                  </label>
                ) : (
                  <label className="md:col-span-3 block">
                    <span className="font-semibold text-stone-700">Cutting / Fitting Note</span>
                    <input
                      type="text"
                      value={addNotes}
                      onChange={(e) => setAddNotes(e.target.value)}
                      placeholder="e.g. Carcass sides / Doors"
                      className="mt-1 w-full px-2.5 py-2 border border-stone-200 rounded-lg"
                    />
                  </label>
                )}

                <label className="md:col-span-1 block">
                  <span className="font-semibold text-stone-700">Qty *</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={addQty}
                    onChange={(e) => setAddQty(e.target.value)}
                    className="mt-1 w-full px-2 py-2 border border-stone-200 rounded-lg tabular-nums"
                  />
                </label>

                <div className="md:col-span-1">
                  <button
                    type="submit"
                    disabled={busyAction}
                    className="w-full inline-flex items-center justify-center gap-1 px-3 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
                  >
                    <Plus size={14} /> Add
                  </button>
                </div>
              </div>
            </form>

            {/* Unified BOM Table */}
            <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
              {selectedSummary.evaluations.length === 0 ? (
                <HardwareEmptyState
                  icon={<Layers size={20} />}
                  title="No BOM lines configured for this product line"
                  description="Add Wood boards, Plywood, Veneers, and Hardware fittings above to reserve stock and track production issuance."
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#faf7f4] border-b border-stone-200 text-[11px] font-semibold text-stone-600 uppercase">
                        <th className="py-2.5 px-3.5">Material</th>
                        <th className="py-2.5 px-3 text-right">Master Free</th>
                        <th className="py-2.5 px-3 text-right">Required</th>
                        <th className="py-2.5 px-3 text-right">Reserved</th>
                        <th className="py-2.5 px-3 text-right">Net Issued</th>
                        <th className="py-2.5 px-3 text-right">Shortage</th>
                        <th className="py-2.5 px-3">Status</th>
                        <th className="py-2.5 px-3.5 text-right">Workflow Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {selectedSummary.evaluations.map((ev) => {
                        const isWood = ev.bomItem.type === 'wood';
                        const hasLinkedMaster = Boolean(ev.masterId);
                        return (
                          <tr key={ev.bomItem.id} className="hover:bg-[#faf7f4]/50">
                            <td className="py-2.5 px-3.5">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                                    isWood
                                      ? 'bg-amber-50 text-amber-900 border border-amber-200'
                                      : 'bg-sky-50 text-sky-900 border border-sky-200'
                                  }`}
                                >
                                  {isWood ? 'Wood' : 'HW'}
                                </span>
                                {ev.masterCode && (
                                  <span className="font-mono text-[10px] text-stone-500">{ev.masterCode}</span>
                                )}
                              </div>
                              <p className="font-semibold text-stone-900 mt-1">{ev.bomItem.name}</p>
                              {ev.bomItem.notes && (
                                <p className="text-[11px] text-stone-500">{ev.bomItem.notes}</p>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums">
                              {hasLinkedMaster ? (
                                <>
                                  <span className="font-semibold text-stone-900">{formatQtyNum(ev.freeStock)}</span>{' '}
                                  <span className="text-[10px] text-stone-500">{ev.bomItem.unit}</span>
                                </>
                              ) : (
                                <span className="text-stone-400">Unlinked</span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right font-semibold tabular-nums">
                              <button
                                type="button"
                                onClick={() => openModal('edit_qty', ev)}
                                className="underline decoration-dotted underline-offset-2 hover:text-[#7c2d12] cursor-pointer"
                                title="Edit required qty"
                              >
                                {formatQtyNum(ev.bomItem.required_qty)}
                              </button>
                            </td>
                            <td className="py-2.5 px-3 text-right text-amber-800 font-semibold tabular-nums">
                              {formatQtyNum(ev.projectReservedQty)}
                            </td>
                            <td className="py-2.5 px-3 text-right text-emerald-800 font-semibold tabular-nums">
                              {formatQtyNum(ev.projectNetIssuedQty)}
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums">
                              {ev.shortageQty > 0 ? (
                                <span className="font-bold text-red-700">{formatQtyNum(ev.shortageQty)}</span>
                              ) : (
                                <span className="text-stone-400">0</span>
                              )}
                            </td>
                            <td className="py-2.5 px-3">
                              <span
                                className={`inline-flex px-2 py-0.5 rounded border text-[10px] font-bold ${
                                  LINE_STATUS_BADGE[ev.status]
                                }`}
                              >
                                {ev.status}
                              </span>
                            </td>
                            <td className="py-2.5 px-3.5 text-right">
                              <div className="inline-flex flex-wrap justify-end gap-1">
                                {isWood && hasLinkedMaster && (
                                  <>
                                    {ev.reservableMoreQty > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => openModal('reserve_wood', ev)}
                                        className="px-2 py-1 rounded border border-amber-300 bg-amber-50 text-amber-900 text-[11px] font-semibold hover:bg-amber-100 cursor-pointer"
                                      >
                                        Reserve
                                      </button>
                                    )}
                                    {ev.projectReservedQty > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => openModal('release_wood', ev)}
                                        title="Release reserved Wood"
                                        className="px-2 py-1 rounded border border-stone-200 text-stone-700 text-[11px] font-semibold hover:bg-stone-100 cursor-pointer inline-flex items-center gap-0.5"
                                      >
                                        <Unlock size={11} /> Release
                                      </button>
                                    )}
                                    {(ev.freeStock > 0 || ev.projectReservedQty > 0) && (
                                      <button
                                        type="button"
                                        onClick={() => openModal('consume_wood', ev)}
                                        className="px-2 py-1 rounded bg-[#7c2d12] text-white text-[11px] font-semibold hover:bg-[#5c1f0a] cursor-pointer inline-flex items-center gap-0.5"
                                      >
                                        <Hammer size={11} /> Consume
                                      </button>
                                    )}
                                    {ev.projectNetIssuedQty > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => openModal('return_wood', ev)}
                                        className="px-2 py-1 rounded border border-sky-200 bg-sky-50 text-sky-800 text-[11px] font-semibold hover:bg-sky-100 cursor-pointer inline-flex items-center gap-0.5"
                                      >
                                        <RotateCcw size={11} /> Return
                                      </button>
                                    )}
                                  </>
                                )}

                                {!isWood && hasLinkedMaster && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => openModal('earmark_hw', ev)}
                                      className="px-2 py-1 rounded border border-stone-200 text-stone-700 text-[11px] font-semibold hover:bg-stone-100 cursor-pointer"
                                      title="BOM-level planned quantity earmark (does not mutate mrp_hardware.reserved_stock)"
                                    >
                                      Earmark
                                    </button>
                                    {canIssueHardware && (selectedLinkedJob || canManageHardwareJobs) && (
                                      <button
                                        type="button"
                                        onClick={() => openModal('issue_hw', ev)}
                                        className="px-2 py-1 rounded bg-[#7c2d12] text-white text-[11px] font-semibold hover:bg-[#5c1f0a] cursor-pointer"
                                      >
                                        Issue HW
                                      </button>
                                    )}
                                    {canReturnHardware &&
                                      selectedLinkedJob &&
                                      ev.projectNetIssuedQty > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => openModal('return_hw', ev)}
                                          className="px-2 py-1 rounded border border-sky-200 bg-sky-50 text-sky-800 text-[11px] font-semibold hover:bg-sky-100 cursor-pointer"
                                        >
                                          Return HW
                                        </button>
                                      )}
                                  </>
                                )}

                                {ev.projectReservedQty <= 0 && ev.projectNetIssuedQty <= 0 && (
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteBomLine(ev)}
                                    className="p-1.5 rounded text-stone-400 hover:text-red-600 hover:bg-red-50 cursor-pointer"
                                    title="Remove BOM line"
                                  >
                                    <Trash2 size={13} />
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
          </>
        )}
      </div>

      {/* Action Modal */}
      <HardwareModal
        open={Boolean(actionModal)}
        title={
          actionModal?.kind === 'reserve_wood'
            ? 'Reserve Wood for Order Line'
            : actionModal?.kind === 'release_wood'
            ? 'Release Reserved Wood'
            : actionModal?.kind === 'consume_wood'
            ? 'Consume / Issue Wood to Production'
            : actionModal?.kind === 'return_wood'
            ? 'Return Unused Wood at Locked Cost'
            : actionModal?.kind === 'issue_hw'
            ? 'Issue Hardware via Hardware V2'
            : actionModal?.kind === 'return_hw'
            ? 'Return Hardware via Hardware V2'
            : actionModal?.kind === 'earmark_hw'
            ? 'Set BOM Hardware Planned Earmark'
            : 'Update Required BOM Quantity'
        }
        subtitle={actionModal ? `${actionModal.evalRow.bomItem.name} (${selectedLine?.article_no || ''})` : undefined}
        onClose={() => setActionModal(null)}
        maxWidthClass="max-w-md"
      >
        {actionModal && (
          <form onSubmit={handleModalSubmit} className="space-y-3 text-xs">
            {actionModal.kind === 'issue_hw' && (
              <>
                <p className="text-stone-600">
                  Routes through Hardware V2 transactional ledger (`recordIssueTransaction`) and links to Job{' '}
                  <strong>{selectedLinkedJob?.job_number || 'Auto-Create on Issue'}</strong>.
                </p>
                <label className="block">
                  <span className="font-semibold text-stone-700">Recipient Workshop Staff (Optional)</span>
                  <select
                    value={modalStaffId}
                    onChange={(e) => setModalStaffId(e.target.value)}
                    className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
                  >
                    <option value="">-- Unspecified Workshop Floor --</option>
                    {hardwareStaff
                      .filter((s) => s.is_active !== false)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.staff_code ? `${s.staff_code} · ` : ''}
                          {s.name} ({s.designation})
                        </option>
                      ))}
                  </select>
                </label>
              </>
            )}

            {actionModal.kind === 'return_hw' && (
              <label className="block">
                <span className="font-semibold text-stone-700">Original Hardware Issue Allocation *</span>
                <select
                  required
                  value={modalAllocId}
                  onChange={(e) => setModalAllocId(e.target.value)}
                  className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
                >
                  {hardwareAllocations
                    .filter(
                      (a) =>
                        a.item_id === actionModal.evalRow.masterId &&
                        a.job_id === selectedLinkedJob?.id &&
                        !a.is_reversed &&
                        Number(a.remaining_returnable_quantity) > 0
                    )
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.issue_tx_id} · Returnable: {formatQtyNum(a.remaining_returnable_quantity)}
                      </option>
                    ))}
                </select>
              </label>
            )}

            <label className="block">
              <span className="font-semibold text-stone-700">
                Quantity ({actionModal.evalRow.bomItem.unit}) *
              </span>
              <input
                type="number"
                step="0.01"
                min={actionModal.kind === 'earmark_hw' ? '0' : '0.01'}
                required
                value={modalQty}
                onChange={(e) => setModalQty(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>

            {actionModal.kind === 'issue_hw' &&
              Number(modalQty) > actionModal.evalRow.freeStock &&
              canOverrideNegativeHardware && (
                <label className="block">
                  <span className="font-semibold text-amber-800">
                    Negative Stock Override Reason (Stock: {formatQtyNum(actionModal.evalRow.freeStock)}) *
                  </span>
                  <input
                    type="text"
                    required
                    minLength={3}
                    value={modalOverrideReason}
                    onChange={(e) => setModalOverrideReason(e.target.value)}
                    placeholder="Emergency workshop issue before bill entry"
                    className="mt-1 w-full px-3 py-2 border border-amber-300 rounded-lg"
                  />
                </label>
              )}

            {(actionModal.kind === 'release_wood' ||
              actionModal.kind === 'return_wood' ||
              actionModal.kind === 'return_hw') && (
              <label className="block">
                <span className="font-semibold text-stone-700">Reason *</span>
                <input
                  type="text"
                  required
                  minLength={3}
                  value={modalReason}
                  onChange={(e) => setModalReason(e.target.value)}
                  className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
                />
              </label>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setActionModal(null)}
                className="px-4 py-2 rounded-lg border border-stone-200 font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busyAction}
                className="px-4 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
              >
                {busyAction ? 'Processing...' : 'Confirm'}
              </button>
            </div>
          </form>
        )}
      </HardwareModal>

      {/* Combined Purchase Requisition Modal */}
      <HardwareModal
        open={reqModalOpen}
        title="Combined Wood & Hardware Purchase Requisition"
        subtitle={selectedLine ? `Shortages for ${selectedLine.article_no} · ${selectedLine.customer_name}` : undefined}
        onClose={() => setReqModalOpen(false)}
        maxWidthClass="max-w-3xl"
      >
        <div className="space-y-3 text-xs">
          {requisitionRows.length === 0 ? (
            <div className="py-8 text-center text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl">
              <CheckCircle2 size={24} className="mx-auto mb-2" />
              <p className="font-bold">Zero Shortages</p>
              <p className="text-emerald-700 mt-0.5">All Wood and Hardware BOM requirements are covered by current inventory or active reservations.</p>
            </div>
          ) : (
            <>
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex items-center justify-between gap-2 text-amber-950">
                <div className="flex items-center gap-2">
                  <AlertTriangle size={15} />
                  <span>
                    <strong>{requisitionRows.length}</strong> material line(s) short of requirement.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleExportRequisition}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] cursor-pointer"
                >
                  <Download size={13} /> Export CSV
                </button>
              </div>
              <div className="overflow-x-auto border border-stone-200 rounded-xl">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#faf7f4] border-b border-stone-200 text-[11px] text-stone-600 uppercase">
                      <th className="py-2 px-3">Material</th>
                      <th className="py-2 px-3">Type</th>
                      <th className="py-2 px-3 text-right">Shortage</th>
                      <th className="py-2 px-3">Supplier Hint</th>
                      <th className="py-2 px-3 text-right">Est. Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {requisitionRows.map((r) => (
                      <tr key={r.bomLineId}>
                        <td className="py-2 px-3">
                          <p className="font-semibold text-stone-900">{r.name}</p>
                          <p className="text-[10px] font-mono text-stone-500">{r.materialCode || 'UNLINKED'}</p>
                        </td>
                        <td className="py-2 px-3">{r.type === 'wood' ? 'Wood & Boards' : 'Hardware'}</td>
                        <td className="py-2 px-3 text-right font-bold text-red-700 tabular-nums">
                          {formatQtyNum(r.shortageQty)} {r.unit}
                        </td>
                        <td className="py-2 px-3 text-stone-600">{r.supplierHint}</td>
                        <td className="py-2 px-3 text-right font-semibold tabular-nums">
                          {r.estimatedCost === null ? 'Restricted' : formatINR(r.estimatedCost)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </HardwareModal>
    </div>
  );
};
