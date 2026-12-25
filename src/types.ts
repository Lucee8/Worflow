/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type UserRole =
  | 'super_admin'
  | 'admin'
  | 'manager'
  | 'staff'
  | 'wood_tab_manager'
  | 'cnc_workshop'
  | 'cnc_operator'
  | 'carpenter'
  | 'polish_person'
  | 'qc_staff'
  | 'cnc_manager'
  | (string & {});

export type UserStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'LOCKED';

export type AuditEventType =
  | 'LOGIN_SUCCESS'
  | 'LOGIN_DENIED'
  | 'ACCESS_DENIED'
  | 'USER_CREATED'
  | 'USER_UPDATED'
  | 'USER_MODIFIED'
  | 'USER_DELETED'
  | 'ROLE_CHANGED'
  | 'PERMISSION_CHANGED'
  | 'STATUS_CHANGED'
  | 'SENSITIVE_ACTION'
  | 'ORDER_DELETED'
  | 'PASSWORD_RESET_REQUESTED'
  | 'PASSWORD_CHANGED'
  | 'PASSWORD_RESET'
  | 'ACCOUNT_DEACTIVATED'
  | 'ACCOUNT_ACTIVATED';

export interface AuditLog {
  id: string;
  event_type: AuditEventType;
  user_id?: string;
  user_email?: string;
  user_role?: string;
  target_resource?: string;
  details: string;
  timestamp: string;
  ip_metadata?: string;
}

export interface QCFailureInfo {
  stage: string;
  failed_by: string;
  failed_at: string;
  notes?: string;
  acknowledged?: boolean;
  resolved?: boolean;
}

export interface User {
  id: string; // Firebase Auth UID equivalent
  name: string;
  email: string;
  role: UserRole;
  initials: string; // 2 Chars uppercase, e.g. "SG"
  status: UserStatus;
  is_active: boolean;
  permissions?: string[];
  last_seen?: string;
  created_at: string;
  created_by?: string;
  phone?: string;
  login_id?: string; // Unique assigned User ID for login
  login_id_normalized?: string; // Lowercase normalized User ID for uniqueness & lookup
  google_linked?: boolean; // Legacy field preserved for backward compatibility
  auth_uid?: string; // Linked Firebase Auth UID
  password_configured?: boolean; // True once operator/staff completes password setup
  must_change_password?: boolean; // True when temporary password must be replaced on first login
  password_updated_at?: string;
  activation_status?: 'ACTIVE' | 'PENDING_ACTIVATION';
  custom_role_id?: string;
  custom_role_name?: string;
  department?: string;
  hourly_rate?: number;
  notes?: string;
  role_updated_at?: string;
  role_updated_by?: string;
}

export interface Customer {
  id: string; // UUID
  name: string;
  phone: string;
  address?: string;
  notes?: string;
  whatsapp_opt_in: boolean;
  created_at: string;
  created_by: string;
}

export type OrderStage =
  | 'Pending'
  | 'Designing'
  | 'Wood Procurement'
  | 'Making Started'
  | 'CNC Wood Carving'
  | 'Assembly'
  | 'QC 1'
  | 'Making Completed'
  | 'Polish'
  | 'QC 2'
  | 'Delivery'
  | 'Ready to Dispatch'
  | 'Ready To Dispatch'
  | 'Dispatched'
  // Legacy aliases
  | 'Design'
  | 'Carpentry'
  | 'QC Check 1'
  | 'QC Check 2';

export function normalizeStage(stage: string | null | undefined): OrderStage {
  if (!stage) return 'Pending';
  const s = String(stage).trim();
  const lower = s.toLowerCase();
  
  if (
    s === '1. Pending' ||
    s === '1. pending' ||
    s === 'Pending' ||
    s === 'PENDING' ||
    s === '1' ||
    lower === 'pending' ||
    lower === 'pending orders' ||
    lower === 'new'
  ) {
    return 'Pending';
  }
  if (
    s === '2. Designing' ||
    s === '2. designing' ||
    s === 'Design' ||
    s === 'Designing' ||
    s === '2' ||
    lower === 'design' ||
    lower === 'designing'
  ) {
    return 'Designing';
  }
  if (
    s === '3. Wood Procurement' ||
    s === '3. wood procurement' ||
    s === 'Wood Procurement' ||
    s === 'wood_procurement' ||
    s === '3' ||
    lower === 'wood procurement' ||
    lower === 'wood procure'
  ) {
    return 'Wood Procurement';
  }
  if (
    s === '4. Making Started' ||
    s === '4. making started' ||
    s === 'Making Started' ||
    s === 'Carpentry' ||
    s === 'under_carpentry' ||
    s === 'making_started' ||
    s === '4' ||
    lower === 'making started' ||
    lower === 'carpentry' ||
    lower === 'under carpentry'
  ) {
    return 'Making Started';
  }
  if (
    s === '5. CNC Wood Carving' ||
    s === '5. cnc wood carving' ||
    s === 'CNC Wood Carving' ||
    s === 'cnc_wood_carving' ||
    s === 'CNC' ||
    s === 'cnc' ||
    lower === 'cnc wood carving' ||
    lower === 'cnc carving' ||
    lower === 'cnc'
  ) {
    return 'CNC Wood Carving';
  }
  if (
    s === '6. Assembly' ||
    s === '6. assembly' ||
    s === 'Assembly' ||
    s === 'assembly' ||
    s === '6' ||
    lower === 'assembly'
  ) {
    return 'Assembly';
  }
  if (
    s === '7. QC 1' ||
    s === '7. qc 1' ||
    s === '5. QC 1' ||
    s === '5. qc 1' ||
    s === 'QC 1' ||
    s === 'QC Check 1' ||
    s === 'qc_1' ||
    s === '7' ||
    s === '5' ||
    lower === 'qc 1' ||
    lower === 'qc check 1'
  ) {
    return 'QC 1';
  }
  if (
    s === '8. Making Completed' ||
    s === '8. making completed' ||
    s === '6. Making Completed' ||
    s === '6. making completed' ||
    s === 'Making Completed' ||
    s === 'making_completed' ||
    s === 'making_done' ||
    s === '8' ||
    s === '6' ||
    lower === 'making completed' ||
    lower === 'making done'
  ) {
    return 'Making Completed';
  }
  if (
    s === '9. Polish' ||
    s === '9. polish' ||
    s === '7. Polish' ||
    s === '7. polish' ||
    s === 'Polish' ||
    s === 'polish' ||
    s === '9' ||
    s === '7' ||
    lower === 'polish'
  ) {
    return 'Polish';
  }
  if (
    s === '10. QC 2' ||
    s === '10. qc 2' ||
    s === '8. QC 2' ||
    s === '8. qc 2' ||
    s === 'QC 2' ||
    s === 'QC Check 2' ||
    s === 'qc_2' ||
    s === '10' ||
    s === '8' ||
    lower === 'qc 2' ||
    lower === 'qc check 2'
  ) {
    return 'QC 2';
  }
  if (
    s === '11. Delivery' ||
    s === '11. delivery' ||
    s === 'Delivery' ||
    s === 'delivery' ||
    s === '11' ||
    lower === 'delivery'
  ) {
    return 'Delivery';
  }
  if (
    s === 'Ready to Dispatch' ||
    s === 'Ready To Dispatch' ||
    s === '11. Ready to Dispatch' ||
    s === '11. Ready To Dispatch' ||
    s === '9. Ready To Dispatch' ||
    s === 'ready_to_dispatch' ||
    s === 'ready_for_dispatch' ||
    s === 'Ready' ||
    lower === 'ready to dispatch' ||
    lower === 'ready for dispatch' ||
    lower === '11. ready to dispatch' ||
    lower === 'ready'
  ) {
    return 'Ready to Dispatch';
  }
  if (
    s === 'Dispatched' ||
    s === '12. Dispatched' ||
    s === 'dispatched' ||
    lower === 'dispatched' ||
    lower === '12. dispatched'
  ) {
    return 'Dispatched';
  }

  return s as OrderStage;
}

