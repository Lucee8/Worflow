/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Customer,
  HardwareIssueAllocation,
  HardwareItemV2,
  HardwareJob,
  HardwareSupplier,
  Order,
  OrderFlowProductLine,
  ProjectBOMLineItem,
  ProjectBOMRecord,
  PurchaseRequisitionLine,
  PurchaseRequisitionScope,
  WoodAllocation,
  WoodItemV2,
  WoodSupplier,
} from '../types';
import type { HardwareItem, WoodItem } from './mrpHelpers';
import { buildHardwareJobId } from './hardwareAccounting';
import { computeWoodFreeStock, roundCurrency, roundQty } from './woodAccounting';

export function extractConfirmedOrderFlowProductLines(
  orders: ReadonlyArray<Order>,
  customers: ReadonlyArray<Customer> = [],
  options?: { includeDispatched?: boolean }
): OrderFlowProductLine[] {
  const customerMap = new Map<string, string>();
  for (const c of customers) {
    if (c.id) customerMap.set(c.id, c.name);
  }

  const includeDispatched = Boolean(options?.includeDispatched);

  return orders
    .filter((o) => {
      if (!o || !o.id) return false;
      const status = String(o.current_status || o.stage || 'Pending').trim();
      if (!includeDispatched && status.toLowerCase() === 'dispatched') {
        return false;
      }
      return true;
    })
    .map((o) => {
      const orderLineId = (o.quotation_item_id || o.id).trim();
      const parentGroupId = (o.parent_order_id || o.quotation_ref || o.id).trim();
      const productName =
        [o.category, o.sub_category].filter(Boolean).join(' · ') ||
        o.wood_schedule?.model_name ||
        o.article_no ||
        o.id;
      const resolvedSize = o.size === 'Custom' && o.custom_size ? o.custom_size : o.size || 'Standard';

      return {
        order_id: o.id,
        order_line_id: orderLineId,
        parent_group_id: parentGroupId,
        article_no: o.article_no || o.id,
        customer_id: o.customer_id || '',
        customer_name: customerMap.get(o.customer_id) || 'Walk-in / Customer',
        product_name: productName,
        category: o.category || '',
        sub_category: o.sub_category || '',
        size: resolvedSize,
        material: o.material || '',
        color_shade: o.color_shade || '',
        quantity_units: Math.max(1, Number(o.no_of_units) || 1),
        current_status: o.current_status || o.stage || 'Pending',
        delivery_date: o.delivery_date || '',
        quotation_ref: o.quotation_ref,
        quotation_item_id: o.quotation_item_id,
        order: o,
      };
    })
    .sort((a, b) => {
      const groupCmp = a.parent_group_id.localeCompare(b.parent_group_id);
      if (groupCmp !== 0) return groupCmp;
      return a.article_no.localeCompare(b.article_no);
    });
}

export function findLinkedHardwareJobForLine(
  line: Pick<OrderFlowProductLine, 'order_id' | 'order_line_id'>,
  jobs: ReadonlyArray<HardwareJob>
): HardwareJob | null {
  const expectedId = buildHardwareJobId(line.order_id, line.order_line_id);
  const legacyId = buildHardwareJobId(line.order_id);
  return (
    jobs.find((j) => j.id === expectedId) ||
    jobs.find(
      (j) =>
        j.order_id === line.order_id &&
        (j.order_line_id || '').trim() === line.order_line_id.trim()
    ) ||
    jobs.find((j) => j.id === legacyId) ||
    jobs.find((j) => j.order_id === line.order_id) ||
    null
  );
}

export function matchBomMasterWood(
  bomItem: Pick<ProjectBOMLineItem, 'material_id' | 'name'>,
  woodInventory: ReadonlyArray<WoodItem | WoodItemV2>
): (WoodItem | WoodItemV2) | null {
  if (bomItem.material_id) {
    const byId = woodInventory.find((w) => w.id === bomItem.material_id);
    if (byId) return byId;
  }
  const needle = String(bomItem.name || '').trim().toLowerCase();
  if (!needle) return null;
  return (
    woodInventory.find((w) => !w.is_archived && w.name.trim().toLowerCase() === needle) ||
    woodInventory.find((w) => w.name.trim().toLowerCase() === needle) ||
    null
  );
}

export function matchBomMasterHardware(
  bomItem: Pick<ProjectBOMLineItem, 'material_id' | 'name'>,
  hardwareInventory: ReadonlyArray<HardwareItem | HardwareItemV2>
): (HardwareItem | HardwareItemV2) | null {
  if (bomItem.material_id) {
    const byId = hardwareInventory.find((h) => h.id === bomItem.material_id);
    if (byId) return byId;
  }
  const needle = String(bomItem.name || '').trim().toLowerCase();
  if (!needle) return null;
  return (
    hardwareInventory.find((h) => !h.is_archived && h.name.trim().toLowerCase() === needle) ||
    hardwareInventory.find((h) => h.name.trim().toLowerCase() === needle) ||
    null
  );
}

export type BomLineEvaluationStatus =
  | 'UNLINKED'
  | 'ISSUED'
  | 'RESERVED'
  | 'READY'
  | 'PARTIAL'
  | 'SHORTAGE';

export interface BomLineEvaluation {
  bomItem: ProjectBOMLineItem;
  matchedWood: (WoodItem | WoodItemV2) | null;
  matchedHardware: (HardwareItem | HardwareItemV2) | null;
  masterId: string | null;
  masterCode?: string;
  onHandStock: number;
  freeStock: number;
  globalReservedStock: number;
  projectReservedQty: number;
  projectIssuedQty: number;
  projectReturnedQty: number;
  projectNetIssuedQty: number;
  remainingRequiredQty: number;
  reservableMoreQty: number;
  shortageQty: number;
  unitCost: number;
  estimatedShortageCost: number;
  status: BomLineEvaluationStatus;
}

