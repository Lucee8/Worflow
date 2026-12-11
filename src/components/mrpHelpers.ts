/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface HardwareItem {
  id: string;
  name: string;
  category:
    | 'Hinges'
    | 'Handles'
    | 'Drawer Channels'
    | 'Screws'
    | 'Locks'
    | 'Brackets'
    | 'Fasteners'
    | 'Glass Fittings'
    | 'Other Accessories';
  available_stock: number;
  reserved_stock: number;
  unit: string;
  low_threshold: number;
  unit_cost: number;
  supplier: string;
  // Additive Stage 2 Hardware V2 optional compatibility fields
  item_code?: string;
  item_code_normalized?: string;
  brand?: string;
  avg_unit_cost?: number;
  stock_value?: number;
  latest_unit_cost?: number;
  previous_purchase_rate?: number | null;
  first_purchase_rate?: number | null;
  purchase_count?: number;
  opening_qty?: number;
  purchased_qty?: number;
  issued_qty?: number;
  returned_qty?: number;
  adjusted_qty?: number;
  ledger_sequence?: number;
  last_ledger_tx_id?: string;
  ledger_migrated?: boolean;
  is_archived?: boolean;
}

export interface WoodItem {
  id: string;
  name: string;
  category:
    | 'Plywood'
    | 'MDF'
    | 'HDF'
    | 'Particle Board'
    | 'Teak Wood'
    | 'Oak Wood'
    | 'Laminate Sheets'
    | 'Veneers'
    | 'Solid Wood'
    | 'Other Custom Materials';
  thickness: string;
  grade: string;
  available_stock: number;
  reserved_stock: number;
  unit: string;
  low_threshold: number;
  unit_cost: number;
  supplier: string;
}

export interface ConsumptionLog {
  id: string;
  itemName: string;
  quantityConsumed: number;
  unit: string;
  orderArticleNo: string;
  timestamp: string;
}

const SEEDED_DEMO_HARDWARE_BY_ID: Readonly<Record<string, string>> = {
  hw_1: 'Concealed Soft-Close Hinges 3D (Clip-on)',
  hw_2: 'Premium Solid Brass Pull Handles 8"',
  hw_3: 'Classic Telescopic Soft-Close Drawer Rails 18"',
  hw_4: 'Twin-Thread Self-Drilling Wood Screws 1.5"',
  hw_5: 'Heavy Duty 3-Bolt Wardrobe Sliding Lock set',
  hw_6: 'Sofa Cone Profile Leg Studs (Electroplated Diamond)',
  hw_7: 'Reinforced Steel Structural Corner Brackets',
};

const SEEDED_DEMO_WOOD_BY_ID: Readonly<Record<string, string>> = {
  wd_1: 'Century Premium Waterproof Marine Plywood',
  wd_2: 'Action TESA High-Density HDHMR Board',
  wd_3: 'Nagpur Teak Wood Square Rough Logs',
  wd_4: 'American White Hardwood Oak Beams',
  wd_5: 'Gold Gloss Acrylic Finish Laminate Leaf',
};

const SEEDED_DEMO_LOGS_BY_ID: Readonly<
  Record<string, { itemName: string; orderArticleNo: string }>
> = {
  c_1: {
    itemName: 'Century Premium Waterproof Marine Plywood',
    orderArticleNo: 'ORD-5412',
  },
  c_2: {
    itemName: 'Concealed Soft-Close Hinges 3D (Clip-on)',
    orderArticleNo: 'ORD-5412',
  },
  c_3: {
    itemName: 'Nagpur Teak Wood Square Rough Logs',
    orderArticleNo: 'ORD-9021',
  },
};

/**
 * Identifies strictly confirmed legacy pre-seeded sample hardware docs so genuine
 * user-created hardware inventory records are never removed.
 */
export function isConfirmedSeededHardwareDoc(
  docId: string,
  data: Partial<HardwareItem> | undefined
): boolean {
  if (!docId || !data) return false;
  const expectedName = SEEDED_DEMO_HARDWARE_BY_ID[docId];
  return Boolean(expectedName && data.name === expectedName);
}

/**
 * Identifies strictly confirmed legacy pre-seeded sample wood/board docs so genuine
 * user-created wood inventory records are never removed.
 */
export function isConfirmedSeededWoodDoc(
  docId: string,
  data: Partial<WoodItem> | undefined
): boolean {
  if (!docId || !data) return false;
  const expectedName = SEEDED_DEMO_WOOD_BY_ID[docId];
  return Boolean(expectedName && data.name === expectedName);
}

/**
 * Identifies strictly confirmed legacy pre-seeded sample consumption logs so genuine
 * consumption records are never removed.
 */
export function isConfirmedSeededConsumptionLogDoc(
  docId: string,
  data: Partial<ConsumptionLog> | undefined
): boolean {
  if (!docId || !data) return false;
  const expected = SEEDED_DEMO_LOGS_BY_ID[docId];
  return Boolean(
    expected &&
      data.itemName === expected.itemName &&
      data.orderArticleNo === expected.orderArticleNo
  );
}

export interface MRPOverviewStats {
  totalHwStockCount: number;
  totalWoodStockCount: number;
  hwInventoryValue: number;
  woodInventoryValue: number;
  totalValue: number;
  hwLowItems: HardwareItem[];
  woodLowItems: WoodItem[];
  hwLowCount: number;
  woodLowCount: number;
  totalAlertCount: number;
}

export function computeMRPOverviewStats(
  hardwareInventory: ReadonlyArray<HardwareItem>,
  woodInventory: ReadonlyArray<WoodItem>
): MRPOverviewStats {
  const totalHwStockCount = hardwareInventory.reduce(
    (acc, h) => acc + (Number(h.available_stock) || 0),
    0
  );
  const totalWoodStockCount = woodInventory.reduce(
    (acc, w) => acc + (Number(w.available_stock) || 0),
    0
  );

  const hwInventoryValue = hardwareInventory.reduce(
    (acc, h) => acc + (Number(h.available_stock) || 0) * (Number(h.unit_cost) || 0),
    0
  );
  const woodInventoryValue = woodInventory.reduce(
    (acc, w) => acc + (Number(w.available_stock) || 0) * (Number(w.unit_cost) || 0),
    0
  );
  const totalValue = hwInventoryValue + woodInventoryValue;

  const hwLowItems = hardwareInventory.filter(
    (h) => (Number(h.available_stock) || 0) <= (Number(h.low_threshold) || 0)
  );
  const woodLowItems = woodInventory.filter(
    (w) => (Number(w.available_stock) || 0) <= (Number(w.low_threshold) || 0)
  );

  const hwLowCount = hwLowItems.length;
  const woodLowCount = woodLowItems.length;

  return {
    totalHwStockCount,
    totalWoodStockCount,
    hwInventoryValue,
    woodInventoryValue,
    totalValue,
    hwLowItems,
    woodLowItems,
    hwLowCount,
    woodLowCount,
    totalAlertCount: hwLowCount + woodLowCount,
  };
}