export type OrderPriority = 'normal' | 'urgent';

export interface WoodPart {
  id: string;
  part_name: string;
  width: number; // in inches
  breadth: number; // in inches
  length: number; // in feet
  quantity: number;
}

export interface WoodSchedule {
  catalogue_name: string;
  model_name: string;
  size_of_product: string;
  sqft: number;
  image_link?: string;
  parts: WoodPart[];
  status?: 'Pending' | 'Pending Review' | 'Approved' | 'Rejected';
  qc_check_1_details?: {
    measurement: boolean;
    finishing: boolean;
    buffer: boolean;
  };
}

export interface Order {
  id: string; // UUID
  parent_order_id?: string; // FK to parent customer order ID
  article_no: string; // DD/MM/XX/NNNN
  customer_id: string; // FK to customer
  category: string; // e.g. Bedroom, Living Room, Kitchen
  sub_category: string; // e.g. Wardrobe, Bed, Sofa
  size: string; // 3ft, 4ft, 6ft, Custom
  custom_size?: string;
  finish: string; // e.g. Matte White, Laminate, Wood Grain
  finish_type?: string; // Additional detailed styling from photos
  special_notes?: string;
  design_type: 'Standard' | 'Custom';
  material: string; // e.g. Plywood, Solid Wood, MDF
  color_shade: string; // e.g. Walnut, Teak, Charcoal
  no_of_units: number;
  carpenter_id: string; // FK to users (carpenter)
  carpenter_labour_rate?: number;
  carpenter_delivery_date?: string; // Target delivery date for Carpenter
  polish_person_id?: string; // FK to users (polish_person)
  polish_labour_rate?: number;
  polish_delivery_date?: string; // Target delivery date for Polish Person
  current_status: OrderStage;
  stage?: OrderStage;
  is_delayed: boolean;
  priority: OrderPriority;
  order_date: string; // YYYY-MM-DD
  delivery_date: string; // YYYY-MM-DD
  internal_notes?: string;
  portal_token: string;
  portal_token_expires: string;
  qr_token: string;
  created_at: string;
  created_by: string;
  updated_at?: string;
  images: Array<{
    id: string;
    url: string;
    type: 'Design Reference' | 'In-Progress' | 'Final';
    uploaded_at: string;
    uploaded_by: string;
  }>;
  wood_schedule?: WoodSchedule;
  wood_schedule_status?: 'Pending' | 'Pending Review' | 'Approved' | 'Rejected';
  wood_rejection_note?: string;
  qc_1_measurements_verified?: boolean;
  qc_1_finish_verified?: boolean;
  qc_1_buffer_verified?: boolean;
  qc_2_polish_quality_verified?: boolean;
  qc_2_surface_finish_approved?: boolean;
  qc_2_final_product_approved?: boolean;
  last_qc_failure?: QCFailureInfo;
  qc_1_status?: 'passed' | 'failed' | 'pending' | 'pending_admin_approval';
  qc_1_fail_notes?: string;
  qc_1_fail_reason?: string;
  qc_1_failed_at?: string;
  qc_1_failed_by?: string;
  qc_2_status?: 'passed' | 'failed' | 'pending';
  qc_2_fail_notes?: string;
  qc_2_failed_at?: string;
  qc_2_failed_by?: string;
  carpenter_sub_status?: 'wood_procurement' | 'under_carpentry' | 'cnc_wood_carving' | 'assembly' | 'qc_check_1' | 'completed';
  requires_cnc?: boolean;
  cnc_job_id?: string;
  cnc_status?: 'not_required' | 'pending' | 'in_progress' | 'completed';
  cnc_job_type?: CNCJobType;
  cnc_tool_used?: string;
  cnc_amount?: number;
  cnc_duration_minutes?: number;
  cnc_notes?: string;
  // Legacy / optional compatibility fields from earlier order schemas
  wood_type?: string;
  size_of_product?: string;
  remarks?: string;
  cnc_file_url?: string;
  cad_file_url?: string;
  completion_popup_acknowledged?: boolean;
  completionPopupShown?: boolean;
  total_amount?: number;
  advance_paid?: number;
  dispatchDate?: string;
  dispatchedAt?: string;
  dispatchedBy?: string;
  dispatchNotes?: string;
  deliveryPersonName?: string;
  deliveryPersonContact?: string;
  vehicleNumber?: string;
  quotation_ref?: string;
  quotation_item_id?: string;
}

export interface StatusLog {
  id: string;
  order_id: string;
  stage: OrderStage;
  changed_by: string; // user id
  changed_by_name: string; // user name to avoid queries
  changed_by_role: UserRole;
  timestamp: string;
  note?: string;
  qc_passed?: boolean | null;
}

// Phase 2 Types for Schema Compliance
export interface Payment {
  id: string;
  order_id: string;
  total_amount: number;
  advance_paid: number;
  balance_due: number; // total - advance
  payment_date: string;
  payment_mode: 'cash' | 'upi' | 'transfer';
  notes?: string;
  created_by: string;
  created_at: string;
}

export interface Material {
  id: string;
  name: string;
  unit: string; // sqft, piece, litre
  qty_in_stock: number;
  reorder_level: number;
  supplier_notes?: string;
  last_updated: string;
  updated_by: string;
}

export interface MaterialUsage {
  id: string;
  order_id: string;
  material_id: string;
  qty_used: number;
  logged_by: string;
  logged_at: string;
}

export interface MessageLog {
  id: string;
  order_id: string;
  customer_id: string;
  type: 'whatsapp' | 'sms';
  status: 'sent' | 'failed' | 'pending';
  content: string;
  sent_at: string;
}

export interface AlertRule {
  id: string;
  stage_name: OrderStage;
  threshold_days: number;
  updated_by: string;
  updated_at: string;
}

export interface AlertLog {
  id: string;
  order_id: string;
  stage: OrderStage;
  days_overdue: number;
  alerted_at: string;
  resolved_at?: string;
}