export function evaluateBomLine(params: {
  bomItem: ProjectBOMLineItem;
  orderId: string;
  orderLineId: string;
  woodInventory: ReadonlyArray<WoodItem | WoodItemV2>;
  hardwareInventory: ReadonlyArray<HardwareItem | HardwareItemV2>;
  woodAllocations?: ReadonlyArray<WoodAllocation>;
  hardwareAllocations?: ReadonlyArray<HardwareIssueAllocation>;
  linkedHardwareJob?: HardwareJob | null;
}): BomLineEvaluation {
  const {
    bomItem,
    orderId,
    orderLineId,
    woodInventory,
    hardwareInventory,
    woodAllocations = [],
    hardwareAllocations = [],
    linkedHardwareJob = null,
  } = params;

  const requiredQty = roundQty(Math.max(0, Number(bomItem.required_qty) || 0));

  if (bomItem.type === 'wood') {
    const matchedWood = matchBomMasterWood(bomItem, woodInventory);
    const alloc = matchedWood
      ? woodAllocations.find(
          (a) =>
            a.item_id === matchedWood.id &&
            a.order_id === orderId &&
            (a.order_line_id === orderLineId || a.bom_line_id === bomItem.id)
        )
      : undefined;

    const projectReservedQty = roundQty(
      Math.max(0, alloc ? alloc.reserved_quantity : Number(bomItem.reserved_qty) || 0)
    );
    const projectIssuedQty = roundQty(
      Math.max(0, alloc ? alloc.issued_quantity : Number(bomItem.issued_qty) || 0)
    );
    const projectReturnedQty = roundQty(
      Math.max(0, alloc ? alloc.returned_quantity : Number(bomItem.returned_qty) || 0)
    );
    const projectNetIssuedQty = roundQty(Math.max(0, projectIssuedQty - projectReturnedQty));
    const remainingRequiredQty = roundQty(Math.max(0, requiredQty - projectNetIssuedQty));

    if (!matchedWood) {
      return {
        bomItem,
        matchedWood: null,
        matchedHardware: null,
        masterId: null,
        onHandStock: 0,
        freeStock: 0,
        globalReservedStock: 0,
        projectReservedQty,
        projectIssuedQty,
        projectReturnedQty,
        projectNetIssuedQty,
        remainingRequiredQty,
        reservableMoreQty: 0,
        shortageQty: remainingRequiredQty,
        unitCost: 0,
        estimatedShortageCost: 0,
        status: 'UNLINKED',
      };
    }

    const onHandStock = roundQty(Math.max(0, Number(matchedWood.available_stock) || 0));
    const globalReservedStock = roundQty(Math.max(0, Number(matchedWood.reserved_stock) || 0));
    const freeStock = computeWoodFreeStock(matchedWood);
    const effectiveCoverage = roundQty(freeStock + projectReservedQty);
    const unreservedNeed = roundQty(Math.max(0, remainingRequiredQty - projectReservedQty));
    const reservableMoreQty = roundQty(Math.min(unreservedNeed, freeStock));
    const shortageQty = roundQty(Math.max(0, remainingRequiredQty - effectiveCoverage));
    const unitCost = Number(matchedWood.avg_unit_cost ?? matchedWood.unit_cost) || 0;

    let status: BomLineEvaluationStatus = 'READY';
    if (remainingRequiredQty <= 0) {
      status = 'ISSUED';
    } else if (shortageQty > 0) {
      status = effectiveCoverage > 0 || projectReservedQty > 0 ? 'PARTIAL' : 'SHORTAGE';
    } else if (projectReservedQty >= remainingRequiredQty) {
      status = 'RESERVED';
    }

    return {
      bomItem,
      matchedWood,
      matchedHardware: null,
      masterId: matchedWood.id,
      masterCode: matchedWood.item_code || matchedWood.item_code_normalized,
      onHandStock,
      freeStock,
      globalReservedStock,
      projectReservedQty,
      projectIssuedQty,
      projectReturnedQty,
      projectNetIssuedQty,
      remainingRequiredQty,
      reservableMoreQty,
      shortageQty,
      unitCost,
      estimatedShortageCost: roundCurrency(shortageQty * unitCost),
      status,
    };
  }

  // Hardware BOM line — strictly reads Hardware V2 inventory & job allocations without mutating mrp_hardware.reserved_stock
  const matchedHardware = matchBomMasterHardware(bomItem, hardwareInventory);
  const jobId = linkedHardwareJob?.id;
  const hwAllocsForItem =
    matchedHardware && jobId
      ? hardwareAllocations.filter(
          (a) => a.item_id === matchedHardware.id && a.job_id === jobId && !a.is_reversed
        )
      : [];

  const allocIssued = hwAllocsForItem.reduce((s, a) => s + (Number(a.issued_quantity) || 0), 0);
  const allocReturned = hwAllocsForItem.reduce((s, a) => s + (Number(a.returned_quantity) || 0), 0);
  const projectIssuedQty = roundQty(
    hwAllocsForItem.length > 0 ? allocIssued : Number(bomItem.issued_qty) || 0
  );
  const projectReturnedQty = roundQty(
    hwAllocsForItem.length > 0 ? allocReturned : Number(bomItem.returned_qty) || 0
  );
  const projectNetIssuedQty = roundQty(Math.max(0, projectIssuedQty - projectReturnedQty));
  const remainingRequiredQty = roundQty(Math.max(0, requiredQty - projectNetIssuedQty));
  const projectReservedQty = roundQty(Math.max(0, Number(bomItem.reserved_qty) || 0));

  if (!matchedHardware) {
    return {
      bomItem,
      matchedWood: null,
      matchedHardware: null,
      masterId: null,
      onHandStock: 0,
      freeStock: 0,
      globalReservedStock: 0,
      projectReservedQty,
      projectIssuedQty,
      projectReturnedQty,
      projectNetIssuedQty,
      remainingRequiredQty,
      reservableMoreQty: 0,
      shortageQty: remainingRequiredQty,
      unitCost: 0,
      estimatedShortageCost: 0,
      status: 'UNLINKED',
    };
  }

  const onHandStock = roundQty(Number(matchedHardware.available_stock) || 0);
  const freeStock = roundQty(Math.max(0, onHandStock));
  const shortageQty = roundQty(Math.max(0, remainingRequiredQty - freeStock));
  const unitCost = Number(matchedHardware.avg_unit_cost ?? matchedHardware.unit_cost) || 0;

  let status: BomLineEvaluationStatus = 'READY';
  if (remainingRequiredQty <= 0) {
    status = 'ISSUED';
  } else if (shortageQty > 0) {
    status = freeStock > 0 ? 'PARTIAL' : 'SHORTAGE';
  }

  return {
    bomItem,
    matchedWood: null,
    matchedHardware,
    masterId: matchedHardware.id,
    masterCode: matchedHardware.item_code || matchedHardware.item_code_normalized,
    onHandStock,
    freeStock,
    globalReservedStock: roundQty(Math.max(0, Number(matchedHardware.reserved_stock) || 0)),
    projectReservedQty,
    projectIssuedQty,
    projectReturnedQty,
    projectNetIssuedQty,
    remainingRequiredQty,
    reservableMoreQty: 0,
    shortageQty,
    unitCost,
    estimatedShortageCost: roundCurrency(shortageQty * unitCost),
    status,
  };
}

export type ProjectBomReadiness =
  | 'No Requirements'
  | 'Issued / Fulfilled'
  | 'Ready for Production'
  | 'Reserved & Ready'
  | 'Partially Available'
  | 'Procurement Required';

export interface ProjectBomSummary {
  readiness: ProjectBomReadiness;
  totalLines: number;
  woodLines: number;
  hardwareLines: number;
  satisfiedLines: number;
  shortageLines: number;
  unlinkedLines: number;
  totalEstimatedShortageCost: number;
  evaluations: BomLineEvaluation[];
}