export interface NotificationItem {
  id: string;
  order_id: string;
  article_no: string;
  category: string;
  sub_category: string;
  old_stage: OrderStage;
  new_stage: OrderStage;
  changed_by_name: string;
  timestamp: string;
  is_read: boolean;
}

export type CRMCustomerStatus =
  | 'New Inquiry'
  | 'Quotation Pending'
  | 'Quotation Sent'
  | 'Follow-up'
  | 'Order Confirmed'
  | 'In Production'
  | 'Delivered'
  | 'Disqualified'
  | 'New Lead'
  | 'Contacted'
  | 'Qualified'
  | 'Quote Sent'
  | 'Closed Won'
  | 'Deal Lost'
  | string;

export type CRMCustomerSource = 'IndiaMART' | 'Walkin' | 'Manual' | 'Website' | 'TradeIndia' | 'Social Media' | 'Email' | 'Youtube' | 'Reference' | string;

export interface CRMCustomer {
  id: string; // Auto Generated/UUID
  name: string;
  companyName?: string;
  phone: string;
  whatsappNumber?: string;
  email?: string;
  address?: string;
  city?: string;
  state?: string;
  pinCode?: string;
  gstNumber?: string;
  notes?: string;
  preferredContactMethod?: 'Phone' | 'WhatsApp' | 'Email';
  source?: CRMCustomerSource;
  budget?: number;
  status?: CRMCustomerStatus;
  productRequirement?: string;
  timeline?: string;
  created_at: string;
  created_by: string;
}

export interface CRMQuotationPhoto {
  url: string;
  description?: string;
}

export interface CRMQuotationItem {
  id: string;
  furnitureItem: string;
  quantity: number;
  material: string;
  dimensions: string;
  unitPrice: number;
  discount?: number; // amount or percentage
  gst?: number; // percentage
  totalAmount?: number;
  images?: (string | CRMQuotationPhoto)[]; // Array of image URLs or photo objects with descriptions
}

export interface CRMQuotation {
  id: string;
  customer_id: string;
  customer_name: string;
  items: CRMQuotationItem[];
  subtotal?: number;
  transportation_charges?: number;
  discount?: number;
  discountType?: 'amount' | 'percentage';
  gst?: number;
  gstAmount?: number;
  totalAmount: number;
  validUntil: string;
  notes?: string;
  paymentTerms?: string;
  deliveryTerms?: string;
  status: 'Draft' | 'Sent' | 'Approved' | 'Rejected' | 'Expired' | 'INVOICED' | 'Invoiced';
  created_at: string;
  created_by: string;
  estimateNo?: number;
  description?: string;
  termsAndConditions?: string;
  received_amount?: number;
}

export interface CRMFollowUp {
  id: string;
  customer_id: string;
  customer_name: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  reminder: string;
  notes?: string;
  status: 'Pending' | 'Completed';
  created_at: string;
  created_by: string;
}

export interface CRMPayment {
  id: string;
  customer_id: string;
  order_id?: string;
  advance_paid: number;
  balance_due: number;
  payment_method: 'Cash' | 'UPI' | 'Bank Transfer';
  transaction_id?: string;
  payment_date: string;
  total_amount: number;
  pending_amount: number;
}

export interface CRMNote {
  id: string;
  customer_id: string;
  author: string;
  timestamp: string;
  note: string;
}

export interface CRMAttachment {
  id: string;
  customer_id: string;
  fileName: string;
  fileType: string;
  fileCategory: 'Design Image' | 'Reference Photo' | 'PDF' | 'CAD Drawing' | 'Invoice' | 'Agreement';
  url: string;
  uploaded_at: string;
  uploaded_by: string;
}

export interface CRMTimelineEvent {
  id: string;
  customer_id: string;
  type: 'customer_created' | 'quotation_sent' | 'quotation_approved' | 'order_created' | 'status_change' | 'payment_logged' | 'note_added' | 'phone_call' | 'whatsapp_msg' | 'email_sent';
  title: string;
  description: string;
  timestamp: string;
  operator: string;
}

// ==========================================
// CNC WOOD WORKSHOP MODULE TYPES
// ==========================================

export type CNCJobType =
  | 'Carving'
  | 'Cutting'
  | 'Turning'
  | 'Pillar'
  | 'Jali Cutting'
  | '3D Relief'
  | 'Grooving'
  | 'Engraving'
  | 'Profile Cutting'
  | 'Moulding'
  | 'Surfacing'
  | 'Other';

export type CNCJobStatus = 'Pending' | 'Queued' | 'In Progress' | 'Completed' | 'Rework';

export type CNCDurationUnit = 'Minutes' | 'Hours' | 'Days';

export type CNCMachineTimeSessionStatus = 'running' | 'completed';

export interface CNCMachineTimeSession {
  id: string;
  session_date?: string; // Optional YYYY-MM-DD (Asia/Kolkata) operational date anchor for multi-day jobs
  start_time: string; // 24-hour HH:MM
  stop_time: string; // 24-hour HH:MM (empty when Stop Time is pending)
  running_time: string; // Calculated HH:MM duration (empty when pending)
  duration_minutes: number; // 0 when Stop Time is pending
  is_overnight: boolean;
  status?: CNCMachineTimeSessionStatus; // 'running' = Running – Stop Time Pending, 'completed' = Completed
}

/** @deprecated Legacy historical CNC billing status (read-only compatibility). */
export type CNCBillingStatus = 'uninvoiced' | 'invoiced' | 'partially_paid' | 'paid';

/** @deprecated Legacy historical CNC payment mode (read-only compatibility). */
export type CNCPaymentMode =
  | 'Cash'
  | 'UPI'
  | 'Bank Transfer'
  | 'Card'
  | 'Cheque'
  | 'Adjustment';

/** @deprecated Legacy historical CNC payment transaction (read-only compatibility). */
export interface CNCPaymentTransaction {
  id: string;
  cnc_job_id: string;
  order_id?: string;
  amount: number; // Payment amount received in ₹ (> 0)
  payment_date: string; // YYYY-MM-DD (Asia/Kolkata)
  payment_mode: CNCPaymentMode;
  reference_no?: string;
  notes?: string;
  recorded_by: string;
  recorded_by_uid?: string;
  recorded_at: string; // ISO 8601 timestamp
  is_voided?: boolean;
  voided_at?: string;
  voided_by?: string;
  void_reason?: string;
}

export interface CNCWorkshopCostConfig {
  id?: 'cnc_cost_config';
  loanEmi: number;
  worker1Salary: number;
  worker2Salary: number;
  toolsConsumables: number;
  electricityMisc: number;
  workingDays: number;
  version?: number;
  updated_at?: string;
  updated_by?: string;
  updated_by_uid?: string;
}

/**
 * Manager-safe projection of break-even operational targets without exposing
 * confidential Admin salary or granular overhead expense fields.
 */
export interface CNCOperationalTargetSummary {
  id?: 'cnc_operational_targets';
  dailyBreakEvenTarget: number;
  recommendedDailyTarget: number;
  monthlyBreakEvenTotal: number;
  workingDaysPerMonth: number;
  version?: number;
  updated_at?: string;
}

export type CNCReportingDateDimension =
  | 'job_date'
  | 'completion_date';

export interface CNCStatusCorrectionAuditPayload {
  jobId: string;
  jobNumber: string;
  fromStatus: CNCJobStatus;
  toStatus: CNCJobStatus;
  reason: string;
  correctedBy: string;
  correctedByUid: string;
  correctedByRole: UserRole | string;
  correctedAt: string;
}

export interface CNCDuplicateCluster {
  clusterKey: string;
  matchReason: 'same_order_operation_signature' | 'same_job_number_signature';
  jobIds: string[];
  jobs: CNCJob[];
}

export interface CNCJob {
  id: string; // UUID
  order_id?: string; // Foreign key linking to existing production order
  article_no?: string; // Order Article Number (e.g. 12/03/26/0001)
  customer_name?: string; // Historical customer reference preserved on existing jobs
  jobName?: string; // Dedicated job name for CNC Workshop entries
  job_number: string; // Sequential CNC job ID (e.g. CNC-2026-001)
  job_date: string; // YYYY-MM-DD (Asia/Kolkata operational/work date)
  completion_date?: string; // YYYY-MM-DD (Asia/Kolkata physical completion date)
  /** @deprecated Legacy historical invoicing fields preserved read-only for backward compatibility. */
  billing_status?: CNCBillingStatus;
  /** @deprecated Legacy historical billing date. */
  billing_date?: string;
  /** @deprecated Legacy historical invoiced amount. */
  invoiced_amount?: number;
  /** @deprecated Legacy historical invoice reference. */
  invoice_ref?: string;
  /** @deprecated Legacy historical invoiced timestamp. */
  invoiced_at?: string;
  /** @deprecated Legacy historical invoiced actor. */
  invoiced_by?: string;
  /** @deprecated Legacy historical paid amount cache. */
  paid_amount?: number;
  /** @deprecated Legacy historical payment transactions. */
  payment_transactions?: CNCPaymentTransaction[];
  product_name: string; // Component or product (e.g. Mandir Jali Panel, Bed Headboard)
  material: string; // Timber/Sheet (e.g. Teak Wood, Akashi, Shivan, or custom material)
  dimensions: string; // e.g. 48" x 24" x 1.5"
  job_type: CNCJobType;
  machine_name: string; // e.g. CNC Router 1 (3-Axis), CNC Heavy Carver
  tool_id?: string; // FK to CNCTool
  tool_name: string; // e.g. 60° V-Groove Bit, 6mm Ball Nose
  run_time_minutes: number;
  design_time_minutes?: number; // Internal duration in minutes for calculations
  design_time_value?: number; // Preserved numeric value entered by user (e.g. 1.5)
  design_time_unit?: CNCDurationUnit; // Preserved unit ('Minutes' | 'Hours' | 'Days')
  completion_time_minutes?: number; // Internal duration in minutes for calculations
  completion_time_value?: number; // Preserved numeric value entered by user (e.g. 2.5)
  completion_time_unit?: CNCDurationUnit; // Preserved unit ('Minutes' | 'Hours' | 'Days')
  operator_id?: string; // Stable operator user ID reference
  operator_name: string;
  start_time?: string; // 24-hour HH:MM (first session start time for legacy compatibility)
  stop_time?: string; // 24-hour HH:MM (last session stop time for legacy compatibility)
  machine_running_time?: string; // Calculated total HH:MM duration across all sessions
  is_overnight?: boolean; // True when any session Stop Time is on the following day (past midnight)
  time_sessions?: CNCMachineTimeSession[]; // Structured multi-session machine running time records
  amount: number; // Confirmed order/job work value in ₹
  status: CNCJobStatus;
  notes?: string;
  // Manual status correction & migration review metadata
  status_correction_reason?: string;
  status_corrected_by?: string;
  status_corrected_at?: string;
  date_review_status?: 'verified' | 'needs_review';
  is_deleted?: boolean;
  deleted_at?: string;
  // CNC Program File Metadata (Firebase Storage)
  fileName?: string; // Uploaded .dxf or .nc file name
  fileUrl?: string; // Firebase Storage download URL
  storagePath?: string; // Firebase Storage path: cnc-programs/{jobId}/{timestamp}_{fileName}
  fileSize?: number; // Size in bytes
  uploadedAt?: string; // Upload ISO timestamp
  // Backward compatibility aliases
  design_file?: string; // e.g. JALI_FLORAL_04.dxf or filename
  design_file_url?: string; // Firebase Storage download URL
  design_file_name?: string; // Name of the uploaded .dxf or .nc file
  design_file_size?: number; // Size in bytes
  design_file_uploaded_at?: string; // Upload ISO timestamp
  program_files_count?: number; // Total program files attached to this CNC job
  image_url?: string;
  job_images?: CNCJobImage[]; // Separate reference/job photos (JPG, JPEG, PNG, WEBP)
  completed_at?: string;
  updated_at?: string;
  created_at: string;
  created_by: string;
}

export interface CNCJobImage {
  id: string; // unique image ID
  fileName: string; // original image file name
  contentType: string; // image/jpeg | image/png | image/webp
  storagePath: string; // Firebase Storage path: "cnc-job-images/{jobId}/{id}_{fileName}"
  imageUrl: string; // Firebase Storage download URL
  size: number; // file size in bytes
  uploadedAt: string; // ISO 8601 timestamp
  uploadedBy?: string; // uploader display name
}

export interface CNCProgramFile {
  id: string; // fileId (subcollection document ID)
  jobId: string; // actual Firestore document ID of the CNC job
  fileName: string; // e.g. "mandir_panel_relief_v2.nc"
  extension: '.dxf' | '.nc' | string;
  storagePath: string; // "cnc-programs/{jobId}/{fileId}/{fileName}"
  fileUrl: string; // Firebase Storage download URL
  size: number; // size in bytes
  description?: string; // optional file description or notes
  version: number; // version index (1, 2, 3...)
  uploadedAt: string; // ISO 8601 timestamp
  uploadedBy: string; // name or user ID of uploader
  isActive: boolean; // true = active current version; false = superseded / archived
  previousVersionId?: string; // ID of replaced file if version bump
}

export type CNCToolType =
  | 'End Mill'
  | 'Ball Nose'
  | 'V-Bit'
  | 'Tapered Ball'
  | 'Surfacing Bit'
  | 'Profile Bit'
  | 'Engraving Bit'
  | 'Other';

export type CNCToolCondition =
  | 'New'
  | 'Good'
  | 'Fair'
  | 'Dull'
  | 'Needs Resharpening'
  | 'Worn Out'
  | 'Broken/Retired';