export function evaluateProjectBomSummary(params: {
  bomItems: ReadonlyArray<ProjectBOMLineItem>;
  orderId: string;
  orderLineId: string;
  woodInventory: ReadonlyArray<WoodItem | WoodItemV2>;
  hardwareInventory: ReadonlyArray<HardwareItem | HardwareItemV2>;
  woodAllocations?: ReadonlyArray<WoodAllocation>;
  hardwareAllocations?: ReadonlyArray<HardwareIssueAllocation>;
  linkedHardwareJob?: HardwareJob | null;
}): ProjectBomSummary {
  const evaluations = params.bomItems.map((bomItem) =>
    evaluateBomLine({
      bomItem,
      orderId: params.orderId,
      orderLineId: params.orderLineId,
      woodInventory: params.woodInventory,
      hardwareInventory: params.hardwareInventory,
      woodAllocations: params.woodAllocations,
      hardwareAllocations: params.hardwareAllocations,
      linkedHardwareJob: params.linkedHardwareJob,
    })
  );

  if (evaluations.length === 0) {
    return {
      readiness: 'No Requirements',
      totalLines: 0,
      woodLines: 0,
      hardwareLines: 0,
      satisfiedLines: 0,
      shortageLines: 0,
      unlinkedLines: 0,
      totalEstimatedShortageCost: 0,
      evaluations,
    };
  }

  const woodLines = evaluations.filter((e) => e.bomItem.type === 'wood').length;
  const hardwareLines = evaluations.filter((e) => e.bomItem.type === 'hardware').length;
  const unlinkedLines = evaluations.filter((e) => e.status === 'UNLINKED').length;
  const shortageLines = evaluations.filter(
    (e) => e.status === 'SHORTAGE' || e.status === 'PARTIAL' || e.status === 'UNLINKED'
  ).length;
  const satisfiedLines = evaluations.filter(
    (e) => e.status === 'ISSUED' || e.status === 'RESERVED' || e.status === 'READY'
  ).length;
  const issuedCount = evaluations.filter((e) => e.status === 'ISSUED').length;
  const reservedCount = evaluations.filter((e) => e.status === 'RESERVED').length;
  const totalEstimatedShortageCost = roundCurrency(
    evaluations.reduce((s, e) => s + e.estimatedShortageCost, 0)
  );

  let readiness: ProjectBomReadiness = 'Ready for Production';
  if (shortageLines > 0) {
    readiness = satisfiedLines > 0 || evaluations.some((e) => e.status === 'PARTIAL')
      ? 'Procurement Required'
      : 'Procurement Required';
  } else if (issuedCount === evaluations.length) {
    readiness = 'Issued / Fulfilled';
  } else if (reservedCount > 0 && satisfiedLines === evaluations.length) {
    readiness = 'Reserved & Ready';
  }

  return {
    readiness,
    totalLines: evaluations.length,
    woodLines,
    hardwareLines,
    satisfiedLines,
    shortageLines,
    unlinkedLines,
    totalEstimatedShortageCost,
    evaluations,
  };
}

export interface PurchaseRequisitionRow {
  bomLineId: string;
  masterId: string | null;
  materialCode?: string;
  name: string;
  type: 'wood' | 'hardware';
  requiredQty: number;
  alreadyIssuedQty: number;
  freeOrReservedAvailable: number;
  shortageQty: number;
  unit: string;
  unitCost: number | null;
  estimatedCost: number | null;
  supplierHint: string;
  isUnlinked: boolean;
}

export function buildCombinedPurchaseRequisition(
  summary: ProjectBomSummary,
  options?: { canSeeHardwareValuation?: boolean }
): PurchaseRequisitionRow[] {
  const showHwCost = options?.canSeeHardwareValuation !== false;
  return summary.evaluations
    .filter((ev) => ev.shortageQty > 0)
    .map((ev) => {
      const isHw = ev.bomItem.type === 'hardware';
      const hideCost = isHw && !showHwCost;
      const supplierHint = ev.matchedWood?.supplier || ev.matchedHardware?.supplier || '—';
      return {
        bomLineId: ev.bomItem.id,
        masterId: ev.masterId,
        materialCode: ev.masterCode,
        name: ev.bomItem.name,
        type: ev.bomItem.type,
        requiredQty: ev.bomItem.required_qty,
        alreadyIssuedQty: ev.projectNetIssuedQty,
        freeOrReservedAvailable: roundQty(ev.freeStock + ev.projectReservedQty),
        shortageQty: ev.shortageQty,
        unit: ev.bomItem.unit,
        unitCost: hideCost ? null : ev.unitCost,
        estimatedCost: hideCost ? null : ev.estimatedShortageCost,
        supplierHint,
        isUnlinked: ev.status === 'UNLINKED',
      };
    });
}

export function formatPurchaseRequisitionCsv(
  articleNo: string,
  rows: ReadonlyArray<PurchaseRequisitionRow>
): string {
  const header = [
    'Order Article No',
    'Category Type',
    'Material Code',
    'Material Name',
    'Required Qty',
    'Net Issued',
    'Available + Reserved',
    'Shortage Qty',
    'Unit',
    'Est. Unit Rate (Excl. GST)',
    'Est. Total Cost',
    'Preferred Supplier',
  ].join(',');

  const lines = rows.map((r) =>
    [
      `"${articleNo.replace(/"/g, '""')}"`,
      r.type === 'wood' ? 'Wood & Boards' : 'Hardware',
      `"${(r.materialCode || 'UNLINKED').replace(/"/g, '""')}"`,
      `"${r.name.replace(/"/g, '""')}"`,
      r.requiredQty,
      r.alreadyIssuedQty,
      r.freeOrReservedAvailable,
      r.shortageQty,
      `"${r.unit}"`,
      r.unitCost === null ? 'Restricted' : r.unitCost,
      r.estimatedCost === null ? 'Restricted' : r.estimatedCost,
      `"${(r.supplierHint || '').replace(/"/g, '""')}"`,
    ].join(',')
  );

  return [header, ...lines].join('\n');
}

// ============================================================================
// AUTOMATIC ORDERFLOW BOM GENERATION & UNIT SCALING
// ============================================================================

const CATEGORY_WOOD_DEFAULTS: ReadonlyArray<{
  match: RegExp;
  woodPerUnit: number;
  hwTemplates: ReadonlyArray<{ keywords: string[]; perUnitQty: number; label: string }>;
}> = [
  {
    match: /wardrobe|almirah|cupboard|cabinet|crockery|kitchen|tv\s*unit|vanity|storage/i,
    woodPerUnit: 4,
    hwTemplates: [
      { keywords: ['hinge', 'soft close', 'concealed'], perUnitQty: 6, label: 'Soft Close Hinges' },
      { keywords: ['channel', 'slider', 'telescopic', 'runner'], perUnitQty: 2, label: 'Drawer Channels' },
      { keywords: ['handle', 'knob', 'profile'], perUnitQty: 4, label: 'Handles / Knobs' },
      { keywords: ['screw', 'fastener', 'minifix'], perUnitQty: 24, label: 'Screws & Fasteners' },
    ],
  },
  {
    match: /\bbed\b|cot|diwan|headboard/i,
    woodPerUnit: 5,
    hwTemplates: [
      { keywords: ['hydraulic', 'bed fitting', 'lift'], perUnitQty: 1, label: 'Bed / Hydraulic Fitting' },
      { keywords: ['bracket', 'corner', 'cleat', 'angle'], perUnitQty: 4, label: 'Corner Brackets' },
      { keywords: ['screw', 'bolt', 'allen', 'fastener'], perUnitQty: 24, label: 'Bolts & Screws' },
    ],
  },
  {
    match: /dining|table|desk|console|study/i,
    woodPerUnit: 3,
    hwTemplates: [
      { keywords: ['bracket', 'plate', 'connector', 'dowels'], perUnitQty: 4, label: 'Joint Brackets' },
      { keywords: ['bush', 'glide', 'leveller', 'pad', 'leg'], perUnitQty: 4, label: 'Floor Levellers / Bushes' },
      { keywords: ['screw', 'bolt', 'adhesive', 'fevicol'], perUnitQty: 16, label: 'Fasteners / Screws' },
    ],
  },
  {
    match: /sofa|chair|bench|stool|seating|lounger/i,
    woodPerUnit: 2.5,
    hwTemplates: [
      { keywords: ['leg', 'bush', 'glide', 'leveller'], perUnitQty: 4, label: 'Legs / Bushes' },
      { keywords: ['screw', 'staple', 'pin', 'adhesive', 'bolt'], perUnitQty: 12, label: 'Fasteners / Adhesive' },
    ],
  },
  {
    match: /mandir|temple|pooja/i,
    woodPerUnit: 2,
    hwTemplates: [
      { keywords: ['hinge', 'brass', 'knob', 'handle'], perUnitQty: 2, label: 'Doors & Knobs Hardware' },
      { keywords: ['channel', 'slider'], perUnitQty: 1, label: 'Drawer Channel' },
    ],
  },
];