export interface CNCTool {
  id: string;
  tool_code: string; // e.g. BIT-V60-01, BIT-BN06-01
  name: string; // e.g. 60° V-Groove Bit 1/2" Shank
  tool_type: CNCToolType | string;
  specification?: string; // e.g. 6mm Solid Carbide / TiAlN
  diameter_mm?: string; // e.g. 6mm, 12mm, 32mm
  shank_mm?: string; // e.g. 1/2" (12.7mm) or 6mm
  quantity_in_stock: number;
  reorder_level?: number;
  min_stock_level?: number;
  condition: CNCToolCondition;
  total_run_hours: number;
  unit_cost?: number; // Cost in ₹
  status: 'In Service' | 'In Use' | 'Spare' | 'Damaged' | 'Retired' | 'In stock' | 'Low stock' | 'Out of stock' | string;
  last_sharpened_date?: string;
  last_replaced_date?: string;
  supplier?: string;
  notes?: string;
  updated_at?: string;
}

// ==========================================
// CENTRALIZED RECENTLY DELETED (TRASH) & ACTIVITY TIMELINE TYPES (PHASE 1)
// ==========================================

export const TRASH_RETENTION_DAYS = 30;
export const TRASH_INLINE_MAX_BYTES = 650 * 1024; // Leave headroom under Firestore 1 MiB doc limit
export const TRASH_CHUNK_MAX_BYTES = 500 * 1024;

export type TrashModule =
  | 'orders'
  | 'crm'
  | 'customers'
  | 'cnc_workshop'
  | 'wood_management'
  | 'mrp'
  | 'users';

export type TrashEntityType =
  | 'order'
  | 'customer'
  | 'crm_customer'
  | 'crm_quotation'
  | 'crm_followup'
  | 'crm_payment'
  | 'crm_note'
  | 'crm_attachment'
  | 'cnc_job'
  | 'cnc_program_file'
  | 'cnc_tool'
  | 'wood_request'
  | 'mrp_hardware'
  | 'mrp_wood'
  | 'mrp_bom'
  | 'user';

export type TrashStatus = 'IN_TRASH' | 'RESTORED' | 'PURGED';

export type TrashSnapshotMode = 'inline' | 'chunked';

export interface TrashRelatedRef {
  id: string;
  collection: string;
  entityType: TrashEntityType | string;
  displayLabel?: string;
}

export interface TrashDependencyCheck {
  canRestore: boolean;
  hasIdCollision: boolean;
  existingActiveRecordId?: string;
  missingDependencies: Array<{
    entityType: TrashEntityType | string;
    originalCollection: string;
    originalId: string;
    matchingTrashId?: string;
    reason: string;
  }>;
}

export interface RecentlyDeletedItem<TPayload = Record<string, unknown>> {
  id: string;
  module: TrashModule;
  entityType: TrashEntityType;
  originalCollection: string;
  originalId: string;
  /** Parent document ID for nested subcollections (e.g. jobId for cnc_program_file) */
  parentId?: string;
  displayTitle: string;
  displaySubtitle?: string;
  snapshotMode: TrashSnapshotMode;
  /** Present when snapshotMode === 'inline' and payloadBytes <= TRASH_INLINE_MAX_BYTES */
  payload?: TPayload;
  payloadBytes: number;
  chunkCount: number;
  relatedCount: number;
  relatedRefs?: TrashRelatedRef[];
  /** Firebase Storage paths (e.g. cnc-programs/...) retained in Trash until permanent purge */
  storagePaths?: string[];
  parentTrashId?: string;
  batchId?: string;
  deletedByAuthUid: string;
  deletedByUserId: string;
  deletedByName: string;
  deletedByEmail: string;
  deletedByRole: UserRole | string;
  /** Server-generated timestamp (normalized to ISO string on client read) */
  deletedAt: string;
  /** Server-calculated deletion timestamp + 30 days (normalized to ISO string on client read) */
  expiresAt: string;
  retentionDays: number;
  status: TrashStatus;
  restoredAt?: string;
  restoredByAuthUid?: string;
  restoredByUserId?: string;
  restoredByName?: string;
  restoredByEmail?: string;
  restoredByRole?: UserRole | string;
  restoreTargetId?: string;
  purgedAt?: string;
  purgedByAuthUid?: string;
  purgedByUserId?: string;
  purgedByRole?: UserRole | string;
}

export interface TrashPayloadChunk {
  id: string;
  trashId: string;
  chunkIndex: number;
  totalChunks: number;
  encoding: 'utf-8-json-slice';
  data: string;
  byteLength: number;
  createdAt: string;
}

export interface TrashRelatedRecord {
  id: string;
  trashId: string;
  entityType: string;
  originalCollection: string;
  originalId: string;
  payload: Record<string, unknown>;
  payloadBytes: number;
  createdAt: string;
}

export type ActivityModule =
  | 'auth'
  | 'orders'
  | 'crm'
  | 'customers'
  | 'cnc_workshop'
  | 'wood_management'
  | 'mrp'
  | 'users'
  | 'settings'
  | 'trash';

export type ActivityAction =
  | 'CREATE'
  | 'UPDATE'
  | 'DELETE'
  | 'RESTORE'
  | 'PURGE'
  | 'STAGE_CHANGE'
  | 'STATUS_CHANGE'
  | 'ASSIGN'
  | 'PAYMENT'
  | 'UPLOAD'
  | 'EXPORT'
  | 'LOGIN'
  | 'LOGIN_DENIED'
  | 'ACCESS_DENIED';

export type ActivityVerificationStatus =
  | 'SERVER_VERIFIED'
  | 'RULE_BOUND_MUTATION'
  | 'CLIENT_TELEMETRY';

export interface ActivityProof {
  collection: string;
  documentId: string;
  parentId?: string;
  trashId?: string;
}

export interface ActivityFieldChange {
  field: string;
  from?: string | number | boolean | null;
  to?: string | number | boolean | null;
}

export interface ActivityEvent {
  id: string;
  module: ActivityModule;
  action: ActivityAction;
  entityType: string;
  entityId: string;
  entityLabel: string;
  actorAuthUid: string;
  actorUserId: string;
  actorName: string;
  actorEmail: string;
  actorRole: UserRole | string;
  summary: string;
  changes?: ActivityFieldChange[];
  metadata?: Record<string, string | number | boolean | null>;
  /** Links critical mutation events to the exact Firestore operation executed in the same atomic batch */
  proof?: ActivityProof;
  /** Distinguishes Admin SDK / Cloud Function verified events from rule-verified batch mutations and telemetry */
  verificationStatus: ActivityVerificationStatus;
  source: 'web_client' | 'server_trusted';
  /** Server-generated timestamp (normalized to ISO string on client read) */
  createdAt: string;
}

// ==========================================
// HARDWARE MANAGEMENT V2 MODULE TYPES (STAGE 2)
// ==========================================

export type HardwareCategory =
  | 'Hinges'
  | 'Handles'
  | 'Drawer Channels'
  | 'Screws'
  | 'Locks'
  | 'Brackets'
  | 'Fasteners'
  | 'Glass Fittings'
  | 'Other Accessories';

export type HardwareStockStatus = 'OUT OF STOCK' | 'REORDER' | 'ADEQUATE';

export type HardwareTransactionType =
  | 'OPENING'
  | 'PURCHASE'
  | 'ISSUE'
  | 'RETURN'
  | 'ADJUSTMENT'
  | 'REVERSAL';

export type HardwareReversibleTxType = 'OPENING' | 'PURCHASE' | 'ISSUE' | 'RETURN' | 'ADJUSTMENT';

export type HardwareJobStatus = 'Active' | 'Completed';

export type SellingPriceSource = 'order_total_amount' | 'admin_override' | 'unset';

export interface HardwareItemV2 {
  id: string;
  name: string;
  category: HardwareCategory | string;
  item_code?: string;
  item_code_normalized?: string;
  brand?: string;
  unit: string;
  low_threshold: number;
  /** Authoritative cached balance derived from non-reversed ledger transactions */
  available_stock: number;
  /** @deprecated Preserved for legacy MRP UI / compatibility only; not used by Hardware V2 allocations */
  reserved_stock: number;
  /** Synced with avg_unit_cost for legacy MRP compatibility */
  unit_cost: number;
  /** Weighted Moving Average unit cost (4 decimals) */
  avg_unit_cost: number;
  /** Inventory asset value at WMA (2 decimals, floored at 0) */
  stock_value: number;
  supplier: string;
  default_supplier_id?: string;
  /** Purchase price trend snapshots (excl. GST) */
  first_purchase_rate: number | null;
  previous_purchase_rate: number | null;
  latest_unit_cost: number;
  latest_purchase_date?: string;
  purchase_count: number;
  /** Ledger quantity breakdown aggregates */
  opening_qty: number;
  purchased_qty: number;
  issued_qty: number;
  returned_qty: number;
  adjusted_qty: number;
  /** Strict monotonic per-item ledger sequence counter */
  ledger_sequence: number;
  last_ledger_tx_id?: string;
  ledger_migrated?: boolean;
  is_archived?: boolean;
  archived_at?: string;
  archived_by?: string;
  archive_reason?: string;
  created_at?: string;
  created_by?: string;
  updated_at?: string;
  updated_by?: string;
}

export interface HardwareItemCodeReservation {
  /** Normalized SKU document ID in mrp_hardware_item_codes */
  id: string;
  item_code: string;
  item_code_normalized: string;
  item_id: string;
  active: boolean;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
}

export interface HardwareSupplier {
  id: string;
  name: string;
  contact_person?: string;
  phone?: string;
  email?: string;
  gst_number?: string;
  address?: string;
  notes?: string;
  is_active: boolean;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
}

export interface HardwareLedgerTransaction {
  id: string;
  item_id: string;
  item_code?: string;
  item_name: string;
  tx_type: HardwareTransactionType;
  /** Strict per-item monotonic sequence used as authoritative replay order */
  ledger_sequence: number;
  /** Operational/backdated date (YYYY-MM-DD) for reporting & price history */
  transaction_date: string;
  /** Unsigned magnitude (> 0 for OPENING/PURCHASE/ISSUE/RETURN/REVERSAL); 0 only for zero-opening migration */
  quantity: number;
  /** Signed stock delta applied by this entry (+ inflow / - outflow) */
  signed_quantity: number;
  /** Unit cost excl. GST (4 decimals) */
  unit_cost: number;
  /** Total valuation impact excl. GST (2 decimals, unsigned magnitude) */
  total_cost_excl_gst: number;
  /** Informational GST metadata on PURCHASE entries; never included in WMA/valuation */
  gst_percent?: number;
  gst_amount?: number;
  total_incl_gst?: number;
  invoice_no?: string;
  invoice_batch_id?: string;
  supplier_id?: string;
  supplier_name?: string;
  /** Linkage to OrderFlow / Hardware Job for ISSUE, RETURN & related REVERSAL */
  job_id?: string;
  job_number?: string;
  order_id?: string;
  order_line_id?: string;
  article_no?: string;
  /** Linkage to recipient / returner workshop staff */
  staff_id?: string;
  staff_name?: string;
  /** Return & Reversal immutable linkage */
  original_issue_tx_id?: string;
  reversed_tx_id?: string;
  reversed_tx_type?: HardwareReversibleTxType;
  reversal_reason?: string;
  /** Negative stock Admin override metadata */
  negative_stock_override?: boolean;
  override_reason?: string;
  reason?: string;
  notes?: string;
  /** Before/After balance snapshots at posting time */
  stock_before: number;
  stock_after: number;
  avg_cost_before: number;
  avg_cost_after: number;
  stock_value_before: number;
  stock_value_after: number;
  /** Deterministic proof flag */
  is_migration?: boolean;
  created_at: string;
  created_by: string;
  created_by_name?: string;
  created_by_role: UserRole | string;
}

export interface HardwarePurchaseBatch {
  id: string;
  invoice_no?: string;
  transaction_date: string;
  supplier_id?: string;
  supplier_name?: string;
  tx_ids: string[];
  item_ids: string[];
  line_count: number;
  taxable_total: number;
  gst_total: number;
  total_incl_gst: number;
  notes?: string;
  status: 'Posted' | 'Partially Reversed' | 'Reversed';
  reversed_tx_ids?: string[];
  reversed_at?: string;
  reversed_by?: string;
  reversal_reason?: string;
  created_at: string;
  created_by: string;
  created_by_name?: string;
}

export interface HardwareIssueAllocation {
  /** Matches issue transaction ID (`issue_tx_id`) */
  id: string;
  issue_tx_id: string;
  item_id: string;
  item_code?: string;
  item_name: string;
  job_id?: string;
  job_number?: string;
  order_id?: string;
  issued_quantity: number;
  returned_quantity: number;
  remaining_returnable_quantity: number;
  locked_unit_cost: number;
  is_reversed: boolean;
  reversed_by_tx_id?: string;
  last_tx_id: string;
  created_at: string;
  created_by: string;
  updated_at: string;
}

export interface HardwareJob {
  /** Deterministic ID: `hwjob_${order_id}` or `hwjob_${order_id}__${sanitized_order_line_id}` */
  id: string;
  /** Strictly monotonic sequential format: J-001, J-002, ... */
  job_number: string;
  order_id: string;
  order_line_id: string;
  parent_order_id?: string;
  order_doc_id?: string;
  article_no: string;
  customer_id?: string;
  customer_name: string;
  product_name: string;
  category?: string;
  sub_category?: string;
  quantity_units?: number;
  selling_price: number;
  selling_price_source: SellingPriceSource;
  /** Approved standardized job costing fields */
  issued_qty_total: number;
  returned_qty_total: number;
  net_qty_total: number;
  issued_cost_total: number;
  returned_cost_total: number;
  net_hardware_cost: number;
  status: HardwareJobStatus;
  review_required?: boolean;
  review_reason?: string;
  last_ledger_tx_id?: string;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
  completed_at?: string;
  completed_by?: string;
  reopened_at?: string;
  reopened_by?: string;
  reopen_reason?: string;
}