function tokenizeMaterialKeywords(input: string): string[] {
  return String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !['wood', 'and', 'with', 'solid', 'finish', 'custom'].includes(tok));
}

function pickBestActiveWoodMatch(
  materialText: string,
  activeWood: ReadonlyArray<WoodItem | WoodItemV2>
): (WoodItem | WoodItemV2) | null {
  const tokens = tokenizeMaterialKeywords(materialText);
  if (tokens.length === 0) return activeWood[0] || null;

  let best: (WoodItem | WoodItemV2) | null = null;
  let bestScore = 0;

  for (const w of activeWood) {
    if (w.is_archived) continue;
    const hay = `${w.name} ${w.category} ${w.thickness || ''} ${w.brand || ''}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) {
        score += tok.length >= 4 ? 3 : 1;
      }
    }
    if (hay.includes(materialText.trim().toLowerCase())) {
      score += 5;
    }
    if (score > bestScore) {
      bestScore = score;
      best = w;
    }
  }

  return bestScore > 0 ? best : null;
}

function pickBestActiveHardwareMatch(
  keywords: ReadonlyArray<string>,
  activeHardware: ReadonlyArray<HardwareItem | HardwareItemV2>,
  usedIds: Set<string>
): (HardwareItem | HardwareItemV2) | null {
  for (const h of activeHardware) {
    if (h.is_archived || usedIds.has(h.id)) continue;
    const hay = `${h.name} ${h.category} ${h.brand || ''}`.toLowerCase();
    if (keywords.some((kw) => hay.includes(kw))) {
      return h;
    }
  }
  return null;
}

function makeAutoBomSlug(input: string): string {
  return String(input || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

export function buildAutoGeneratedBomLinesForOrderLine(params: {
  orderLine: OrderFlowProductLine;
  woodInventory: ReadonlyArray<WoodItem | WoodItemV2>;
  hardwareInventory: ReadonlyArray<HardwareItem | HardwareItemV2>;
  nowIso?: string;
}): ProjectBOMLineItem[] {
  const { orderLine, woodInventory, hardwareInventory } = params;
  const nowIso = params.nowIso || new Date().toISOString();
  const units = Math.max(1, Number(orderLine.quantity_units) || 1);
  const activeWood = woodInventory.filter((w) => !w.is_archived);
  const activeHw = hardwareInventory.filter((h) => !h.is_archived);

  const productDescriptor = `${orderLine.category} ${orderLine.sub_category} ${orderLine.product_name}`;
  const template =
    CATEGORY_WOOD_DEFAULTS.find((t) => t.match.test(productDescriptor)) || {
      match: /.*/,
      woodPerUnit: 2,
      hwTemplates: [
        { keywords: ['hinge', 'channel', 'handle', 'screw', 'bracket', 'adhesive'], perUnitQty: 2, label: 'Standard Hardware Fitting' },
      ],
    };

  const lines: ProjectBOMLineItem[] = [];
  const usedWoodIds = new Set<string>();
  const usedHwIds = new Set<string>();

  const scheduleComponents = orderLine.order?.wood_schedule?.components || [];
  if (scheduleComponents.length > 0) {
    for (const comp of scheduleComponents) {
      const compName = (comp.material_name || orderLine.material || '').trim();
      const matchedWood = pickBestActiveWoodMatch(compName, activeWood);
      if (matchedWood && usedWoodIds.has(matchedWood.id)) {
        const existingIdx = lines.findIndex((l) => l.type === 'wood' && l.material_id === matchedWood.id);
        if (existingIdx >= 0) {
          const perUnitAdd = Math.max(0.25, roundQty(Number(comp.qty) || 1));
          const nextPerUnit = roundQty((lines[existingIdx].per_unit_qty || 0) + perUnitAdd);
          lines[existingIdx] = {
            ...lines[existingIdx],
            per_unit_qty: nextPerUnit,
            required_qty: roundQty(nextPerUnit * units),
          };
          continue;
        }
      }
      if (matchedWood) usedWoodIds.add(matchedWood.id);
      const perUnit = Math.max(0.25, roundQty(Number(comp.qty) || 1));
      const autoKey = matchedWood
        ? `wood:${matchedWood.id}`
        : `wood_custom:${makeAutoBomSlug(compName || comp.part_name)}`;
      lines.push({
        id: `auto_${makeAutoBomSlug(orderLine.order_line_id)}_${makeAutoBomSlug(autoKey)}`,
        ...(matchedWood ? { material_id: matchedWood.id } : {}),
        name: matchedWood ? matchedWood.name : compName || comp.part_name,
        type: 'wood',
        order_line_id: orderLine.order_line_id,
        required_qty: roundQty(perUnit * units),
        per_unit_qty: perUnit,
        scaled_from_units: units,
        reserved_qty: 0,
        issued_qty: 0,
        returned_qty: 0,
        unit: matchedWood ? matchedWood.unit : comp.unit || 'sheets',
        is_auto_generated: true,
        is_manually_edited: false,
        auto_key: autoKey,
        notes: `Auto BOM (${comp.part_name || orderLine.product_name}) · ${perUnit}/unit × ${units}`,
        updated_at: nowIso,
      });
    }
  } else {
    const matLabel = (orderLine.material || '').trim();
    const matchedWood = pickBestActiveWoodMatch(matLabel || productDescriptor, activeWood);
    if (matchedWood) {
      usedWoodIds.add(matchedWood.id);
      const perUnit = template.woodPerUnit;
      const autoKey = `wood:${matchedWood.id}`;
      lines.push({
        id: `auto_${makeAutoBomSlug(orderLine.order_line_id)}_${makeAutoBomSlug(autoKey)}`,
        material_id: matchedWood.id,
        name: matchedWood.name,
        type: 'wood',
        order_line_id: orderLine.order_line_id,
        required_qty: roundQty(perUnit * units),
        per_unit_qty: perUnit,
        scaled_from_units: units,
        reserved_qty: 0,
        issued_qty: 0,
        returned_qty: 0,
        unit: matchedWood.unit,
        is_auto_generated: true,
        is_manually_edited: false,
        auto_key: autoKey,
        notes: `Auto-matched from OrderFlow (${matLabel || orderLine.product_name}) · ${perUnit}/unit × ${units}`,
        updated_at: nowIso,
      });
    } else if (matLabel) {
      const perUnit = template.woodPerUnit;
      const autoKey = `wood_custom:${makeAutoBomSlug(matLabel)}`;
      lines.push({
        id: `auto_${makeAutoBomSlug(orderLine.order_line_id)}_${makeAutoBomSlug(autoKey)}`,
        name: matLabel,
        type: 'wood',
        order_line_id: orderLine.order_line_id,
        required_qty: roundQty(perUnit * units),
        per_unit_qty: perUnit,
        scaled_from_units: units,
        reserved_qty: 0,
        issued_qty: 0,
        returned_qty: 0,
        unit: /ply|mdf|hdhmr|board|veneer|sheet/i.test(matLabel) ? 'sheets' : 'cft',
        is_auto_generated: true,
        is_manually_edited: false,
        auto_key: autoKey,
        notes: `Auto-generated from OrderFlow material (${perUnit}/unit × ${units}) — link Wood SKU if needed`,
        updated_at: nowIso,
      });
    }
  }

  for (const hwTpl of template.hwTemplates) {
    const matchedHw = pickBestActiveHardwareMatch(hwTpl.keywords, activeHw, usedHwIds);
    if (!matchedHw) continue;
    usedHwIds.add(matchedHw.id);
    const perUnit = hwTpl.perUnitQty;
    const autoKey = `hw:${matchedHw.id}`;
    lines.push({
      id: `auto_${makeAutoBomSlug(orderLine.order_line_id)}_${makeAutoBomSlug(autoKey)}`,
      material_id: matchedHw.id,
      name: matchedHw.name,
      type: 'hardware',
      order_line_id: orderLine.order_line_id,
      required_qty: roundQty(perUnit * units),
      per_unit_qty: perUnit,
      scaled_from_units: units,
      reserved_qty: 0,
      issued_qty: 0,
      returned_qty: 0,
      unit: matchedHw.unit,
      is_auto_generated: true,
      is_manually_edited: false,
      auto_key: autoKey,
      notes: `Auto-matched ${hwTpl.label} · ${perUnit}/unit × ${units}`,
      updated_at: nowIso,
    });
  }

  return lines;
}

export function mergeOrScaleAutoBomItems(params: {
  existingItems: ReadonlyArray<ProjectBOMLineItem>;
  orderLine: OrderFlowProductLine;
  woodInventory: ReadonlyArray<WoodItem | WoodItemV2>;
  hardwareInventory: ReadonlyArray<HardwareItem | HardwareItemV2>;
  nowIso?: string;
  populateMissingWhenNonEmpty?: boolean;
}): {
  items: ProjectBOMLineItem[];
  changed: boolean;
  addedCount: number;
  rescaledCount: number;
} {
  const nowIso = params.nowIso || new Date().toISOString();
  const units = Math.max(1, Number(params.orderLine.quantity_units) || 1);
  const existing = [...params.existingItems];

  const generated = buildAutoGeneratedBomLinesForOrderLine({
    orderLine: params.orderLine,
    woodInventory: params.woodInventory,
    hardwareInventory: params.hardwareInventory,
    nowIso,
  });

  if (existing.length === 0) {
    return {
      items: generated,
      changed: generated.length > 0,
      addedCount: generated.length,
      rescaledCount: 0,
    };
  }

  let changed = false;
  let rescaledCount = 0;
  let addedCount = 0;

  const updatedExisting = existing.map((item) => {
    if (!item.is_auto_generated || item.is_manually_edited) {
      return item;
    }
    const prevUnits = Math.max(1, Number(item.scaled_from_units) || 1);
    const perUnit =
      typeof item.per_unit_qty === 'number' && item.per_unit_qty > 0
        ? item.per_unit_qty
        : roundQty(Math.max(0.0001, Number(item.required_qty) || 0) / prevUnits);
    const targetReq = roundQty(perUnit * units);
    const minCommitted = roundQty(
      Math.max(0, Number(item.reserved_qty) || 0) +
        Math.max(0, (Number(item.issued_qty) || 0) - (Number(item.returned_qty) || 0))
    );
    const nextReq = roundQty(Math.max(minCommitted, targetReq));

    if (
      Math.abs(nextReq - (Number(item.required_qty) || 0)) > 0.0001 ||
      prevUnits !== units
    ) {
      changed = true;
      rescaledCount += 1;
      return {
        ...item,
        per_unit_qty: perUnit,
        scaled_from_units: units,
        required_qty: nextReq,
        updated_at: nowIso,
      };
    }
    return item;
  });

  if (params.populateMissingWhenNonEmpty) {
    const existingKeys = new Set(
      updatedExisting.map((i) =>
        i.auto_key || `${i.type}:${i.material_id || i.name.trim().toLowerCase()}`
      )
    );
    for (const candidate of generated) {
      const altKey = `${candidate.type}:${candidate.material_id || candidate.name.trim().toLowerCase()}`;
      if (
        (candidate.auto_key && existingKeys.has(candidate.auto_key)) ||
        existingKeys.has(altKey)
      ) {
        continue;
      }
      updatedExisting.push(candidate);
      if (candidate.auto_key) existingKeys.add(candidate.auto_key);
      existingKeys.add(altKey);
      addedCount += 1;
      changed = true;
    }
  }

  return {
    items: updatedExisting,
    changed,
    addedCount,
    rescaledCount,
  };
}

// ============================================================================
// DETERMINISTIC CROSS-ORDER STOCK ALLOCATION & CONSOLIDATED DEMAND
// ============================================================================

export interface CrossOrderBomLineEvaluation extends BomLineEvaluation {
  crossOrderFreeAllocatedQty: number;
  crossOrderShortageQty: number;
  crossOrderShortageCost: number;
}

export interface CrossOrderProjectSummary {
  readiness: ProjectBomReadiness;
  totalLines: number;
  woodLines: number;
  hardwareLines: number;
  satisfiedLines: number;
  shortageLines: number;
  unlinkedLines: number;
  totalEstimatedShortageCost: number;
  evaluations: CrossOrderBomLineEvaluation[];
}

export interface ConsolidatedMaterialDemandRow {
  materialKey: string;
  type: 'wood' | 'hardware';
  masterId: string | null;
  materialCode?: string;
  name: string;
  unit: string;
  supplierHint: string;
  totalRequiredQty: number;
  totalNetIssuedQty: number;
  totalProjectReservedQty: number;
  totalRemainingNeedQty: number;
  physicalOnHandStock: number;
  freeUnreservedStock: number;
  netShortageQty: number;
  unitCost: number;
  estimatedShortageCost: number;
  isUnlinked: boolean;
  impactedOrders: Array<{
    order_id: string;
    article_no: string;
    customer_name: string;
    quotation_ref?: string;
    shortage_qty: number;
  }>;
}

export interface ConsolidatedMrpDemandResult {
  orderedLineIds: string[];
  orderSummariesByOrderId: Map<string, CrossOrderProjectSummary>;
  consolidatedMaterials: ConsolidatedMaterialDemandRow[];
  totalConsolidatedShortageCost: number;
  shortageOrderCount: number;
}

export function evaluateConsolidatedMrpDemand(params: {
  orderLines: ReadonlyArray<OrderFlowProductLine>;
  bomByProjectId: ReadonlyMap<string, ProjectBOMRecord>;
  woodInventory: ReadonlyArray<WoodItem | WoodItemV2>;
  hardwareInventory: ReadonlyArray<HardwareItem | HardwareItemV2>;
  woodAllocations?: ReadonlyArray<WoodAllocation>;
  hardwareAllocations?: ReadonlyArray<HardwareIssueAllocation>;
  hardwareJobs?: ReadonlyArray<HardwareJob>;
}): ConsolidatedMrpDemandResult {
  const {
    orderLines,
    bomByProjectId,
    woodInventory,
    hardwareInventory,
    woodAllocations = [],
    hardwareAllocations = [],
    hardwareJobs = [],
  } = params;

  // Deterministic scheduling order: earliest delivery date, then order date/created_at, then order_id
  const sortedLines = [...orderLines].sort((a, b) => {
    const da = a.delivery_date || '9999-12-31';
    const dbDate = b.delivery_date || '9999-12-31';
    if (da !== dbDate) return da.localeCompare(dbDate);
    const oa = a.order?.order_date || a.order?.created_at || '9999-12-31';
    const ob = b.order?.order_date || b.order?.created_at || '9999-12-31';
    if (oa !== ob) return oa.localeCompare(ob);
    return a.order_id.localeCompare(b.order_id);
  });

  // Remaining shared unreserved physical stock pool (never double-counted across orders)
  const remainingFreePool = new Map<string, number>();
  for (const w of woodInventory) {
    remainingFreePool.set(`wood:${w.id}`, computeWoodFreeStock(w));
  }
  for (const h of hardwareInventory) {
    remainingFreePool.set(`hardware:${h.id}`, roundQty(Math.max(0, Number(h.available_stock) || 0)));
  }

  const orderSummariesByOrderId = new Map<string, CrossOrderProjectSummary>();
  const matAgg = new Map<string, ConsolidatedMaterialDemandRow>();

  for (const line of sortedLines) {
    const bomRec = bomByProjectId.get(line.order_id);
    const bomItems = bomRec?.items || [];
    const linkedJob = findLinkedHardwareJobForLine(line, hardwareJobs);

    const baseSummary = evaluateProjectBomSummary({
      bomItems,
      orderId: line.order_id,
      orderLineId: line.order_line_id,
      woodInventory,
      hardwareInventory,
      woodAllocations,
      hardwareAllocations,
      linkedHardwareJob: linkedJob,
    });

    const crossEvaluations: CrossOrderBomLineEvaluation[] = baseSummary.evaluations.map((ev) => {
      if (!ev.masterId) {
        const unlinkedShort = roundQty(ev.remainingRequiredQty);
        const key = `unlinked:${ev.bomItem.type}:${ev.bomItem.name.trim().toLowerCase()}`;
        if (unlinkedShort > 0) {
          const prev = matAgg.get(key) || {
            materialKey: key,
            type: ev.bomItem.type,
            masterId: null,
            name: ev.bomItem.name,
            unit: ev.bomItem.unit,
            supplierHint: '—',
            totalRequiredQty: 0,
            totalNetIssuedQty: 0,
            totalProjectReservedQty: 0,
            totalRemainingNeedQty: 0,
            physicalOnHandStock: 0,
            freeUnreservedStock: 0,
            netShortageQty: 0,
            unitCost: 0,
            estimatedShortageCost: 0,
            isUnlinked: true,
            impactedOrders: [],
          };
          prev.totalRequiredQty = roundQty(prev.totalRequiredQty + (Number(ev.bomItem.required_qty) || 0));
          prev.totalNetIssuedQty = roundQty(prev.totalNetIssuedQty + ev.projectNetIssuedQty);
          prev.totalProjectReservedQty = roundQty(prev.totalProjectReservedQty + ev.projectReservedQty);
          prev.totalRemainingNeedQty = roundQty(prev.totalRemainingNeedQty + ev.remainingRequiredQty);
          prev.netShortageQty = roundQty(prev.netShortageQty + unlinkedShort);
          prev.impactedOrders.push({
            order_id: line.order_id,
            article_no: line.article_no,
            customer_name: line.customer_name,
            ...(line.quotation_ref ? { quotation_ref: line.quotation_ref } : {}),
            shortage_qty: unlinkedShort,
          });
          matAgg.set(key, prev);
        }
        return {
          ...ev,
          crossOrderFreeAllocatedQty: 0,
          crossOrderShortageQty: unlinkedShort,
          crossOrderShortageCost: 0,
        };
      }

      const key = `${ev.bomItem.type}:${ev.masterId}`;
      const unreservedNeed =
        ev.bomItem.type === 'wood'
          ? roundQty(Math.max(0, ev.remainingRequiredQty - ev.projectReservedQty))
          : roundQty(Math.max(0, ev.remainingRequiredQty));

      const availablePool = remainingFreePool.get(key) ?? 0;
      const freeAllocated = roundQty(Math.min(unreservedNeed, availablePool));
      remainingFreePool.set(key, roundQty(Math.max(0, availablePool - freeAllocated)));

      const crossShortage = roundQty(Math.max(0, unreservedNeed - freeAllocated));
      const crossShortageCost = roundCurrency(crossShortage * ev.unitCost);

      const supplierHint =
        ev.matchedWood?.supplier || ev.matchedHardware?.supplier || '—';
      const prev = matAgg.get(key) || {
        materialKey: key,
        type: ev.bomItem.type,
        masterId: ev.masterId,
        materialCode: ev.masterCode,
        name: ev.bomItem.name,
        unit: ev.bomItem.unit,
        supplierHint,
        totalRequiredQty: 0,
        totalNetIssuedQty: 0,
        totalProjectReservedQty: 0,
        totalRemainingNeedQty: 0,
        physicalOnHandStock: ev.onHandStock,
        freeUnreservedStock: ev.freeStock,
        netShortageQty: 0,
        unitCost: ev.unitCost,
        estimatedShortageCost: 0,
        isUnlinked: false,
        impactedOrders: [],
      };
      prev.totalRequiredQty = roundQty(prev.totalRequiredQty + (Number(ev.bomItem.required_qty) || 0));
      prev.totalNetIssuedQty = roundQty(prev.totalNetIssuedQty + ev.projectNetIssuedQty);
      prev.totalProjectReservedQty = roundQty(prev.totalProjectReservedQty + ev.projectReservedQty);
      prev.totalRemainingNeedQty = roundQty(prev.totalRemainingNeedQty + ev.remainingRequiredQty);
      prev.netShortageQty = roundQty(prev.netShortageQty + crossShortage);
      prev.estimatedShortageCost = roundCurrency(prev.netShortageQty * prev.unitCost);
      if (crossShortage > 0) {
        prev.impactedOrders.push({
          order_id: line.order_id,
          article_no: line.article_no,
          customer_name: line.customer_name,
          ...(line.quotation_ref ? { quotation_ref: line.quotation_ref } : {}),
          shortage_qty: crossShortage,
        });
      }
      matAgg.set(key, prev);

      let nextStatus = ev.status;
      if (ev.remainingRequiredQty <= 0) {
        nextStatus = 'ISSUED';
      } else if (crossShortage > 0) {
        nextStatus = freeAllocated > 0 || ev.projectReservedQty > 0 ? 'PARTIAL' : 'SHORTAGE';
      } else if (ev.bomItem.type === 'wood' && ev.projectReservedQty >= ev.remainingRequiredQty) {
        nextStatus = 'RESERVED';
      } else {
        nextStatus = 'READY';
      }

      return {
        ...ev,
        status: nextStatus,
        crossOrderFreeAllocatedQty: freeAllocated,
        crossOrderShortageQty: crossShortage,
        crossOrderShortageCost: crossShortageCost,
      };
    });

    if (crossEvaluations.length === 0) {
      orderSummariesByOrderId.set(line.order_id, {
        readiness: 'No Requirements',
        totalLines: 0,
        woodLines: 0,
        hardwareLines: 0,
        satisfiedLines: 0,
        shortageLines: 0,
        unlinkedLines: 0,
        totalEstimatedShortageCost: 0,
        evaluations: [],
      });
      continue;
    }

    const woodLines = crossEvaluations.filter((e) => e.bomItem.type === 'wood').length;
    const hardwareLines = crossEvaluations.filter((e) => e.bomItem.type === 'hardware').length;
    const unlinkedLines = crossEvaluations.filter((e) => e.status === 'UNLINKED').length;
    const shortageLines = crossEvaluations.filter(
      (e) => e.crossOrderShortageQty > 0 || e.status === 'UNLINKED'
    ).length;
    const satisfiedLines = crossEvaluations.filter((e) => e.crossOrderShortageQty <= 0 && e.status !== 'UNLINKED').length;
    const issuedCount = crossEvaluations.filter((e) => e.status === 'ISSUED').length;
    const reservedCount = crossEvaluations.filter((e) => e.status === 'RESERVED').length;
    const totalEstimatedShortageCost = roundCurrency(
      crossEvaluations.reduce((s, e) => s + e.crossOrderShortageCost, 0)
    );

    let readiness: ProjectBomReadiness = 'Ready for Production';
    if (shortageLines > 0) {
      readiness = 'Procurement Required';
    } else if (issuedCount === crossEvaluations.length) {
      readiness = 'Issued / Fulfilled';
    } else if (reservedCount > 0 && satisfiedLines === crossEvaluations.length) {
      readiness = 'Reserved & Ready';
    }

    orderSummariesByOrderId.set(line.order_id, {
      readiness,
      totalLines: crossEvaluations.length,
      woodLines,
      hardwareLines,
      satisfiedLines,
      shortageLines,
      unlinkedLines,
      totalEstimatedShortageCost,
      evaluations: crossEvaluations,
    });
  }

  const consolidatedMaterials = Array.from(matAgg.values())
    .filter((m) => m.netShortageQty > 0)
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'wood' ? -1 : 1;
      return b.netShortageQty - a.netShortageQty;
    });

  const totalConsolidatedShortageCost = roundCurrency(
    consolidatedMaterials.reduce((s, m) => s + m.estimatedShortageCost, 0)
  );
  const shortageOrderCount = Array.from(orderSummariesByOrderId.values()).filter(
    (s) => s.shortageLines > 0
  ).length;

  return {
    orderedLineIds: sortedLines.map((l) => l.order_id),
    orderSummariesByOrderId,
    consolidatedMaterials,
    totalConsolidatedShortageCost,
    shortageOrderCount,
  };
}

// ============================================================================
// PERSISTENT COMBINED PURCHASE REQUISITION BUILDER
// ============================================================================

export function computeRequisitionDemandSignature(params: {
  scope: PurchaseRequisitionScope;
  orderIds: ReadonlyArray<string>;
  items: ReadonlyArray<Pick<PurchaseRequisitionLine, 'type' | 'material_id' | 'material_name' | 'shortage_qty' | 'unit'>>;
}): string {
  const normOrders = [...params.orderIds].map((id) => id.trim()).filter(Boolean).sort().join(',');
  const normItems = [...params.items]
    .map(
      (i) =>
        `${i.type}:${(i.material_id || i.material_name).trim().toLowerCase()}:${roundQty(i.shortage_qty)}:${i.unit.trim().toLowerCase()}`
    )
    .sort()
    .join('|');
  const raw = `${params.scope}::${normOrders}::${normItems}`;
  // Deterministic compact FNV-1a 32-bit hex digest + count suffix so it stays safe as a Firestore string
  let h1 = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h1 ^= raw.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return `reqsig_${params.scope}_${params.orderIds.length}_${params.items.length}_${h1.toString(16)}`;
}

function resolveSupplierDetails(params: {
  type: 'wood' | 'hardware';
  masterWood?: (WoodItem | WoodItemV2) | null;
  masterHardware?: (HardwareItem | HardwareItemV2) | null;
  woodSuppliers?: ReadonlyArray<WoodSupplier>;
  hardwareSuppliers?: ReadonlyArray<HardwareSupplier>;
}): {
  supplier_id?: string;
  supplier_name: string;
  supplier_phone?: string;
  supplier_gst?: string;
} {
  const { type, masterWood, masterHardware, woodSuppliers = [], hardwareSuppliers = [] } = params;
  if (type === 'wood' && masterWood) {
    const defId = (masterWood as WoodItemV2).default_supplier_id;
    const supNameNeedle = (masterWood.supplier || '').trim().toLowerCase();
    const matched =
      (defId ? woodSuppliers.find((s) => s.id === defId) : undefined) ||
      (supNameNeedle
        ? woodSuppliers.find((s) => s.name.trim().toLowerCase() === supNameNeedle)
        : undefined);
    return {
      ...(matched?.id ? { supplier_id: matched.id } : {}),
      supplier_name: matched?.name || masterWood.supplier || '—',
      ...(matched?.phone ? { supplier_phone: matched.phone } : {}),
      ...(matched?.gst_number ? { supplier_gst: matched.gst_number } : {}),
    };
  }
  if (type === 'hardware' && masterHardware) {
    const defId = (masterHardware as HardwareItemV2).default_supplier_id;
    const supNameNeedle = (masterHardware.supplier || '').trim().toLowerCase();
    const matched =
      (defId ? hardwareSuppliers.find((s) => s.id === defId) : undefined) ||
      (supNameNeedle
        ? hardwareSuppliers.find((s) => s.name.trim().toLowerCase() === supNameNeedle)
        : undefined);
    return {
      ...(matched?.id ? { supplier_id: matched.id } : {}),
      supplier_name: matched?.name || masterHardware.supplier || '—',
      ...(matched?.phone ? { supplier_phone: matched.phone } : {}),
      ...(matched?.gst_number ? { supplier_gst: matched.gst_number } : {}),
    };
  }
  return { supplier_name: '—' };
}

export interface ConsolidatedRequisitionDraft {
  scope: PurchaseRequisitionScope;
  order_ids: string[];
  article_numbers: string[];
  quotation_ref?: string;
  items: PurchaseRequisitionLine[];
  wood_shortage_lines: number;
  hardware_shortage_lines: number;
  estimated_total_cost: number;
  has_restricted_hardware_costs: boolean;
  demand_signature: string;
}

export function buildConsolidatedPurchaseRequisitionDraft(params: {
  scope: PurchaseRequisitionScope;
  targetOrderId?: string;
  quotationRef?: string;
  allOrderLines: ReadonlyArray<OrderFlowProductLine>;
  bomByProjectId: ReadonlyMap<string, ProjectBOMRecord>;
  woodInventory: ReadonlyArray<WoodItem | WoodItemV2>;
  hardwareInventory: ReadonlyArray<HardwareItem | HardwareItemV2>;
  woodAllocations?: ReadonlyArray<WoodAllocation>;
  hardwareAllocations?: ReadonlyArray<HardwareIssueAllocation>;
  hardwareJobs?: ReadonlyArray<HardwareJob>;
  woodSuppliers?: ReadonlyArray<WoodSupplier>;
  hardwareSuppliers?: ReadonlyArray<HardwareSupplier>;
  canSeeHardwareValuation?: boolean;
}): ConsolidatedRequisitionDraft {
  const showHwCost = params.canSeeHardwareValuation !== false;

  // Evaluate across ALL open lines first so shared free stock cannot satisfy multiple orders
  const globalEval = evaluateConsolidatedMrpDemand({
    orderLines: params.allOrderLines,
    bomByProjectId: params.bomByProjectId,
    woodInventory: params.woodInventory,
    hardwareInventory: params.hardwareInventory,
    woodAllocations: params.woodAllocations,
    hardwareAllocations: params.hardwareAllocations,
    hardwareJobs: params.hardwareJobs,
  });

  const scopedLines = params.allOrderLines.filter((l) => {
    if (params.scope === 'single_order') return l.order_id === params.targetOrderId;
    if (params.scope === 'quotation_group') {
      return Boolean(params.quotationRef) && (l.parent_group_id === params.quotationRef || l.quotation_ref === params.quotationRef);
    }
    return true;
  });

  const matAgg = new Map<
    string,
    {
      line: PurchaseRequisitionLine;
      masterWood: (WoodItem | WoodItemV2) | null;
      masterHardware: (HardwareItem | HardwareItemV2) | null;
    }
  >();

  for (const orderLine of scopedLines) {
    const summary = globalEval.orderSummariesByOrderId.get(orderLine.order_id);
    if (!summary) continue;

    for (const ev of summary.evaluations) {
      if (ev.crossOrderShortageQty <= 0 && ev.status !== 'UNLINKED') continue;
      const shortQty = ev.status === 'UNLINKED' ? ev.remainingRequiredQty : ev.crossOrderShortageQty;
      if (shortQty <= 0) continue;

      const key = ev.masterId
        ? `${ev.bomItem.type}:${ev.masterId}`
        : `unlinked:${ev.bomItem.type}:${ev.bomItem.name.trim().toLowerCase()}`;

      const isHw = ev.bomItem.type === 'hardware';
      const hideCost = isHw && !showHwCost;

      const existing = matAgg.get(key);
      if (existing) {
        existing.line.required_qty = roundQty(
          existing.line.required_qty + (Number(ev.bomItem.required_qty) || 0)
        );
        existing.line.issued_qty = roundQty(existing.line.issued_qty + ev.projectNetIssuedQty);
        existing.line.reserved_qty = roundQty(existing.line.reserved_qty + ev.projectReservedQty);
        existing.line.shortage_qty = roundQty(existing.line.shortage_qty + shortQty);
        if (!existing.line.order_ids.includes(orderLine.order_id)) {
          existing.line.order_ids.push(orderLine.order_id);
        }
        if (!existing.line.article_numbers.includes(orderLine.article_no)) {
          existing.line.article_numbers.push(orderLine.article_no);
        }
        if (existing.line.est_unit_cost !== null) {
          existing.line.est_total_cost = roundCurrency(
            existing.line.shortage_qty * existing.line.est_unit_cost
          );
        }
      } else {
        const sup = resolveSupplierDetails({
          type: ev.bomItem.type,
          masterWood: ev.matchedWood,
          masterHardware: ev.matchedHardware,
          woodSuppliers: params.woodSuppliers,
          hardwareSuppliers: params.hardwareSuppliers,
        });
        const unitCost = hideCost ? null : ev.unitCost;
        matAgg.set(key, {
          masterWood: ev.matchedWood,
          masterHardware: ev.matchedHardware,
          line: {
            line_id: makeAutoBomSlug(key),
            type: ev.bomItem.type,
            ...(ev.masterId ? { material_id: ev.masterId } : {}),
            ...(ev.masterCode ? { material_code: ev.masterCode } : {}),
            material_name: ev.bomItem.name,
            unit: ev.bomItem.unit,
            required_qty: roundQty(Number(ev.bomItem.required_qty) || 0),
            issued_qty: ev.projectNetIssuedQty,
            reserved_qty: ev.projectReservedQty,
            free_stock_available: ev.crossOrderFreeAllocatedQty,
            shortage_qty: shortQty,
            est_unit_cost: unitCost,
            est_total_cost: unitCost === null ? null : roundCurrency(shortQty * unitCost),
            ...(sup.supplier_id ? { supplier_id: sup.supplier_id } : {}),
            supplier_name: sup.supplier_name,
            ...(sup.supplier_phone ? { supplier_phone: sup.supplier_phone } : {}),
            ...(sup.supplier_gst ? { supplier_gst: sup.supplier_gst } : {}),
            is_unlinked: ev.status === 'UNLINKED',
            order_ids: [orderLine.order_id],
            article_numbers: [orderLine.article_no],
          },
        });
      }
    }
  }

  const items = Array.from(matAgg.values())
    .map((entry) => entry.line)
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'wood' ? -1 : 1;
      return b.shortage_qty - a.shortage_qty;
    });

  const orderIds = Array.from(new Set(items.flatMap((i) => i.order_ids)));
  const articleNumbers = Array.from(new Set(items.flatMap((i) => i.article_numbers)));
  const woodShortageLines = items.filter((i) => i.type === 'wood').length;
  const hwShortageLines = items.filter((i) => i.type === 'hardware').length;
  const hasRestrictedHw = !showHwCost && hwShortageLines > 0;
  const estimatedTotalCost = roundCurrency(
    items.reduce((s, i) => s + (typeof i.est_total_cost === 'number' ? i.est_total_cost : 0), 0)
  );

  return {
    scope: params.scope,
    order_ids: orderIds,
    article_numbers: articleNumbers,
    ...(params.quotationRef ? { quotation_ref: params.quotationRef } : {}),
    items,
    wood_shortage_lines: woodShortageLines,
    hardware_shortage_lines: hwShortageLines,
    estimated_total_cost: estimatedTotalCost,
    has_restricted_hardware_costs: hasRestrictedHw,
    demand_signature: computeRequisitionDemandSignature({
      scope: params.scope,
      orderIds,
      items,
    }),
  };
}

export function formatConsolidatedPurchaseRequisitionCsv(
  label: string,
  items: ReadonlyArray<PurchaseRequisitionLine>
): string {
  const header = [
    'Requisition Scope',
    'Category Type',
    'Material Code',
    'Material Name',
    'Impacted Articles',
    'Required Qty',
    'Net Issued',
    'Project Reserved',
    'Allocated Free Stock',
    'Shortage Qty',
    'Unit',
    'Est. Unit Rate (Excl. GST)',
    'Est. Total Cost',
    'Preferred Supplier',
    'Supplier Phone',
    'Supplier GSTIN',
  ].join(',');

  const lines = items.map((r) =>
    [
      `"${label.replace(/"/g, '""')}"`,
      r.type === 'wood' ? 'Wood & Boards' : 'Hardware',
      `"${(r.material_code || 'UNLINKED').replace(/"/g, '""')}"`,
      `"${r.material_name.replace(/"/g, '""')}"`,
      `"${r.article_numbers.join(' | ').replace(/"/g, '""')}"`,
      r.required_qty,
      r.issued_qty,
      r.reserved_qty,
      r.free_stock_available,
      r.shortage_qty,
      `"${r.unit}"`,
      r.est_unit_cost === null ? 'Restricted' : r.est_unit_cost,
      r.est_total_cost === null ? 'Restricted' : r.est_total_cost,
      `"${(r.supplier_name || '').replace(/"/g, '""')}"`,
      `"${(r.supplier_phone || '').replace(/"/g, '""')}"`,
      `"${(r.supplier_gst || '').replace(/"/g, '""')}"`,
    ].join(',')
  );

  return [header, ...lines].join('\n');
}