export interface HardwareStaffMember {
  id: string;
  staff_code: string;
  staff_code_normalized: string;
  name: string;
  designation: string;
  phone?: string;
  email?: string;
  has_login_account: boolean;
  linked_user_id?: string;
  linked_user_email?: string;
  is_active: boolean;
  notes?: string;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
}

export interface HardwareStaffCodeReservation {
  id: string;
  staff_code: string;
  staff_code_normalized: string;
  staff_id: string;
  active: boolean;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
}

export interface HardwareCountersDoc {
  id: 'counters';
  next_job_seq: number;
  last_job_number?: string;
  last_job_id?: string;
  updated_at: string;
  updated_by?: string;
}

// ==========================================
// STAGE 4: INDEPENDENT HARDWARE PERMISSIONS & LEAST-PRIVILEGE PROJECTIONS
// ==========================================

export type HardwarePermissionKey =
  | 'dashboard.view'
  | 'items.view'
  | 'items.manage'
  | 'items.archive'
  | 'items.migrate_legacy'
  | 'suppliers.view'
  | 'suppliers.manage'
  | 'purchases.view'
  | 'purchases.create'
  | 'purchases.reverse'
  | 'issues.view'
  | 'issues.create'
  | 'issues.override_negative'
  | 'jobs.view'
  | 'jobs.manage'
  | 'jobs.complete'
  | 'jobs.reopen'
  | 'returns.view'
  | 'returns.create'
  | 'adjustments.view'
  | 'adjustments.create'
  | 'ledger.view'
  | 'reports.view'
  | 'reports.export'
  | 'reversals.execute'
  | 'staff.view'
  | 'staff.manage'
  | 'permissions.manage';

export type HardwarePermissionPreset =
  | 'none'
  | 'viewer'
  | 'storekeeper'
  | 'hardware_manager'
  | 'hardware_admin'
  | 'custom';

export type HardwarePermissionsMap = Record<HardwarePermissionKey, boolean>;

export interface HardwareUserPermissionProfile {
  /** Keyed by linked OrderFlow `/users/{userId}` document ID */
  id: string;
  user_id: string;
  status: 'ACTIVE' | 'REVOKED';
  preset: HardwarePermissionPreset;
  permissions: HardwarePermissionsMap;
  version: number;
  updated_at: string;
  updated_by: string;
  updated_by_auth_uid: string;
  updated_by_name: string;
  reason: string;
}

export interface HardwarePermissionChangeEntry {
  key: HardwarePermissionKey;
  from: boolean;
  to: boolean;
}

export interface HardwarePermissionLog {
  id: string;
  target_user_id: string;
  target_user_name: string;
  target_user_email: string;
  actor_user_id: string;
  actor_auth_uid: string;
  actor_name: string;
  preset_before: HardwarePermissionPreset;
  preset_after: HardwarePermissionPreset;
  permissions_before: HardwarePermissionsMap;
  permissions_after: HardwarePermissionsMap;
  changed_keys: HardwarePermissionChangeEntry[];
  version_before: number;
  version_after: number;
  reason: string;
  created_at: string;
}

export interface HardwareDashboardMovementProjection {
  id: string;
  ledger_sequence: number;
  item_id: string;
  item_name: string;
  item_unit?: string;
  tx_type: HardwareTransactionType;
  quantity: number;
  signed_quantity: number;
  transaction_date: string;
  created_at: string;
  negative_stock_override?: boolean;
  /** Financial fields omitted unless caller holds financial visibility */
  unit_cost?: number | null;
  total_cost_excl_gst?: number | null;
}

export interface HardwareDashboardJobSummaryProjection {
  id: string;
  job_number: string;
  article_no: string;
  product_name: string;
  status: HardwareJobStatus;
  issued_qty_total: number;
  review_required?: boolean;
  /** Financial cost omitted unless caller holds financial or jobs visibility */
  net_hardware_cost?: number | null;
}

export interface HardwarePriceTrendSummaryProjection {
  item_id: string;
  item_name: string;
  item_code?: string;
  unit: string;
  latest_unit_cost: number;
  first_purchase_rate: number | null;
  previous_purchase_rate: number | null;
  pct_change_vs_previous: number | null;
  purchase_count: number;
}

export interface HardwarePriceTrendPointProjection {
  tx_id: string;
  item_id: string;
  transaction_date: string;
  supplier_name: string;
  quantity: number;
  unit_rate_excl_gst: number;
  pct_change_vs_prev: number | null;
}

export interface HardwareDashboardProjection {
  canViewFinancials: boolean;
  canViewPriceTrends: boolean;
  totalActiveItems: number;
  archivedItemsCount: number;
  totalStockUnits: number;
  distinctCategoriesCount: number;
  reorderCount: number;
  outOfStockCount: number;
  totalInventoryValue: number | null;
  todayDate: string;
  todayPurchasesCount: number;
  todayPurchasesTaxable: number | null;
  todayPurchasesGst: number | null;
  todayIssuesCount: number;
  todayIssuesJobsCount: number;
  todayIssuesCost: number | null;
  pendingJobsCount: number;
  pendingJobsWithZeroStockItemRisk: number;
  pendingJobsDistinctOrdersCount: number;
  recentMovements: HardwareDashboardMovementProjection[];
  pendingJobs: HardwareDashboardJobSummaryProjection[];
  priceTrendHighlights: HardwarePriceTrendSummaryProjection[];
}

export interface HardwareStaffPickerProjection {
  id: string;
  staff_code?: string;
  name: string;
  designation: string;
}

export interface HardwareSupplierPickerProjection {
  id: string;
  name: string;
  gst_number?: string;
  is_active: boolean;
}

export interface HardwareJobPickerProjection {
  id: string;
  job_number: string;
  order_id: string;
  article_no: string;
  product_name: string;
  status: HardwareJobStatus;
}

export interface HardwareLinkedUserDirectoryProjection {
  id: string;
  name: string;
  initials: string;
  status: User['status'];
  is_active: boolean;
  is_super_admin_protected: boolean;
}

// ==========================================
// WOOD & BOARDS MRP V2 + UNIFIED BOM TYPES
// ==========================================

export type WoodCategory =
  | 'Plywood'
  | 'MDF'
  | 'HDF'
  | 'HDHMR'
  | 'Particle Board'
  | 'Blockboard'
  | 'Teak Wood'
  | 'Oak Wood'
  | 'Timber Logs'
  | 'Laminate Sheets'
  | 'Veneers'
  | 'Solid Wood'
  | 'Other Custom Materials';

export type WoodTransactionType =
  | 'OPENING'
  | 'PURCHASE'
  | 'RESERVE'
  | 'RELEASE'
  | 'CONSUMPTION'
  | 'RETURN'
  | 'ADJUSTMENT'
  | 'REVERSAL';

export type WoodReversibleTxType =
  | 'OPENING'
  | 'PURCHASE'
  | 'CONSUMPTION'
  | 'RETURN'
  | 'ADJUSTMENT';

export interface WoodItemV2 {
  id: string;
  name: string;
  category: WoodCategory | string;
  item_code?: string;
  item_code_normalized?: string;
  brand?: string;
  thickness: string;
  size_spec?: string;
  grade: string;
  unit: string;
  low_threshold: number;
  /** Physical on-hand balance (excl. reserved deduction until consumed) */
  available_stock: number;
  /** Earmarked quantity reserved across active BOM allocations (always <= available_stock when consistent) */
  reserved_stock: number;
  /** Synced with avg_unit_cost for backward compatibility */
  unit_cost: number;
  /** Weighted Moving Average unit cost (excl. GST, 4 decimals) */
  avg_unit_cost: number;
  /** Inventory asset value at WMA (2 decimals, floored at 0) */
  stock_value: number;
  supplier: string;
  default_supplier_id?: string;
  first_purchase_rate: number | null;
  previous_purchase_rate: number | null;
  latest_unit_cost: number;
  latest_purchase_date?: string;
  purchase_count: number;
  opening_qty: number;
  purchased_qty: number;
  consumed_qty: number;
  returned_qty: number;
  adjusted_qty: number;
  ledger_sequence: number;
  last_ledger_tx_id?: string;
  ledger_migrated?: boolean;
  is_archived?: boolean;
  archived_at?: string;
  archived_by?: string;
  archive_reason?: string;
  created_at?: string;
  created_by?: string;
  updated_at?: string;
  updated_by?: string;
}

export interface WoodSupplier {
  id: string;
  name: string;
  contact_person?: string;
  phone?: string;
  email?: string;
  gst_number?: string;
  address?: string;
  notes?: string;
  is_active: boolean;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
}

export interface WoodLedgerTransaction {
  id: string;
  item_id: string;
  item_code?: string;
  item_name: string;
  tx_type: WoodTransactionType;
  ledger_sequence: number;
  transaction_date: string;
  quantity: number;
  signed_quantity: number;
  /** Delta applied to item.reserved_stock (+ reserve, - release / reserved-consumption) */
  reserved_delta?: number;
  reserved_before?: number;
  reserved_after?: number;
  unit_cost: number;
  total_cost_excl_gst: number;
  gst_percent?: number;
  gst_amount?: number;
  total_incl_gst?: number;
  invoice_no?: string;
  invoice_batch_id?: string;
  supplier_id?: string;
  supplier_name?: string;
  order_id?: string;
  order_line_id?: string;
  article_no?: string;
  bom_line_id?: string;
  allocation_id?: string;
  original_consumption_tx_id?: string;
  reversed_tx_id?: string;
  reversed_tx_type?: WoodReversibleTxType;
  reversal_reason?: string;
  reason?: string;
  notes?: string;
  stock_before: number;
  stock_after: number;
  avg_cost_before: number;
  avg_cost_after: number;
  stock_value_before: number;
  stock_value_after: number;
  is_migration?: boolean;
  created_at: string;
  created_by: string;
  created_by_name?: string;
  created_by_role: UserRole | string;
}

export interface WoodPurchaseBatch {
  id: string;
  invoice_no?: string;
  transaction_date: string;
  supplier_id?: string;
  supplier_name?: string;
  tx_ids: string[];
  item_ids: string[];
  line_count: number;
  taxable_total: number;
  gst_total: number;
  total_incl_gst: number;
  notes?: string;
  status: 'Posted' | 'Partially Reversed' | 'Reversed';
  reversed_tx_ids?: string[];
  reversed_at?: string;
  reversed_by?: string;
  reversal_reason?: string;
  created_at: string;
  created_by: string;
  created_by_name?: string;
}

export interface WoodAllocation {
  /** Deterministic per (order_id, order_line_id, item_id) or consumption tx */
  id: string;
  item_id: string;
  item_code?: string;
  item_name: string;
  order_id: string;
  order_line_id: string;
  article_no: string;
  product_name?: string;
  bom_line_id?: string;
  reserved_quantity: number;
  issued_quantity: number;
  returned_quantity: number;
  remaining_returnable_quantity: number;
  locked_unit_cost: number;
  is_reversed?: boolean;
  reversed_by_tx_id?: string;
  last_tx_id: string;
  created_at: string;
  created_by: string;
  updated_at: string;
}

export interface ProjectBOMLineItem {
  id: string;
  material_id?: string;
  name: string;
  type: 'wood' | 'hardware';
  order_line_id?: string;
  required_qty: number;
  per_unit_qty?: number;
  scaled_from_units?: number;
  is_auto_generated?: boolean;
  is_manually_edited?: boolean;
  auto_key?: string;
  reserved_qty?: number;
  issued_qty?: number;
  returned_qty?: number;
  unit: string;
  notes?: string;
  updated_at?: string;
}

export interface ProjectBOMRecord {
  projectId: string;
  order_id?: string;
  order_line_id?: string;
  article_no?: string;
  source_order_units?: number;
  auto_generated_at?: string;
  last_hw_tx_id?: string;
  items: ProjectBOMLineItem[];
  updated_at?: string;
  updated_by?: string;
}

export type PurchaseRequisitionStatus =
  | 'Draft'
  | 'Submitted'
  | 'Partially Ordered'
  | 'Ordered'
  | 'Cancelled';

export type PurchaseRequisitionScope =
  | 'single_order'
  | 'quotation_group'
  | 'consolidated';

export interface PurchaseRequisitionLine {
  line_key: string;
  material_id: string | null;
  material_code?: string;
  material_name: string;
  type: 'wood' | 'hardware';
  unit: string;
  required_qty: number;
  issued_qty: number;
  allocated_stock_qty: number;
  shortage_qty: number;
  supplier_id?: string;
  supplier_name: string;
  supplier_phone?: string;
  supplier_gst?: string;
  unit_cost: number | null;
  estimated_cost: number | null;
  source_order_ids: string[];
  source_article_nos: string[];
  is_unlinked: boolean;
}

export interface PurchaseRequisitionRecord {
  id: string;
  requisition_number: string;
  scope: PurchaseRequisitionScope;
  source_order_ids: string[];
  source_article_nos: string[];
  parent_group_id?: string;
  demand_signature: string;
  lines: PurchaseRequisitionLine[];
  total_shortage_lines: number;
  total_estimated_cost: number | null;
  has_restricted_hardware_costs: boolean;
  status: PurchaseRequisitionStatus;
  notes?: string;
  created_at: string;
  created_by: string;
  created_by_name?: string;
  updated_at: string;
  updated_by: string;
}

export interface OrderFlowProductLine {
  order_id: string;
  order_line_id: string;
  parent_group_id: string;
  article_no: string;
  customer_id: string;
  customer_name: string;
  product_name: string;
  category: string;
  sub_category: string;
  size: string;
  material: string;
  color_shade: string;
  quantity_units: number;
  current_status: OrderStage | string;
  delivery_date: string;
  quotation_ref?: string;
  quotation_item_id?: string;
  order: Order;
}




