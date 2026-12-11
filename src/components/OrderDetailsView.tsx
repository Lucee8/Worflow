/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { motion } from 'motion/react';
import {
  Order,
  User,
  Customer,
  CRMCustomer,
  CRMQuotation,
  CRMPayment,
  OrderStage,
  StatusLog,
  Payment,
  normalizeStage,
  QCFailureInfo,
} from '../types';
import OrderQuotationAccess from './OrderQuotationAccess';
import { isAdminRole } from './cncHelpers';
import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import { db as firestorePlatformDb } from '../db/firebase';
import { generateUUID } from '../db/store';
import { formatToDDMMYYYY, parseToInputDate, compressImage } from '../utils';
import {
  extractUniqueQuotationRefsFromOrder,
  resolveOrderFinancialSummary,
} from './orderQuotationHelpers';
import { 
  ChevronLeft, 
  Edit, 
  Phone, 
  Upload, 
  FileText, 
  CheckCircle2, 
  AlertCircle, 
  Clock, 
  Hammer, 
  Sparkles, 
  ShieldCheck, 
  ClipboardCheck, 
  X,
  Plus,
  CreditCard,
  ExternalLink,
  Camera,
  UploadCloud,
  Video,
  Image as ImageIcon,
  Cpu
} from 'lucide-react';

interface OrderDetailsViewProps {
  orderId: string;
  orders: Order[];
  users: User[];
  customers: Customer[];
  crmCustomers?: CRMCustomer[];
  crmQuotations?: CRMQuotation[];
  crmPayments?: CRMPayment[];
  statusLogs: StatusLog[];
  payments: Payment[];
  onBack: () => void;
  onUpdateOrder: (updatedOrder: Order, newLog?: StatusLog) => void;
  onAddPayment: (p: Payment) => void;
  onNavigateToCRMQuotation?: (
    quoteId: string,
    mode?: 'quotation' | 'invoice'
  ) => void;
  currentUser: User;
}

export default function OrderDetailsView({
  orderId,
  orders,
  users,
  customers,
  crmCustomers = [],
  crmQuotations = [],
  crmPayments = [],
  statusLogs,
  payments = [],
  onBack,
  onUpdateOrder,
  onAddPayment,
  onNavigateToCRMQuotation,
  currentUser,
}: OrderDetailsViewProps) {
  const order = orders.find((o) => o.id === orderId);
  if (!order) {
    return (
      <div className="py-12 text-center text-stone-500 font-sans">
        <AlertCircle className="mx-auto text-stone-400 mb-2" size={24} />
        Order record not found inside the active database.
        <button onClick={onBack} className="block mx-auto mt-4 px-4 py-2 bg-[#593622] text-white text-xs font-bold rounded-lg">
          Go Back
        </button>
      </div>
    );
  }

  const cust = customers.find((c) => c.id === order.customer_id);
  const carpenter = users.find((u) => u.id === order.carpenter_id);
  const polish = order.polish_person_id ? users.find((u) => u.id === order.polish_person_id) : null;
  const adminAuthor = users.find((u) => u.id === order.created_by);

  const orderLogs = statusLogs.filter((l) => l.order_id === order.id).sort((a,b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

  // Image Upload simulation state
  const [newImgUrl, setNewImgUrl] = React.useState('');
  const [showImgModal, setShowImgModal] = React.useState(false);
  const [imgType, setImgType] = React.useState<'Design Reference' | 'In-Progress' | 'Final'>('In-Progress');

  // Interactive Camera & Local Upload states
  const [isWebcamActive, setIsWebcamActive] = React.useState(false);
  const [webcamStream, setWebcamStream] = React.useState<MediaStream | null>(null);
  const [webcamError, setWebcamError] = React.useState<string | null>(null);
  const videoRef = React.useRef<HTMLVideoElement | null>(null);

  const startWebcam = async () => {
    setWebcamError(null);
    setIsWebcamActive(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false
      });
      setWebcamStream(stream);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      }, 100);
    } catch (err: any) {
      console.error("Webcam access failed:", err);
      setWebcamError(
        "Could not launch camera stream. Please use the mobile native camera button or upload standard local files directly."
      );
    }
  };

  const stopWebcam = () => {
    if (webcamStream) {
      webcamStream.getTracks().forEach((track) => track.stop());
      setWebcamStream(null);
    }
    setIsWebcamActive(false);
  };

  const captureSnapshot = () => {
    if (videoRef.current) {
      const video = videoRef.current;
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth || 640;
      canvas.height = video.videoHeight || 480;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        
        // Append direct image base64 directly to order pictures
        const updatedOrder: Order = {
          ...order,
          images: [
            ...order.images,
            {
              id: 'img_' + generateUUID().split('-')[0],
              url: dataUrl,
              type: imgType,
              uploaded_at: new Date().toISOString(),
              uploaded_by: currentUser.name,
            }
          ],
          updated_at: new Date().toISOString(),
        };
        onUpdateOrder(updatedOrder);
        stopWebcam();
        setShowImgModal(false);
        alert('Snapshot captured and appended to order photos!');
      }
    }
  };

  const handleLocalFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    Array.from(files).forEach(async (file: File) => {
      if (!file.type.startsWith('image/')) {
        alert('Please choose an image file (PNG, JPG, WEBP, etc).');
        return;
      }

      try {
        const compressed = await compressImage(file);
        if (compressed) {
          const updatedOrder: Order = {
            ...order,
            images: [
              ...order.images,
              {
                id: 'img_' + generateUUID().split('-')[0],
                url: compressed,
                type: imgType,
                uploaded_at: new Date().toISOString(),
                uploaded_by: currentUser.name,
              }
            ],
            updated_at: new Date().toISOString(),
          };
          onUpdateOrder(updatedOrder);
        }
      } catch (err) {
        console.error("Failed to compress image:", err);
      }
    });
    
    e.target.value = '';
    setShowImgModal(false);
  };

  // Safe release of streams on toggle / unmount
  React.useEffect(() => {
    if (!showImgModal) {
      if (webcamStream) {
        webcamStream.getTracks().forEach((track) => track.stop());
        setWebcamStream(null);
      }
      setIsWebcamActive(false);
    }
  }, [showImgModal]);

  React.useEffect(() => {
    return () => {
      if (webcamStream) {
        webcamStream.getTracks().forEach((track) => track.stop());
      }
    };
  }, [webcamStream]);

  // QC Failure Note State
  const [showQcFailModal, setShowQcFailModal] = React.useState(false);
  const [qcFailLogStage, setQcFailLogStage] = React.useState<OrderStage>('Assembly');
  const [qcFailNote, setQcFailNote] = React.useState('');

  // Tab Navigation State
  const [activeTab, setActiveTab] = React.useState<'details' | 'payments'>('details');

  // Remote fallback fetch for any linked quotation refs missing from live synced state
  const [remoteLinkedQuotations, setRemoteLinkedQuotations] = React.useState<CRMQuotation[]>([]);
  const [remoteLinkedCrmPayments, setRemoteLinkedCrmPayments] = React.useState<CRMPayment[]>([]);

  const candidateQuotationRefs = React.useMemo(
    () => extractUniqueQuotationRefsFromOrder(order, orders),
    [order, orders]
  );

  React.useEffect(() => {
    let cancelled = false;
    const localIds = new Set(
      (crmQuotations || []).map((q) => (q?.id || '').trim().toUpperCase()).filter(Boolean)
    );
    const missingRefs = candidateQuotationRefs.filter(
      (ref) => !localIds.has(ref.trim().toUpperCase())
    );

    if (missingRefs.length === 0) {
      setRemoteLinkedQuotations([]);
      setRemoteLinkedCrmPayments([]);
      return;
    }

    const fetchMissing = async () => {
      try {
        const fetchedQuotes: CRMQuotation[] = [];
        const fetchedCrmPayments: CRMPayment[] = [];

        await Promise.all(
          missingRefs.map(async (refId) => {
            try {
              const snap = await getDoc(doc(firestorePlatformDb, 'crmQuotations', refId));
              if (snap.exists()) {
                fetchedQuotes.push({ id: snap.id, ...snap.data() } as CRMQuotation);
              }
            } catch {
              // Offline/permission fallback handled safely via live props
            }
          })
        );

        const lookupIds = Array.from(
          new Set([...candidateQuotationRefs, ...fetchedQuotes.map((q) => q.id)])
        ).slice(0, 10);

        if (lookupIds.length > 0) {
          try {
            const paySnap = await getDocs(
              query(collection(firestorePlatformDb, 'crmPayments'), where('order_id', 'in', lookupIds))
            );
            paySnap.forEach((pDoc) => {
              fetchedCrmPayments.push({ id: pDoc.id, ...pDoc.data() } as CRMPayment);
            });
          } catch {
            // Offline/permission fallback
          }
        }

        if (!cancelled) {
          setRemoteLinkedQuotations(fetchedQuotes);
          setRemoteLinkedCrmPayments(fetchedCrmPayments);
        }
      } catch {
        // Ignore network/uninitialized errors cleanly
      }
    };

    fetchMissing();
    return () => {
      cancelled = true;
    };
  }, [order.id, candidateQuotationRefs.join('|'), crmQuotations]);

  const mergedCrmQuotations = React.useMemo(() => {
    const byId = new Map<string, CRMQuotation>();
    for (const q of crmQuotations || []) {
      if (q?.id) byId.set(q.id, q);
    }
    for (const rq of remoteLinkedQuotations) {
      if (rq?.id && !byId.has(rq.id)) byId.set(rq.id, rq);
    }
    return Array.from(byId.values());
  }, [crmQuotations, remoteLinkedQuotations]);

  const mergedCrmPayments = React.useMemo(() => {
    const byId = new Map<string, CRMPayment>();
    for (const cp of crmPayments || []) {
      if (cp?.id) byId.set(cp.id, cp);
    }
    for (const rcp of remoteLinkedCrmPayments) {
      if (rcp?.id && !byId.has(rcp.id)) byId.set(rcp.id, rcp);
    }
    return Array.from(byId.values());
  }, [crmPayments, remoteLinkedCrmPayments]);

  const financialSummary = React.useMemo(
    () =>
      resolveOrderFinancialSummary({
        order,
        allOrders: orders,
        crmQuotations: mergedCrmQuotations,
        payments,
        crmPayments: mergedCrmPayments,
      }),
    [order, orders, mergedCrmQuotations, payments, mergedCrmPayments]
  );

  const hasInvoicedQuotation = financialSummary.isInvoicedQuotation;
  const linkedInvoicedQuote = financialSummary.invoicedQuotation;
  const orderPaymentHistory = financialSummary.orderPayments;
  const existingPayment = orderPaymentHistory[orderPaymentHistory.length - 1];
  const hasRecordedOrderPayments = orderPaymentHistory.length > 0;

  // Payments form states
  const [fallbackTotalAmountInput, setFallbackTotalAmountInput] = React.useState<string>('');
  const [paymentAmountInput, setPaymentAmountInput] = React.useState<string>('');
  const [paymentDate, setPaymentDate] = React.useState<string>(new Date().toISOString().split('T')[0]);
  const [paymentMode, setPaymentMode] = React.useState<'cash' | 'upi' | 'transfer'>('cash');
  const [paymentNotes, setPaymentNotes] = React.useState<string>('');

  const [toasts, setToasts] = React.useState<Array<{ id: string; msg: string; type: 'success' | 'error' }>>([]);

  const addToast = (msg: string, type: 'success' | 'error' = 'success') => {
    const id = 'toast_' + Math.random().toString(36).substring(2, 9);
    setToasts((prev) => [...prev, { id, msg, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
  };

  React.useEffect(() => {
    if (hasInvoicedQuotation) {
      if (hasRecordedOrderPayments) {
        // Historical payments exist: keep them preserved and allow logging a new subsequent payment
        setPaymentAmountInput('');
        setPaymentDate(new Date().toISOString().split('T')[0]);
        setPaymentMode(existingPayment?.payment_mode || 'upi');
        setPaymentNotes('');
      } else {
        setPaymentAmountInput(financialSummary.advancePaid > 0 ? String(financialSummary.advancePaid) : '');
        setPaymentDate(order.order_date || new Date().toISOString().split('T')[0]);
        setPaymentMode('upi');
        setPaymentNotes(
          linkedInvoicedQuote
            ? `Advance payment for Quotation Invoice ${linkedInvoicedQuote.id} - ${order.sub_category}`
            : ''
        );
      }
      return;
    }

    // Fallback non-invoiced order behavior
    if (existingPayment && orderPaymentHistory.length === 1) {
      setFallbackTotalAmountInput(existingPayment.total_amount ? String(existingPayment.total_amount) : '');
      setPaymentAmountInput(existingPayment.advance_paid ? String(existingPayment.advance_paid) : '');
      setPaymentDate(existingPayment.payment_date || new Date().toISOString().split('T')[0]);
      setPaymentMode(existingPayment.payment_mode || 'cash');
      setPaymentNotes(existingPayment.notes || '');
    } else if (hasRecordedOrderPayments) {
      setFallbackTotalAmountInput(financialSummary.totalAmount ? String(financialSummary.totalAmount) : '');
      setPaymentAmountInput('');
      setPaymentDate(new Date().toISOString().split('T')[0]);
      setPaymentMode(existingPayment?.payment_mode || 'cash');
      setPaymentNotes('');
    } else {
      setFallbackTotalAmountInput(order.total_amount ? String(order.total_amount) : '');
      setPaymentAmountInput(order.advance_paid ? String(order.advance_paid) : '');
      setPaymentDate(order.order_date || new Date().toISOString().split('T')[0]);
      setPaymentMode('cash');
      setPaymentNotes(order.total_amount !== undefined ? 'Prefilled from Detail Order Form details.' : '');
    }
  }, [
    order.id,
    hasInvoicedQuotation,
    financialSummary.totalAmount,
    financialSummary.advancePaid,
    hasRecordedOrderPayments,
    orderPaymentHistory.length,
    existingPayment?.id,
    existingPayment?.total_amount,
    existingPayment?.advance_paid,
    linkedInvoicedQuote?.id,
    order.total_amount,
    order.advance_paid,
    order.order_date,
    order.sub_category,
  ]);

  const effectiveTotalAmount = hasInvoicedQuotation
    ? financialSummary.totalAmount
    : Math.max(0, Number(fallbackTotalAmountInput) || 0);

  const parsedInputPayment =
    paymentAmountInput.trim() === '' ? 0 : Math.max(0, Number(paymentAmountInput) || 0);

  const isSubsequentPaymentMode =
    (hasInvoicedQuotation && hasRecordedOrderPayments) ||
    (!hasInvoicedQuotation && orderPaymentHistory.length > 1);

  const effectiveTotalReceived = isSubsequentPaymentMode
    ? financialSummary.advancePaid + parsedInputPayment
    : parsedInputPayment;

  const balanceDue = Math.max(0, effectiveTotalAmount - effectiveTotalReceived);
  const currentRecordedReceived = hasRecordedOrderPayments
    ? financialSummary.advancePaid
    : financialSummary.advancePaid;
  const currentRecordedBalanceDue = Math.max(0, effectiveTotalAmount - currentRecordedReceived);

  const handleSavePaymentForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (effectiveTotalAmount <= 0) {
      addToast('Total contract/invoice amount must be greater than zero.', 'error');
      return;
    }

    if (isSubsequentPaymentMode) {
      if (parsedInputPayment <= 0) {
        addToast('Enter a subsequent payment amount greater than zero.', 'error');
        return;
      }

      const newPid = `pay_${order.id}_${Date.now().toString(36)}`;
      const paymentRecord: Payment = {
        id: newPid,
        order_id: order.id,
        total_amount: effectiveTotalAmount,
        advance_paid: parsedInputPayment,
        balance_due: Math.max(0, effectiveTotalAmount - (financialSummary.advancePaid + parsedInputPayment)),
        payment_date: paymentDate || new Date().toISOString().split('T')[0],
        payment_mode: paymentMode,
        notes:
          paymentNotes.trim() ||
          (linkedInvoicedQuote
            ? `Subsequent payment for Invoice ${linkedInvoicedQuote.id} - ${order.sub_category}`
            : `Subsequent payment for Order ${order.article_no}`),
        created_by: currentUser.id,
        created_at: new Date().toISOString(),
      };

      onAddPayment(paymentRecord);
      setPaymentAmountInput('');
      setPaymentNotes('');
      addToast('Subsequent payment logged while preserving prior payment history!', 'success');
      return;
    }

    const pid =
      (!hasInvoicedQuotation && existingPayment?.id) ||
      `pay_${order.id}`;

    const paymentRecord: Payment = {
      id: pid,
      order_id: order.id,
      total_amount: effectiveTotalAmount,
      advance_paid: parsedInputPayment,
      balance_due: Math.max(0, effectiveTotalAmount - parsedInputPayment),
      payment_date: paymentDate || new Date().toISOString().split('T')[0],
      payment_mode: paymentMode,
      notes: paymentNotes,
      created_by: currentUser.id,
      created_at: existingPayment?.created_at || new Date().toISOString(),
    };

    onAddPayment(paymentRecord);
    addToast('Payment record updated and secured inside Firestore successfully!', 'success');
  };

  const isAdmin = isAdminRole(currentUser.role);
  const isManager = currentUser.role === 'manager';
  const canManageQC = isAdmin || isManager || currentUser.role === 'qc_staff';

  const stages: OrderStage[] = [
    'Pending',
    'Designing',
    'Wood Procurement',
    'Making Started',
    'CNC Wood Carving',
    'Assembly',
    'QC 1',
    'Making Completed',
    'Polish',
    'QC 2',
    'Delivery',
  ];

  const getStageIndex = (status: string) => {
    const norm = normalizeStage(status);
    if (norm === 'Ready to Dispatch' || norm === 'Ready To Dispatch' || norm === 'Dispatched' || norm === 'Delivery') {
      return 10;
    }
    const idx = stages.indexOf(norm);
    return idx !== -1 ? idx : 0;
  };

  const normalizedStatus = normalizeStage(order.current_status);
  const currentStageIndex = getStageIndex(order.current_status);

  // Debouncing lock to prevent accidental double-clicks from skipping stages
  const [isAdvancing, setIsAdvancing] = React.useState(false);

  // Dispatch Modal state
  const [showDispatchModal, setShowDispatchModal] = React.useState(false);
  const [dispatchForm, setDispatchForm] = React.useState({
    dispatchDate: order.dispatchDate || order.delivery_date || new Date().toISOString().split('T')[0],
    deliveryPersonName: order.deliveryPersonName || '',
    deliveryPersonContact: order.deliveryPersonContact || '',
    vehicleNumber: order.vehicleNumber || '',
    dispatchNotes: order.dispatchNotes || '',
  });

  // Administrative transition actions
  const triggerTransition = (nextStage: OrderStage, notesText = '', qcPassedValue: boolean | null = null) => {
    if (isAdvancing) return;

    if (nextStage === 'Making Started') {
      const isApproved = order.wood_schedule_status === 'Approved' || order.wood_schedule?.status === 'Approved';
      if (!isApproved) {
        alert('Cannot move order to "Making Started". Admin approval for the Wood Schedule is required first.');
        return;
      }
    }

    setIsAdvancing(true);
    setTimeout(() => setIsAdvancing(false), 1000);

    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: nextStage,
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: new Date().toISOString(),
      note: notesText || `Order transitioned forward to ${nextStage}.`,
      qc_passed: qcPassedValue,
    };

    const updatedOrder: Order = {
      ...order,
      current_status: nextStage,
      stage: nextStage,
      // If going backwards, we mark delayed if QC failed
      is_delayed: qcPassedValue === false ? true : order.is_delayed,
      updated_at: new Date().toISOString(),
    };

    onUpdateOrder(updatedOrder, log);
  };

  const handleConfirmDispatch = () => {
    if (isAdvancing) return;
    setIsAdvancing(true);
    setTimeout(() => setIsAdvancing(false), 1000);

    const updatedOrder: Order = {
      ...order,
      current_status: 'Dispatched',
      dispatchDate: dispatchForm.dispatchDate || new Date().toISOString().split('T')[0],
      dispatchedAt: new Date().toISOString(),
      dispatchedBy: currentUser.name || currentUser.id,
      dispatchNotes: dispatchForm.dispatchNotes,
      deliveryPersonName: dispatchForm.deliveryPersonName,
      deliveryPersonContact: dispatchForm.deliveryPersonContact,
      vehicleNumber: dispatchForm.vehicleNumber,
      updated_at: new Date().toISOString(),
    };

    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: 'Dispatched',
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: new Date().toISOString(),
      note: `Order physically dispatched from workshop. Driver: ${dispatchForm.deliveryPersonName || 'N/A'}, Vehicle: ${dispatchForm.vehicleNumber || 'N/A'}. ${dispatchForm.dispatchNotes}`,
      qc_passed: true,
    };

    onUpdateOrder(updatedOrder, log);
    setShowDispatchModal(false);
  };

  // QC Checkbox States
  const [qc1Measurements, setQc1Measurements] = React.useState(
    !!order.qc_1_measurements_verified || !!order.wood_schedule?.qc_check_1_details?.measurement
  );
  const [qc1Finish, setQc1Finish] = React.useState(
    !!order.qc_1_finish_verified || !!order.wood_schedule?.qc_check_1_details?.finishing
  );
  const [qc1Buffer, setQc1Buffer] = React.useState(
    !!order.qc_1_buffer_verified || !!order.wood_schedule?.qc_check_1_details?.buffer
  );

  const [qc2Polish, setQc2Polish] = React.useState(!!order.qc_2_polish_quality_verified);
  const [qc2Surface, setQc2Surface] = React.useState(!!order.qc_2_surface_finish_approved);
  const [qc2Final, setQc2Final] = React.useState(!!order.qc_2_final_product_approved);

  // Sync state when order prop changes
  React.useEffect(() => {
    setQc1Measurements(!!order.qc_1_measurements_verified || !!order.wood_schedule?.qc_check_1_details?.measurement);
    setQc1Finish(!!order.qc_1_finish_verified || !!order.wood_schedule?.qc_check_1_details?.finishing);
    setQc1Buffer(!!order.qc_1_buffer_verified || !!order.wood_schedule?.qc_check_1_details?.buffer);
    setQc2Polish(!!order.qc_2_polish_quality_verified);
    setQc2Surface(!!order.qc_2_surface_finish_approved);
    setQc2Final(!!order.qc_2_final_product_approved);
  }, [
    order.qc_1_measurements_verified,
    order.qc_1_finish_verified,
    order.qc_1_buffer_verified,
    order.wood_schedule?.qc_check_1_details,
    order.qc_2_polish_quality_verified,
    order.qc_2_surface_finish_approved,
    order.qc_2_final_product_approved,
  ]);

  // Stage Specific Action Handlers
  const handleMoveToDesigning = () => {
    triggerTransition('Designing', 'Order moved from Pending to Designing.');
  };

  const handleFinalizeDesign = () => {
    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: 'Wood Procurement',
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: new Date().toISOString(),
      note: 'Design specifications finalized. Order moved to Wood Procurement. Wood Schedule status set to Pending.',
    };
    const updatedOrder: Order = {
      ...order,
      current_status: 'Wood Procurement',
      wood_schedule_status: 'Pending',
      wood_schedule: order.wood_schedule
        ? { ...order.wood_schedule, status: 'Pending' }
        : undefined,
      updated_at: new Date().toISOString(),
    };
    onUpdateOrder(updatedOrder, log);
  };

  const handleApproveWoodSchedule = () => {
    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: 'Making Started',
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: new Date().toISOString(),
      note: 'Admin approved Wood Schedule. Wood Procurement completed. Order automatically advanced to Making Started.',
    };
    const updatedOrder: Order = {
      ...order,
      wood_schedule_status: 'Approved',
      wood_schedule: order.wood_schedule
        ? { ...order.wood_schedule, status: 'Approved' }
        : undefined,
      current_status: 'Making Started',
      carpenter_sub_status: 'under_carpentry',
      updated_at: new Date().toISOString(),
    };
    onUpdateOrder(updatedOrder, log);
  };

  const handleRejectWoodSchedule = () => {
    const note = prompt('Enter reason for rejecting Wood Sheet (optional):', 'Wood schedule requires revision.');
    if (note === null) return;
    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: 'Wood Procurement',
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: new Date().toISOString(),
      note: note ? `Admin rejected Wood Schedule: ${note}` : 'Admin rejected Wood Schedule.',
    };
    const updatedOrder: Order = {
      ...order,
      wood_schedule_status: 'Rejected',
      wood_schedule: order.wood_schedule
        ? { ...order.wood_schedule, status: 'Rejected' }
        : undefined,
      wood_rejection_note: note || undefined,
      current_status: 'Wood Procurement',
      updated_at: new Date().toISOString(),
    };
    onUpdateOrder(updatedOrder, log);
  };

  const handleCompleteCarpentry = () => {
    if (order.requires_cnc) {
      triggerTransition('CNC Wood Carving', 'Carpentry completed. Order moved to CNC Wood Carving.');
    } else {
      triggerTransition('Assembly', 'Carpentry completed. Order moved to Assembly.');
    }
  };

  const handlePassQC1 = () => {
    const updatedWoodSchedule = order.wood_schedule
      ? {
          ...order.wood_schedule,
          qc_check_1_details: {
            measurement: true,
            finishing: true,
            buffer: true,
          },
        }
      : undefined;

    const updatedOrder: Order = {
      ...order,
      qc_1_measurements_verified: true,
      qc_1_finish_verified: true,
      qc_1_buffer_verified: true,
      qc_1_status: 'passed',
      carpenter_sub_status: 'completed',
      wood_schedule: updatedWoodSchedule,
      last_qc_failure: order.last_qc_failure?.stage === 'QC 1' ? { ...order.last_qc_failure, resolved: true } : order.last_qc_failure,
      current_status: 'Making Completed',
      stage: 'Making Completed',
      completion_popup_acknowledged: false,
      completionPopupShown: false,
      updated_at: new Date().toISOString(),
    };
    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: 'Making Completed',
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: new Date().toISOString(),
      note: 'QC 1 passed: Measurements, Finish, and Buffer verified. Production advanced to Making Completed.',
      qc_passed: true,
    };
    onUpdateOrder(updatedOrder, log);
    addToast('QC 1 verified & saved! Production advanced to Making Completed.');
  };

  const handleMoveToPolish = () => {
    triggerTransition('Polish', 'Carpentry completed and verified. Order moved to Polish stage.');
  };

  const handleCompletePolish = () => {
    triggerTransition('QC 2', 'Polish completed. Order moved to QC 2.');
  };

  const handlePassQC2 = () => {
    const updatedOrder: Order = {
      ...order,
      qc_2_polish_quality_verified: true,
      qc_2_surface_finish_approved: true,
      qc_2_final_product_approved: true,
      qc_2_status: 'passed',
      last_qc_failure: order.last_qc_failure?.stage === 'QC 2' ? { ...order.last_qc_failure, resolved: true } : order.last_qc_failure,
      current_status: 'Delivery',
      stage: 'Delivery',
      updated_at: new Date().toISOString(),
    };
    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: 'Delivery',
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: new Date().toISOString(),
      note: 'QC 2 passed: Polish Quality, Surface Finish, and Final Product approved. Order moved to Delivery stage.',
      qc_passed: true,
    };
    onUpdateOrder(updatedOrder, log);
    addToast('QC 2 verified & approved! Order moved to Delivery.');
  };

  const handleAdminStepAction = (actionType: 'forward' | 'fail_qc_1' | 'fail_qc_2') => {
    if (isAdvancing) return;
    if (actionType === 'forward') {
      const nextIdx = currentStageIndex + 1;
      if (nextIdx < stages.length) {
        const nextStage = stages[nextIdx];
        if (nextStage === 'Dispatched' || nextStage === 'Delivery') {
          setShowDispatchModal(true);
        } else {
          triggerTransition(nextStage, `Admin advanced order to "${nextStage}".`);
        }
      }
    } else if (actionType === 'fail_qc_1') {
      setQcFailLogStage('Assembly');
      setShowQcFailModal(true);
    } else if (actionType === 'fail_qc_2') {
      setQcFailLogStage('Polish');
      setShowQcFailModal(true);
    }
  };

  const submitQcFailure = () => {
    const isQc1 = normalizedStatus === 'QC 1' || normalizedStatus === 'QC Check 1' || qcFailLogStage === 'Assembly' || qcFailLogStage === 'Making Started';
    const failedStageName = isQc1 ? 'QC 1' : 'QC 2';
    const revertTargetStage: OrderStage = isQc1 ? 'Assembly' : 'Polish';

    const failTimestamp = new Date().toISOString();
    const inspectorName = currentUser.name || (isAdmin ? 'Admin' : 'Manager');

    const failureInfo: QCFailureInfo = {
      stage: failedStageName,
      failed_by: inspectorName,
      failed_at: failTimestamp,
      notes: qcFailNote.trim(),
      acknowledged: false,
      resolved: false,
    };

    const log: StatusLog = {
      id: 'log_' + generateUUID().split('-')[0],
      order_id: order.id,
      stage: revertTargetStage,
      changed_by: currentUser.id,
      changed_by_name: currentUser.name,
      changed_by_role: currentUser.role,
      timestamp: failTimestamp,
      note: qcFailNote.trim() ? `QC Audit Failed (${failedStageName}): ${qcFailNote.trim()}` : `QC Audit Failed (${failedStageName})`,
      qc_passed: false,
    };

    const updatedWoodSchedule = isQc1 && order.wood_schedule
      ? {
          ...order.wood_schedule,
          qc_check_1_details: {
            measurement: false,
            finishing: false,
            buffer: false,
          },
        }
      : order.wood_schedule;

    const updatedOrder: Order = {
      ...order,
      current_status: revertTargetStage,
      stage: revertTargetStage,
      wood_schedule: updatedWoodSchedule,
      is_delayed: true,
      last_qc_failure: failureInfo,
      ...(isQc1 ? {
        qc_1_measurements_verified: false,
        qc_1_finish_verified: false,
        qc_1_buffer_verified: false,
        qc_1_status: 'failed',
        qc_1_fail_notes: qcFailNote.trim(),
        qc_1_failed_at: failTimestamp,
        qc_1_failed_by: inspectorName,
      } : {
        qc_2_polish_quality_verified: false,
        qc_2_surface_finish_approved: false,
        qc_2_final_product_approved: false,
        qc_2_status: 'failed',
        qc_2_fail_notes: qcFailNote.trim(),
        qc_2_failed_at: failTimestamp,
        qc_2_failed_by: inspectorName,
      }),
      updated_at: failTimestamp,
    };

    setShowQcFailModal(false);
    onUpdateOrder(updatedOrder, log);
    setQcFailNote('');
    if (isQc1) {
      setQc1Measurements(false);
      setQc1Finish(false);
      setQc1Buffer(false);
    }
    addToast(isQc1 ? 'QC 1 marked failed. Order reverted to Assembly.' : 'QC 2 marked failed. Order reverted to Polish.');
  };

  const handleAddImage = () => {
    if (!newImgUrl.trim() || !newImgUrl.startsWith('http')) {
      alert('Please provide a valid HTTP url representation for mock photo upload.');
      return;
    }
    const updatedOrder: Order = {
      ...order,
      images: [
        ...order.images,
        {
          id: 'img_' + generateUUID().split('-')[0],
          url: newImgUrl,
          type: imgType,
          uploaded_at: new Date().toISOString(),
          uploaded_by: currentUser.name,
        }
      ],
      updated_at: new Date().toISOString(),
    };
    onUpdateOrder(updatedOrder);
    setNewImgUrl('');
    setShowImgModal(false);
    alert('Progress photo appended successfully!');
  };

  const handleToggleDelayed = () => {
    const updated: Order = {
      ...order,
      is_delayed: !order.is_delayed,
      updated_at: new Date().toISOString(),
    };
    onUpdateOrder(updated);
  };

  return (
    <div className="space-y-6">
      {/* Scrollable Back Navigation Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <button
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-xs font-bold text-stone-500 hover:text-stone-800 transition"
        >
          <ChevronLeft size={16} /> Back to Listings
        </button>

        <div className="flex gap-2">
          {isAdmin && (
            <>
              <button
                onClick={handleToggleDelayed}
                className={`text-[10px] uppercase font-mono font-black border tracking-wider px-2.5 py-1.5 rounded-lg shadow-xs transition ${
                  order.is_delayed
                    ? 'bg-rose-50 border-rose-300 text-rose-700 hover:bg-rose-100'
                    : 'bg-white border-stone-200 text-stone-600 hover:bg-stone-50'
                }`}
              >
                ⚠ Flag {order.is_delayed ? 'Urgent Safe' : 'Overdue Delayed'}
              </button>
              <button
                onClick={() => alert('Administrative fast-edit features are ready in Stage Progress.')}
                className="inline-flex items-center gap-1.5 bg-white border border-stone-250 hover:bg-stone-50 text-stone-700 font-bold px-3 py-1.5 rounded-xl text-xs shadow-xs transition"
              >
                <Edit size={12} /> Edit Specifications
              </button>
            </>
          )}
        </div>
      </div>

      {/* Main Order Title bar detail */}
      <div className="bg-[#fcfcfb] border border-stone-200 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 shadow-xs">
        <div className="space-y-1 min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="text-xl md:text-2xl font-black font-display text-stone-900 tracking-tight">{order.article_no}</h1>
            <span
              className={`px-3 py-0.5 text-[10px] uppercase font-mono font-black border rounded-md ${
                normalizedStatus === 'Ready to Dispatch' || normalizedStatus === 'Ready To Dispatch' || normalizedStatus === 'Delivery'
                  ? 'bg-green-150 text-green-800 border-green-300'
                  : normalizedStatus === 'Dispatched'
                  ? 'bg-emerald-100 text-emerald-850 border-emerald-300'
                  : 'bg-amber-100 text-[#593622] border-amber-300 animate-pulse'
              }`}
            >
              {normalizedStatus === 'Ready to Dispatch' || normalizedStatus === 'Ready To Dispatch' || normalizedStatus === 'Delivery'
                ? 'Ready'
                : normalizedStatus === 'Dispatched'
                ? 'Dispatched'
                : 'In Production'}
            </span>
          </div>
          <p className="text-stone-500 text-xs">
            Customer: <strong>{cust?.name || 'Walk-In'}</strong> ({cust?.phone || 'No Phone'}) | Assigned Carpenter:{' '}
            <strong>{carpenter?.name || 'Unassigned'}</strong>
            {order.parent_order_id && (
              <span> | Parent Order Ref: <strong className="font-mono text-[#593622]">{order.parent_order_id}</strong></span>
            )}
          </p>
        </div>

        {/* Quotation / Invoice quick-access component in header */}
        <OrderQuotationAccess
          order={order}
          orders={orders}
          customers={customers}
          crmCustomers={crmCustomers}
          crmQuotations={crmQuotations}
          crmPayments={crmPayments}
          payments={payments}
          currentUser={currentUser}
          onNavigateToCRMQuotation={onNavigateToCRMQuotation}
        />

        {/* Dense visual dates metadata row */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 bg-white p-3 rounded-xl border border-stone-150 font-sans text-xs shrink-0">
          <div>
            <span className="text-[10px] text-stone-400 font-bold block uppercase">Order Date</span>
            <strong className="text-stone-850 mt-0.5 block">{formatToDDMMYYYY(order.order_date)}</strong>
          </div>
          <div>
            <span className="text-[10px] text-stone-400 font-bold block uppercase">Delivery Target</span>
            <strong className="text-stone-850 mt-0.5 block font-mono text-[11px] font-black">{formatToDDMMYYYY(order.delivery_date)}</strong>
          </div>
          <div>
            <span className="text-[10px] text-stone-400 font-bold block uppercase">Priority</span>
            <span className={`font-black text-[10px] block mt-0.5 uppercase ${order.priority === 'urgent' ? 'text-rose-600 animate-pulse' : 'text-stone-600'}`}>
              {order.priority}
            </span>
          </div>
          <div>
            <span className="text-[10px] text-stone-400 font-bold block uppercase">Created By</span>
            <strong className="text-stone-850 mt-0.5 block truncate">{adminAuthor?.name || 'Administrator'}</strong>
          </div>
        </div>
      </div>

      {/* Tabs navigation list for Admin */}
      {isAdmin && (
        <div className="flex border-b border-stone-200 gap-1 mt-2">
          <button
            onClick={() => setActiveTab('details')}
            className={`px-5 py-2.5 text-xs uppercase tracking-wider font-bold border-b-2 transition duration-200 cursor-pointer ${
              activeTab === 'details'
                ? 'border-[#593622] text-[#593622]'
                : 'border-transparent text-stone-400 hover:text-[#593622]'
            }`}
          >
            📋 Production Pipeline & Specs
          </button>
          <button
            onClick={() => setActiveTab('payments')}
            className={`px-5 py-2.5 text-xs uppercase tracking-wider font-bold border-b-2 transition duration-200 cursor-pointer ${
              activeTab === 'payments'
                ? 'border-[#593622] text-[#593622]'
                : 'border-transparent text-stone-400 hover:text-[#593622]'
            }`}
          >
            💰 Payments Ledger (Admin Only)
          </button>
        </div>
      )}

      {/* Grid segments: 7 core sections */}
      {(!isAdmin || activeTab === 'details') ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start" style={{ contentVisibility: 'auto' }}>
        
        {/* Left column info panels */}
        <div className="lg:col-span-8 space-y-6">
          
          {/* SECTION 1: STAGE PROGRESS STEPPER CARD */}
          <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-5">
            <div className="pb-3 border-b border-stone-100">
              <h2 className="text-sm font-bold uppercase tracking-wider text-stone-500">Section 1: Production Pipeline</h2>
              <p className="text-[11px] text-stone-400 mt-0.5">Physical item progression updates through workshop verification gates</p>
            </div>

            {/* Stepper with current position */}
            <div className="w-full py-1">
              {/* Mobile View: Vertical Timeline */}
              <div className="md:hidden space-y-3.5 relative pl-1.5 py-1">
                {stages.map((stg, i) => {
                  const isDispatched = normalizedStatus === 'Dispatched';
                  const isQc1Failed = stg === 'QC 1' && order.qc_1_status === 'failed';
                  const isQc2Failed = stg === 'QC 2' && order.qc_2_status === 'failed';
                  const isFailed = (isQc1Failed || isQc2Failed) && !isDispatched && i >= currentStageIndex;
                  const passed = isDispatched || (i < currentStageIndex && !isFailed);
                  const active = !isDispatched && i === currentStageIndex;
                  return (
                    <div key={stg} className="flex items-center gap-4 relative">
                      {i < stages.length - 1 && (
                        <div className={`absolute left-[13px] top-[28px] w-0.5 h-[18px] ${passed ? 'bg-green-600' : 'bg-stone-200'}`} />
                      )}
                      <motion.div
                        initial={active ? { scale: 0.82 } : { scale: 1 }}
                        animate={active ? { scale: [1, 1.08, 1], y: [0, -2, 0] } : { scale: 1, y: 0 }}
                        transition={active ? { type: "tween", duration: 1.5, ease: "easeInOut", repeat: Infinity } : { type: "tween", duration: 0.2 }}
                        className={`h-7 w-7 rounded-full flex items-center justify-center shrink-0 z-10 text-[10px] font-mono font-bold transition ${
                          active
                            ? 'bg-[#593622] text-amber-300 border-amber-500 shadow-md ring-4 ring-amber-500/10'
                            : isFailed
                            ? 'bg-rose-50 text-rose-700 border-rose-500 shadow-xs ring-2 ring-rose-400/20'
                            : passed
                            ? 'bg-green-600 text-white border-green-700'
                            : 'bg-white text-stone-400 border-stone-200'
                        }`}
                      >
                        {isFailed ? (
                          <span className="text-rose-600 font-bold">✕</span>
                        ) : passed ? (
                          <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ delay: 0.1 }}>✓</motion.span>
                        ) : i + 1}
                      </motion.div>
                      <div className="flex-1">
                        <span className={`text-[11px] font-semibold ${active ? 'text-stone-900 font-bold' : isFailed ? 'text-rose-700 font-bold' : 'text-stone-500'}`}>
                          {stg}
                        </span>
                        {active && (
                          <motion.span 
                            initial={{ opacity: 0, x: -5 }} 
                            animate={{ opacity: 1, x: 0 }} 
                            className="text-[9px] text-[#593622] font-black uppercase tracking-wider block leading-none mt-1"
                          >
                            Current Stage
                          </motion.span>
                        )}
                        {isFailed && (
                          <span className="text-[9px] text-rose-600 font-bold uppercase tracking-wider block leading-none mt-1">
                            Audit Failed (Reverted)
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop View: Horizontal Stepper */}
              <div className="hidden md:block overflow-x-auto no-scrollbar w-full py-1">
                <div className="relative flex justify-between min-w-[940px] font-mono text-[10px] font-bold text-stone-400 py-2 px-3">
                  <div className="absolute top-6 left-6 right-6 h-0.5 bg-stone-100 -translate-y-1/2" />
                  {stages.map((stg, i) => {
                    const isDispatched = normalizedStatus === 'Dispatched';
                    const isQc1Failed = stg === 'QC 1' && order.qc_1_status === 'failed';
                    const isQc2Failed = stg === 'QC 2' && order.qc_2_status === 'failed';
                    const isFailed = (isQc1Failed || isQc2Failed) && !isDispatched && i >= currentStageIndex;
                    const passed = isDispatched || (i < currentStageIndex && !isFailed);
                    const active = !isDispatched && i === currentStageIndex;
                    return (
                      <div key={stg} className="relative z-10 flex flex-col items-center shrink-0 w-[78px]">
                        <motion.div
                          initial={active ? { scale: 0.75, y: 4 } : { scale: 1, y: 0 }}
                          animate={active ? { scale: [1, 1.08, 1], y: [0, -3, 0] } : { scale: 1, y: 0 }}
                          transition={active ? { type: "tween", ease: "easeInOut", duration: 1.5, repeat: Infinity } : { type: "spring", stiffness: 220, damping: 15 }}
                          className={`h-7 w-7 rounded-full flex items-center justify-center border transition ${
                            active
                              ? 'bg-[#593622] text-amber-300 border-amber-500 shadow-md ring-4 ring-amber-500/10'
                              : isFailed
                              ? 'bg-rose-50 text-rose-700 border-rose-500 shadow-xs ring-2 ring-rose-400/20'
                              : passed
                              ? 'bg-green-600 text-white border-green-700'
                              : 'bg-white text-stone-400 border-stone-200'
                          }`}
                        >
                          {isFailed ? (
                            <span className="text-rose-600 font-bold">✕</span>
                          ) : passed ? (
                            <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }}>✓</motion.span>
                          ) : (
                            i + 1
                          )}
                        </motion.div>
                        <span className={`text-[9px] font-sans text-center mt-2 block leading-tight w-full ${active ? 'text-stone-900 font-extrabold' : isFailed ? 'text-rose-700 font-bold' : 'text-stone-400'}`}>
                          {stg}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Stage description + admin control layout */}
            <motion.div
              key={order.current_status}
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, ease: "easeOut" }}
              className="bg-stone-50 p-4 rounded-xl border border-stone-150 space-y-3.5 text-xs leading-relaxed"
            >
              <div className="flex justify-between items-center flex-wrap gap-2">
                <div>
                  <span className="text-[10px] font-bold text-[#593622] uppercase tracking-wider">Current Active Gate</span>
                  <p className="text-stone-850 font-bold font-sans text-sm mt-0.5">
                    {normalizedStatus}
                  </p>
                </div>
                <div className="font-mono text-stone-500 text-[11px] font-bold bg-stone-100 px-2.5 py-1 rounded-lg border border-stone-200">
                  Stage tracking: {normalizedStatus === 'Dispatched' ? 11 : currentStageIndex} of 11 stages completed
                </div>
              </div>

              <div className="text-stone-600 text-[11px] space-y-2">
                {normalizedStatus === 'Pending' && <p>Order has just been created. No department has received it yet.</p>}
                {normalizedStatus === 'Designing' && <p>Drafting blueprints, measurements, reference drawings, and catalogue selections.</p>}
                {normalizedStatus === 'Wood Procurement' && <p>Raw timber calculation and component wood schedule preparation.</p>}
                {normalizedStatus === 'Making Started' && <p>Carpentry manufacturing and framework assembly in progress.</p>}
                {normalizedStatus === 'CNC Wood Carving' && <p>Computer numerical control routing and decorative wood carving in progress.</p>}
                {normalizedStatus === 'Assembly' && <p>Woodwork components and carved elements assembly in progress.</p>}
                {normalizedStatus === 'QC 1' && <p>First Quality Check (Carpentry & Assembly Audit) before polishing.</p>}
                {normalizedStatus === 'Making Completed' && <p>Carpentry & assembly work fully finished, sanded, and ready for polishing.</p>}
                {normalizedStatus === 'Polish' && <p>Surface polishing, staining, and protective lacquer coating in progress.</p>}
                {normalizedStatus === 'QC 2' && <p>Final Quality Check (Polish & Finish Inspection) before dispatch.</p>}
                {(normalizedStatus === 'Ready To Dispatch' || normalizedStatus === 'Ready to Dispatch' || normalizedStatus === 'Delivery') && <p>Product packaging complete and placed in dispatch bay.</p>}
                {normalizedStatus === 'Dispatched' && <p>Product has been physically dispatched from workshop to customer.</p>}
              </div>

              {/* STAGE SPECIFIC ACTION CONTROLS */}
              {normalizedStatus !== 'Dispatched' ? (
                <div className="pt-3 border-t border-stone-200/80 space-y-3">
                  {/* STAGE 1: PENDING */}
                  {normalizedStatus === 'Pending' && (isAdmin || isManager) && (
                    <div className="flex items-center justify-between bg-stone-100 p-3 rounded-xl border border-stone-200">
                      <span className="text-stone-700 font-semibold text-xs">Ready to begin design phase?</span>
                      <button
                        disabled={isAdvancing}
                        onClick={handleMoveToDesigning}
                        className="bg-[#593622] hover:bg-[#402414] text-white px-3.5 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer"
                      >
                        <CheckCircle2 size={13} /> Move to Designing
                      </button>
                    </div>
                  )}

                  {/* STAGE 2: DESIGNING */}
                  {normalizedStatus === 'Designing' && (isAdmin || isManager) && (
                    <div className="flex items-center justify-between bg-stone-100 p-3 rounded-xl border border-stone-200">
                      <span className="text-stone-700 font-semibold text-xs">Finalize design blueprints & measurements</span>
                      <button
                        disabled={isAdvancing}
                        onClick={handleFinalizeDesign}
                        className="bg-[#593622] hover:bg-[#402414] text-white px-3.5 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer"
                      >
                        <CheckCircle2 size={13} /> Finalize Design
                      </button>
                    </div>
                  )}

                  {/* STAGE 3: WOOD PROCUREMENT */}
                  {normalizedStatus === 'Wood Procurement' && (
                    <div className="space-y-2 bg-amber-50/60 p-3 rounded-xl border border-amber-200">
                      {order.wood_schedule_status === 'Pending' || order.wood_schedule_status === 'Pending Review' || (!order.wood_schedule_status && order.wood_schedule) ? (
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 text-amber-900 font-bold text-xs">
                            <Clock size={15} className="text-amber-700" />
                            <span>Wood Sheet Submitted - Awaiting Admin Approval</span>
                          </div>
                          {(isAdmin || isManager) && (
                            <div className="flex gap-2 pt-1">
                              <button
                                disabled={isAdvancing}
                                onClick={handleApproveWoodSchedule}
                                className="bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1 cursor-pointer"
                              >
                                <CheckCircle2 size={13} /> Approve Wood Sheet
                              </button>
                              <button
                                disabled={isAdvancing}
                                onClick={handleRejectWoodSchedule}
                                className="bg-rose-600 hover:bg-rose-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1 cursor-pointer"
                              >
                                Reject Wood Sheet
                              </button>
                            </div>
                          )}
                        </div>
                      ) : order.wood_schedule_status === 'Rejected' ? (
                        <div className="text-rose-900 text-xs space-y-1">
                          <strong className="block font-bold">⚠️ Wood Sheet Rejected: {order.wood_rejection_note}</strong>
                          <p className="text-stone-600 text-[11px]">Please edit the Wood Schedule table below and resubmit.</p>
                        </div>
                      ) : (
                        <div className="text-stone-700 text-xs">
                          <span>Fill out the Wood Schedule calculation table below and click Submit Wood Schedule.</span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* STAGE 4: MAKING STARTED */}
                  {normalizedStatus === 'Making Started' && (
                    <div className="flex items-center justify-between bg-stone-100 p-3 rounded-xl border border-stone-200">
                      <div>
                        <span className="text-stone-800 font-bold text-xs block">Carpentry framework assembly underway</span>
                        <span className="text-[11px] text-stone-500">
                          {order.requires_cnc ? 'Next stage: CNC Wood Carving' : 'Next stage: Assembly'}
                        </span>
                      </div>
                      <button
                        disabled={isAdvancing}
                        onClick={handleCompleteCarpentry}
                        className="bg-[#593622] hover:bg-[#402414] text-white px-3.5 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer"
                      >
                        <CheckCircle2 size={13} /> {order.requires_cnc ? 'Complete Carpentry → CNC' : 'Complete Carpentry → Assembly'}
                      </button>
                    </div>
                  )}

                  {/* STAGE 5: CNC WOOD CARVING */}
                  {normalizedStatus === 'CNC Wood Carving' && (
                    <div className="bg-cyan-50/80 p-3.5 rounded-xl border border-cyan-300 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-xs text-cyan-950 uppercase tracking-wide flex items-center gap-1.5">
                          <Cpu size={14} className="text-cyan-800" />
                          CNC Wood Carving in Progress
                        </span>
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-cyan-200 text-cyan-900">
                          {order.cnc_status === 'in_progress' ? 'CNC working ⚙' : 'Queued for Carving'}
                        </span>
                      </div>
                      <p className="text-xs text-stone-600">
                        Order is active in the CNC Workshop. CNC Manager or Admin can record machine details and advance order to Assembly.
                      </p>
                      <div className="flex gap-2 pt-1">
                        <button
                          disabled={isAdvancing}
                          onClick={() => triggerTransition('Assembly', 'CNC Wood Carving completed. Order moved to Assembly.')}
                          className="bg-cyan-800 hover:bg-cyan-900 text-white px-3.5 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer"
                        >
                          <CheckCircle2 size={13} /> Complete CNC Carving → Assembly
                        </button>
                      </div>
                    </div>
                  )}

                  {/* STAGE 6: ASSEMBLY */}
                  {normalizedStatus === 'Assembly' && (
                    <div className="bg-amber-50/70 p-4 rounded-xl border border-amber-300 space-y-3">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <div className="flex items-center gap-2">
                          <Hammer size={16} className="text-[#593622]" />
                          <span className="font-bold text-sm text-[#593622]">Assembly</span>
                        </div>
                        <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-amber-200/80 text-amber-900">
                          Stage 6 of 11 • Active
                        </span>
                      </div>

                      {order.last_qc_failure?.stage === 'QC 1' && !order.last_qc_failure?.resolved && (
                        <div className="bg-rose-50 border border-rose-200 text-rose-800 p-2.5 rounded-lg text-xs space-y-1">
                          <div className="flex items-center gap-1.5 font-bold">
                            <AlertCircle size={14} className="text-rose-600" />
                            <span>QC 1 Reinspection Required</span>
                          </div>
                          <p className="text-[11px] text-rose-700">
                            Order was returned from QC 1 by {order.last_qc_failure.failed_by}
                            {order.last_qc_failure.notes ? `: "${order.last_qc_failure.notes}"` : '.'}
                          </p>
                        </div>
                      )}

                      <p className="text-xs text-stone-600">
                        Assembly of woodwork and carved components underway. Once assembly is finalized, mark as completed to send to QC 1.
                      </p>

                      <div className="pt-1">
                        <button
                          disabled={isAdvancing}
                          onClick={() => {
                            setQc1Measurements(false);
                            setQc1Finish(false);
                            setQc1Buffer(false);
                            triggerTransition('QC 1', 'Assembly completed. Order moved to QC 1.');
                          }}
                          className="bg-[#593622] hover:bg-[#402414] text-white px-4 py-2 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-2 cursor-pointer"
                        >
                          <CheckCircle2 size={14} /> Mark Assembly as Completed
                        </button>
                      </div>
                    </div>
                  )}

                  {/* STAGE 7: QC 1 */}
                  {normalizedStatus === 'QC 1' && (
                    <div className="bg-amber-50/80 p-3.5 rounded-xl border border-amber-300 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-xs text-amber-950 uppercase tracking-wide block">
                          QC Check 1 (Carpentry & Assembly Audit)
                        </span>
                        {order.qc_1_status === 'failed' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-200">
                            Previous Audit Failed
                          </span>
                        )}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs text-stone-800">
                        <label className="flex items-center gap-2 bg-white p-2 rounded-lg border border-stone-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={qc1Measurements}
                            onChange={(e) => setQc1Measurements(e.target.checked)}
                            className="rounded text-amber-700 focus:ring-amber-500 h-4 w-4"
                          />
                          <span className="font-semibold">Measurements Verified</span>
                        </label>
                        <label className="flex items-center gap-2 bg-white p-2 rounded-lg border border-stone-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={qc1Finish}
                            onChange={(e) => setQc1Finish(e.target.checked)}
                            className="rounded text-amber-700 focus:ring-amber-500 h-4 w-4"
                          />
                          <span className="font-semibold">Finish Verified</span>
                        </label>
                        <label className="flex items-center gap-2 bg-white p-2 rounded-lg border border-stone-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={qc1Buffer}
                            onChange={(e) => setQc1Buffer(e.target.checked)}
                            className="rounded text-amber-700 focus:ring-amber-500 h-4 w-4"
                          />
                          <span className="font-semibold">Buffer Verified</span>
                        </label>
                      </div>
                      <div className="flex gap-2 pt-1">
                        <button
                          disabled={isAdvancing || !(qc1Measurements && qc1Finish && qc1Buffer)}
                          onClick={handlePassQC1}
                          className={`px-3.5 py-1.5 rounded-lg text-xs font-bold text-white transition flex items-center gap-1.5 ${
                            qc1Measurements && qc1Finish && qc1Buffer
                              ? 'bg-green-600 hover:bg-green-700 cursor-pointer shadow-xs'
                              : 'bg-stone-300 cursor-not-allowed opacity-70'
                          }`}
                        >
                          <CheckCircle2 size={13} /> Save QC 1
                        </button>
                        {canManageQC && (
                          <button
                            disabled={isAdvancing}
                            onClick={() => handleAdminStepAction('fail_qc_1')}
                            className="bg-rose-600 hover:bg-rose-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition shadow-xs cursor-pointer"
                          >
                            Fail QC 1 (Revert)
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* STAGE 8: MAKING COMPLETED */}
                  {normalizedStatus === 'Making Completed' && (
                    <div className="bg-emerald-50 p-3.5 rounded-xl border border-emerald-200 space-y-2">
                      <div className="flex items-center gap-2 text-emerald-900 font-bold text-xs">
                        <CheckCircle2 size={16} className="text-emerald-600" />
                        <span>✔ Carpentry & Assembly Completed Successfully</span>
                      </div>
                      <button
                        disabled={isAdvancing}
                        onClick={handleMoveToPolish}
                        className="bg-[#593622] hover:bg-[#402414] text-white px-3.5 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer mt-1"
                      >
                        <CheckCircle2 size={13} /> Carpentry Done - Move to Polish
                      </button>
                    </div>
                  )}

                  {/* STAGE 9: POLISH */}
                  {normalizedStatus === 'Polish' && (
                    <div className="flex items-center justify-between bg-stone-100 p-3 rounded-xl border border-stone-200">
                      <span className="text-stone-700 font-semibold text-xs">Polishing, staining & protective sealer coat</span>
                      <button
                        disabled={isAdvancing}
                        onClick={handleCompletePolish}
                        className="bg-[#593622] hover:bg-[#402414] text-white px-3.5 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer"
                      >
                        <CheckCircle2 size={13} /> Complete Polish
                      </button>
                    </div>
                  )}

                  {/* STAGE 10: QC 2 */}
                  {normalizedStatus === 'QC 2' && (
                    <div className="bg-amber-50/80 p-3.5 rounded-xl border border-amber-300 space-y-3">
                      <span className="font-bold text-xs text-amber-950 uppercase tracking-wide block">
                        QC Check 2 (Polish & Final Product Inspection)
                      </span>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs text-stone-800">
                        <label className="flex items-center gap-2 bg-white p-2 rounded-lg border border-stone-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={qc2Polish}
                            onChange={(e) => setQc2Polish(e.target.checked)}
                            className="rounded text-amber-700 focus:ring-amber-500 h-4 w-4"
                          />
                          <span className="font-semibold">Polish Quality Verified</span>
                        </label>
                        <label className="flex items-center gap-2 bg-white p-2 rounded-lg border border-stone-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={qc2Surface}
                            onChange={(e) => setQc2Surface(e.target.checked)}
                            className="rounded text-amber-700 focus:ring-amber-500 h-4 w-4"
                          />
                          <span className="font-semibold">Surface Finish Approved</span>
                        </label>
                        <label className="flex items-center gap-2 bg-white p-2 rounded-lg border border-stone-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={qc2Final}
                            onChange={(e) => setQc2Final(e.target.checked)}
                            className="rounded text-amber-700 focus:ring-amber-500 h-4 w-4"
                          />
                          <span className="font-semibold">Final Product Approved</span>
                        </label>
                      </div>
                      <div className="flex gap-2 pt-1">
                        <button
                          disabled={isAdvancing || !(qc2Polish && qc2Surface && qc2Final)}
                          onClick={handlePassQC2}
                          className={`px-3.5 py-1.5 rounded-lg text-xs font-bold text-white transition flex items-center gap-1.5 ${
                            qc2Polish && qc2Surface && qc2Final
                              ? 'bg-green-600 hover:bg-green-700 cursor-pointer shadow-xs'
                              : 'bg-stone-300 cursor-not-allowed opacity-70'
                          }`}
                        >
                          <CheckCircle2 size={13} /> Approve Final QC
                        </button>
                        {canManageQC && (
                          <button
                            disabled={isAdvancing}
                            onClick={() => handleAdminStepAction('fail_qc_2')}
                            className="bg-rose-600 hover:bg-rose-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition shadow-xs cursor-pointer"
                          >
                            Fail QC 2 (Revert)
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* STAGE 11: DELIVERY / READY TO DISPATCH */}
                  {(normalizedStatus === 'Ready To Dispatch' || normalizedStatus === 'Ready to Dispatch' || normalizedStatus === 'Delivery') && (
                    <div className="bg-emerald-50 p-3.5 rounded-xl border border-emerald-200 space-y-2">
                      <div className="flex items-center gap-2 text-emerald-900 font-bold text-xs">
                        <CheckCircle2 size={16} className="text-emerald-600" />
                        <span>✔ Product Ready for Delivery / Dispatch</span>
                      </div>
                      {canManageQC && (
                        <button
                          disabled={isAdvancing}
                          onClick={() => setShowDispatchModal(true)}
                          className="bg-emerald-600 hover:bg-emerald-700 text-white px-3.5 py-1.5 rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer mt-1"
                        >
                          <CheckCircle2 size={13} /> Dispatch Order
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="bg-emerald-50 p-3.5 rounded-xl border border-emerald-200 text-xs text-emerald-900 font-bold flex items-center gap-2">
                  <CheckCircle2 size={18} className="text-emerald-600" />
                  <span>✔ Order Dispatched & Complete — Read Only Mode</span>
                </div>
              )}
            </motion.div>

            {/* Dispatch details card if order is Dispatched */}
            {(normalizedStatus === 'Dispatched' || order.dispatchDate || order.vehicleNumber) && (
              <div className="bg-emerald-50/80 border border-emerald-200 p-4 rounded-xl space-y-3 text-xs text-stone-800">
                <div className="flex items-center gap-2 border-b border-emerald-200/80 pb-2 text-emerald-800 font-bold">
                  <CheckCircle2 size={16} className="text-emerald-600" />
                  <span className="uppercase tracking-wider text-[11px]">Logistics & Dispatch Information</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                  <div>
                    <span className="text-[10px] font-bold text-stone-500 uppercase block">Dispatch Date</span>
                    <strong className="text-stone-900 text-xs">
                      {order.dispatchDate ? formatToDDMMYYYY(order.dispatchDate) : (order.delivery_date ? formatToDDMMYYYY(order.delivery_date) : 'Dispatched')}
                    </strong>
                  </div>
                  {order.deliveryPersonName && (
                    <div>
                      <span className="text-[10px] font-bold text-stone-500 uppercase block">Delivery Agent / Driver</span>
                      <strong className="text-stone-900 text-xs">
                        {order.deliveryPersonName} {order.deliveryPersonContact ? `(${order.deliveryPersonContact})` : ''}
                      </strong>
                    </div>
                  )}
                  {order.vehicleNumber && (
                    <div>
                      <span className="text-[10px] font-bold text-stone-500 uppercase block">Vehicle NO</span>
                      <strong className="text-stone-900 text-xs">{order.vehicleNumber}</strong>
                    </div>
                  )}
                  {order.dispatchedBy && (
                    <div>
                      <span className="text-[10px] font-bold text-stone-500 uppercase block">Dispatched By</span>
                      <strong className="text-stone-900 text-xs">{order.dispatchedBy}</strong>
                    </div>
                  )}
                  {order.dispatchedAt && (
                    <div>
                      <span className="text-[10px] font-bold text-stone-500 uppercase block">Dispatched Timestamp</span>
                      <strong className="text-stone-900 text-xs">
                        {new Date(order.dispatchedAt).toLocaleString()}
                      </strong>
                    </div>
                  )}
                </div>
                {order.dispatchNotes && (
                  <div className="pt-2 border-t border-emerald-200/60">
                    <span className="text-[10px] font-bold text-stone-500 uppercase block">Dispatch Notes</span>
                    <p className="text-stone-700 text-xs mt-0.5">{order.dispatchNotes}</p>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* SECTION 2: PRODUCT DETAILS */}
          <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-4">
            <div className="pb-3 border-b border-stone-100">
              <h2 className="text-sm font-bold uppercase tracking-wider text-stone-500">Section 2: Product Specifications</h2>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-y-4 gap-x-6 text-xs font-sans leading-relaxed text-stone-600">
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Category</span>
                <strong className="text-stone-850 block font-normal text-sm mt-0.5">{order.category}</strong>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Sub-category</span>
                <strong className="text-stone-850 block font-normal text-sm mt-0.5">{order.sub_category}</strong>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Sizing constraints</span>
                <strong className="text-stone-850 block font-normal text-sm mt-0.5">
                  {order.size === 'Custom' ? order.custom_size || 'Custom' : order.size}
                </strong>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Design blueprints</span>
                <span className="block mt-1">
                  <span className={`px-2 py-0.5 font-bold text-[9px] border rounded ${order.design_type === 'Custom' ? 'bg-purple-50 text-purple-700 border-purple-200' : 'bg-stone-50 text-stone-600 border-stone-200'}`}>
                    {order.design_type} Layout
                  </span>
                </span>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Structural Material</span>
                <strong className="text-stone-850 block font-normal text-sm mt-0.5">{order.material}</strong>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Finish Polish</span>
                <strong className="text-stone-850 block font-normal text-sm mt-0.5">{order.finish}</strong>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Color shade shade</span>
                <strong className="text-stone-850 block font-normal text-sm mt-0.5">{order.color_shade}</strong>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase tracking-wide">Units count count</span>
                <strong className="text-stone-850 block font-normal text-sm mt-0.5">{order.no_of_units} pieces</strong>
              </div>
            </div>

            {order.special_notes && (
              <div className="bg-[#fef9c3]/30 p-3.5 rounded-xl border border-[#fef08a] text-xs">
                <span className="font-bold text-amber-900 block font-sans">ℹ Special design specifications</span>
                <p className="text-stone-700 mt-1">{order.special_notes}</p>
              </div>
            )}
          </div>

          {/* SECTION 2.5: WOOD REQUIREMENT SPECIFICATION SHEET */}
          {order.wood_schedule ? (
            <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-4">
              <div className="pb-3 border-b border-stone-100 flex items-center justify-between flex-wrap gap-2">
                <div>
                  <h2 className="text-sm font-bold uppercase tracking-wider text-[#593622] flex items-center gap-1.5">
                    🪓 Wood Requirement Schedule
                  </h2>
                  <p className="text-[11px] text-stone-400 mt-0.5">Approved component-level wood sawing and calculation schedule</p>
                </div>
                <div className="p-1 px-3 bg-amber-50 text-amber-900 border border-amber-250 rounded-lg text-[10px] font-mono font-black uppercase">
                  {order.wood_schedule.parts?.length || 0} Components Registered
                </div>
              </div>

              {/* Product information fields */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 bg-stone-50 p-3 rounded-xl border border-stone-150 text-xs text-stone-600 font-sans">
                <div>
                  <span className="text-[9px] text-stone-400 font-bold block uppercase tracking-wide">Catalogue Reference</span>
                  <strong className="text-stone-850 block mt-0.5 font-semibold">{order.wood_schedule.catalogue_name}</strong>
                </div>
                <div>
                  <span className="text-[9px] text-stone-400 font-bold block uppercase tracking-wide">Model Code</span>
                  <strong className="text-stone-850 block mt-0.5 font-black text-[#593622]">{order.wood_schedule.model_name}</strong>
                </div>
                <div>
                  <span className="text-[9px] text-stone-400 font-bold block uppercase tracking-wide">Finished Size</span>
                  <strong className="text-stone-850 block mt-0.5 font-semibold">{order.wood_schedule.size_of_product}</strong>
                </div>
                <div>
                  <span className="text-[9px] text-stone-400 font-bold block uppercase tracking-wide">Calculated Surface</span>
                  <strong className="text-stone-850 block mt-0.5 font-mono font-bold">{order.wood_schedule.sqft} SQFT</strong>
                </div>
              </div>

              {/* Design Preview layout if available */}
              {order.wood_schedule.image_link && (
                <div className="flex items-center gap-3 bg-amber-50/20 border border-amber-200/45 p-2.5 rounded-xl text-xs">
                  <div className="w-10 h-10 rounded-lg overflow-hidden border border-stone-200 shrink-0 bg-stone-150">
                    <img referrerPolicy="no-referrer" src={order.wood_schedule.image_link} alt="Wood spec" className="object-cover w-full h-full" />
                  </div>
                  <div className="flex-1 min-w-0 font-sans">
                    <strong className="text-[#593622] text-xs font-bold">Reference Drawing Blueprint</strong>
                    <p className="text-[10px] text-stone-500 mt-0.5 truncate">Estimated reference blueprint design template link enabled</p>
                  </div>
                  <a
                    href={order.wood_schedule.image_link}
                    target="_blank"
                    rel="noreferrer"
                    className="p-1.5 hover:bg-stone-50 text-[#593622] hover:text-[#402414] rounded-lg transition shrink-0 font-bold text-[10px] uppercase flex items-center gap-1 border border-stone-200 shadow-xs bg-white"
                  >
                    Open Link <ExternalLink size={10} />
                  </a>
                </div>
              )}

              {/* Wood schedule components table details */}
              <div className="border border-stone-200 rounded-xl overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse font-sans">
                    <thead>
                      <tr className="bg-stone-50 border-b border-stone-205 text-stone-450 font-bold text-[9px] uppercase tracking-wider text-center select-none">
                        <th className="py-2.5 px-3 text-left border-r border-stone-200">Wooden Part Name</th>
                        <th className="py-2.5 px-2 border-r border-stone-200">Width (W)</th>
                        <th className="py-2.5 px-2 border-r border-stone-200">Breadth (B)</th>
                        <th className="py-2.5 px-2 border-r border-stone-200">Length (L)</th>
                        <th className="py-2.5 px-2 border-r border-stone-200">Qty</th>
                        <th className="py-2.5 px-3 text-right">CFT Volume</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-150 bg-white">
                      {order.wood_schedule.parts && order.wood_schedule.parts.length > 0 ? (
                        order.wood_schedule.parts.map((p: any) => {
                          const partCft = ((p.width * p.breadth * p.length) / 144) * p.quantity;
                          return (
                            <tr key={p.id} className="text-center font-medium text-stone-850 hover:bg-stone-50/40">
                              <td className="py-2 px-3 text-left border-r border-stone-150 font-semibold text-stone-900">
                                {p.part_name}
                              </td>
                              <td className="py-2 px-2 border-r border-stone-150 font-mono text-[11px]">{p.width} in</td>
                              <td className="py-2 px-2 border-r border-stone-150 font-mono text-[11px]">{p.breadth} in</td>
                              <td className="py-2 px-2 border-r border-stone-150 font-mono text-[11px]">{p.length} ft</td>
                              <td className="py-2 px-2 border-r border-stone-150 font-mono text-[11px] text-stone-900 font-bold">{p.quantity}</td>
                              <td className="py-2 px-3 text-right font-mono text-stone-900 font-bold">
                                {isNaN(partCft) ? '0.00' : partCft.toFixed(2)} CFT
                              </td>
                            </tr>
                          );
                        })
                      ) : (
                        <tr>
                          <td colSpan={6} className="py-6 text-center text-stone-400 italic font-sans font-medium">
                            No wooden parts specified in this schedule.
                          </td>
                        </tr>
                      )}
                      
                      {/* Total Wood CFT */}
                      <tr className="bg-amber-50/20 font-bold border-t border-stone-200 select-none text-[#593622]">
                        <td colSpan={5} className="py-3 px-3 uppercase text-right text-[10px] tracking-wider border-r border-stone-150 font-bold">
                          Total Wood Required (Cubic Feet):
                        </td>
                        <td className="py-3 px-3 text-right font-mono text-[13px] font-black text-amber-900">
                          {(order.wood_schedule.parts || []).reduce((acc: number, p: any) => {
                            const partCft = ((p.width * p.breadth * p.length) / 144) * p.quantity;
                            return acc + (isNaN(partCft) ? 0 : partCft);
                          }, 0).toFixed(2)} CFT
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-3.5">
              <div className="flex items-center gap-2">
                <div className="rounded-lg bg-stone-100 p-2 text-stone-550 border border-stone-200">
                  <Hammer size={16} />
                </div>
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-stone-500 font-sans leading-none">Wood Requirement & Estimation Schedule</h3>
                  <p className="text-[10px] text-stone-400 mt-1 font-medium font-sans">Sawing dimensions and cubic-ft (CFT) specifications pending</p>
                </div>
              </div>
              <p className="text-stone-500 text-[11px] leading-relaxed font-sans">
                No wood requirement schedule registered for this order yet. Once the assigned Carpenter starts work on this order, they can configure, calculate, and log sawing specifications during the active <strong className="text-[#593622]/90">Carpentry</strong> stage update.
              </p>
            </div>
          )}

          {/* SECTION 3: RECENT STATUS TIMELINE LOG (Permanently logged) */}
          <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-4">
            <div className="pb-3 border-b border-stone-100">
              <h2 className="text-sm font-bold uppercase tracking-wider text-stone-500">Section 3: Workshop Progress Logs</h2>
              <p className="text-[11px] text-stone-400 mt-0.5">Permanent log archives of status updates and Quality checks</p>
            </div>

            <div className="relative border-l-2 border-stone-100 ml-3.5 pl-5 space-y-5">
              {orderLogs.length > 0 ? (
                orderLogs.map((log) => {
                  const isQcFail = log.qc_passed === false;
                  return (
                    <div key={log.id} className="relative">
                      {/* Timeline Dot icon */}
                      <span className="absolute -left-[27px] top-0.5 bg-white border border-stone-300 h-3.5 w-3.5 rounded-full flex items-center justify-center">
                        <span className={`h-1.5 w-1.5 rounded-full ${isQcFail ? 'bg-rose-500' : 'bg-[#593622]'}`} />
                      </span>
                      <div className="text-xs">
                        <div className="flex items-center gap-2 flex-wrap">
                          <strong className="text-stone-900">{log.stage}</strong>
                          <span className="text-stone-400 text-[10px]">by {log.changed_by_name} ({log.changed_by_role.toUpperCase()})</span>
                          <span className="text-stone-400 text-[10px] font-mono shrink-0 ml-auto bg-stone-50 border p-0.5 px-2 rounded">
                            {formatToDDMMYYYY(log.timestamp)} {new Date(log.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        {log.note && <p className="text-stone-600 mt-1 bg-stone-50/55 p-2 rounded-lg border border-stone-100 italic">{log.note}</p>}
                      </div>
                    </div>
                  );
                })
              ) : (
                <p className="text-xs text-stone-400 font-sans italic">No progress logs recorded for this order yet.</p>
              )}
            </div>
          </div>

        </div>

        {/* Right sidebar column info panels */}
        <div className="lg:col-span-4 space-y-6">
          
          {/* SECTION 4: ASSIGNED STAFF CARD */}
          <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-4">
            <h3 className="font-display font-black text-stone-900 text-sm">Assigned To</h3>
            
            <div className="space-y-4">
              {/* Carpenter Assigned details */}
              <div className="flex items-center gap-3 bg-stone-50 p-2.5 rounded-xl border border-stone-100">
                <div className="h-9 w-9 rounded-lg bg-amber-500 text-stone-950 font-black flex items-center justify-center text-xs shadow-xs shrink-0">
                  {carpenter?.initials || 'CR'}
                </div>
                <div className="flex-1 min-w-0">
                  <span className="text-[10px] text-stone-450 uppercase font-mono block font-bold">CARPENTRY</span>
                  <strong className="text-stone-850 text-xs block truncate">{carpenter?.name || 'Not Delegate yet'}</strong>
                  {order.carpenter_labour_rate !== undefined && (
                    <span className="text-[10px] text-stone-500 block mt-0.5">
                      Labour Rate: <strong className="text-amber-800 font-black">₹{order.carpenter_labour_rate}</strong>
                    </span>
                  )}
                  {order.carpenter_delivery_date && (
                    <span className="text-[10px] text-stone-500 block mt-0.5">
                      Delivery Target: <strong className="text-amber-950 font-bold">{order.carpenter_delivery_date}</strong>
                    </span>
                  )}
                  {carpenter?.phone && (
                    <a href={`tel:${carpenter.phone}`} className="inline-flex items-center gap-1 text-[10px] text-amber-700 hover:underline font-bold mt-1">
                      <Phone size={10} /> Call ({carpenter.phone})
                    </a>
                  )}
                </div>
              </div>

              {/* Polish Assigned details */}
              <div className="flex items-center gap-3 bg-stone-50 p-2.5 rounded-xl border border-stone-100">
                <div className="h-9 w-9 rounded-lg bg-[#0d9488] text-white font-black flex items-center justify-center text-xs shadow-xs shrink-0">
                  {polish?.initials || 'PL'}
                </div>
                <div className="flex-1 min-w-0">
                  <span className="text-[10px] text-[#0d9488]/80 uppercase font-mono block font-bold">POLISH / FINISH</span>
                  <strong className="text-stone-850 text-xs block truncate">{polish?.name || 'Delegates during QC 1 check'}</strong>
                  {order.polish_labour_rate !== undefined && (
                    <span className="text-[10px] text-stone-500 block mt-0.5">
                      Labour Rate: <strong className="text-teal-800 font-black">₹{order.polish_labour_rate}</strong>
                    </span>
                  )}
                  {order.polish_delivery_date && (
                    <span className="text-[10px] text-stone-500 block mt-0.5">
                      Delivery Target: <strong className="text-teal-950 font-bold">{order.polish_delivery_date}</strong>
                    </span>
                  )}
                  {polish?.phone && (
                    <a href={`tel:${polish.phone}`} className="inline-flex items-center gap-1 text-[10px] text-amber-700 hover:underline font-bold mt-1">
                      <Phone size={10} /> Call ({polish.phone})
                    </a>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* SECTION 5: CUSTOMER DETAILS CARD */}
          <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-4">
            <h3 className="font-display font-black text-stone-950 text-sm">Customer Details View</h3>
            
            <div className="space-y-2.5 text-xs text-stone-600">
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase">Name</span>
                <strong className="text-stone-850 text-sm block mt-0.5">{cust?.name || 'Walk-In'}</strong>
              </div>
              <div>
                <span className="text-[10px] text-stone-400 font-bold block uppercase">Phone Number</span>
                <strong className="text-stone-800 text-xs block font-mono mt-0.5">{cust?.phone || 'No phone specifications'}</strong>
              </div>
              {cust?.address && (
                <div>
                  <span className="text-[10px] text-stone-400 font-bold block uppercase">Shipping Coordinates</span>
                  <p className="text-stone-700 mt-0.5 leading-normal bg-stone-50 p-2 rounded-lg border border-stone-100 text-[11px] font-medium">{cust.address}</p>
                </div>
              )}
              {cust?.notes && (
                <div>
                  <span className="text-[10px] text-stone-400 font-bold block uppercase">Profile Notes</span>
                  <p className="text-stone-500 mt-0.5 italic">{cust.notes}</p>
                </div>
              )}
            </div>
          </div>

          {/* SECTION 6: REFERENCE PHOTOS GALLERY GRID */}
          <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-display font-black text-stone-950 text-sm">Reference Gallery</h3>
              <button
                type="button"
                onClick={() => setShowImgModal(true)}
                className="text-[10px] text-amber-700 hover:underline font-bold flex items-center gap-0.5"
              >
                <Plus size={12} /> Add Photo
              </button>
            </div>

            {order.images && order.images.length > 0 ? (
              <div className="grid grid-cols-2 gap-2">
                {order.images.map((img) => (
                  <div key={img.id} className="relative group overflow-hidden border rounded-lg aspect-square bg-stone-50">
                    <img referrerPolicy="no-referrer" src={img.url} alt="Spec" className="object-cover w-full h-full" />
                    <span className="absolute bottom-1 left-1 bg-black/75 text-stone-300 px-1 py-0.5 text-[8px] font-bold rounded uppercase">
                      {img.type}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-8 border border-dashed rounded-xl text-center text-stone-400 text-xs font-sans">
                No specification drawings added for this order.
              </div>
            )}
          </div>

          {/* SECTION 7: FILES & DOCUMENTS SLOTS */}
          <div className="bg-white p-5 rounded-2xl border border-stone-200/80 shadow-xs space-y-4">
            <h3 className="font-display font-black text-stone-950 text-sm">Files & Sheets</h3>
            <div className="flex gap-2.5 items-center p-3.5 bg-stone-50 border border-stone-100 rounded-xl cursor-pointer" onClick={() => alert("Files & document uploads (Phase 3 spec) is simulated.")}>
              <FileText size={18} className="text-stone-400 shrink-0" />
              <div>
                <strong className="text-stone-800 text-xs leading-none">Drafting specs PDF</strong>
                <p className="text-[10px] text-stone-400 block mt-1 font-mono uppercase">929 KB | Admin schema</p>
              </div>
              <Upload size={14} className="text-stone-400 ml-auto" />
            </div>
          </div>

        </div>
      </div>
      ) : (
        /* PAYMENTS TAB PANEL */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left panel: Log Payment Form */}
          <div className="lg:col-span-6 bg-white p-6 rounded-2xl border border-stone-200/80 shadow-xs space-y-5">
            <div className="pb-3 border-b border-stone-100 flex items-center justify-between gap-2">
              <div>
                <h3 className="font-display font-black text-stone-900 text-sm">Log Payment Audit</h3>
                <p className="text-[10px] text-stone-400 font-mono mt-0.5">Secure payment records on internal ledger</p>
              </div>
              <span className="text-[10px] bg-[#593622]/5 text-[#593622] font-semibold border border-[#593622]/20 px-2.5 py-0.5 rounded-lg font-mono">
                {hasInvoicedQuotation && linkedInvoicedQuote
                  ? `SYNCED: ${linkedInvoicedQuote.id}`
                  : existingPayment
                  ? 'EDITING RECORD'
                  : 'NEW CONTRACT'}
              </span>
            </div>

            <form onSubmit={handleSavePaymentForm} className="space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider mb-1.5 font-mono">
                    {hasInvoicedQuotation ? 'Invoice Grand Total (₹)' : 'Total Amount (₹)'}
                  </label>
                  <input
                    type="number"
                    required
                    min={1}
                    readOnly={hasInvoicedQuotation}
                    value={hasInvoicedQuotation ? effectiveTotalAmount : fallbackTotalAmountInput}
                    onChange={(e) => {
                      if (!hasInvoicedQuotation) setFallbackTotalAmountInput(e.target.value);
                    }}
                    placeholder="Enter contract value"
                    className={`w-full p-2.5 border rounded-xl font-bold text-stone-900 focus:outline-none ${
                      hasInvoicedQuotation
                        ? 'bg-stone-100 border-stone-200 cursor-not-allowed text-stone-800'
                        : 'bg-stone-50 border-stone-250 focus:border-[#593622]'
                    }`}
                  />
                  {hasInvoicedQuotation && linkedInvoicedQuote && financialSummary.breakdown && (
                    <p className="mt-1 text-[10px] font-mono text-stone-500">
                      From {linkedInvoicedQuote.id}
                      {financialSummary.breakdown.discount > 0
                        ? ` (Subtotal ₹${financialSummary.breakdown.subtotal.toLocaleString('en-IN')} − Disc ₹${financialSummary.breakdown.discount.toLocaleString('en-IN')})`
                        : ''}
                    </p>
                  )}
                </div>

                {isSubsequentPaymentMode ? (
                  <div>
                    <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider mb-1.5 font-mono">
                      Advance / Recorded Paid (₹)
                    </label>
                    <input
                      type="text"
                      readOnly
                      value={`₹ ${currentRecordedReceived.toLocaleString('en-IN')}`}
                      className="w-full p-2.5 bg-emerald-50/70 border border-emerald-200 cursor-not-allowed rounded-xl font-bold text-emerald-800"
                    />
                    <p className="mt-1 text-[10px] font-mono text-stone-500">
                      Across {orderPaymentHistory.length} recorded payment{orderPaymentHistory.length > 1 ? 's' : ''}
                    </p>
                  </div>
                ) : (
                  <div>
                    <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider mb-1.5 font-mono">Advance Paid (₹)</label>
                    <input
                      type="number"
                      required
                      min={0}
                      value={paymentAmountInput}
                      onChange={(e) => setPaymentAmountInput(e.target.value)}
                      placeholder="Enter paid amount"
                      className="w-full p-2.5 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-bold text-stone-900"
                    />
                  </div>
                )}
              </div>

              {isSubsequentPaymentMode && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider font-mono">
                      Record Subsequent Payment (₹)
                    </label>
                    {currentRecordedBalanceDue > 0 && (
                      <button
                        type="button"
                        onClick={() => setPaymentAmountInput(String(currentRecordedBalanceDue))}
                        className="text-[10px] font-mono font-bold text-[#593622] hover:underline cursor-pointer"
                      >
                        Fill Balance (₹{currentRecordedBalanceDue.toLocaleString('en-IN')})
                      </button>
                    )}
                  </div>
                  <input
                    type="number"
                    min={0}
                    value={paymentAmountInput}
                    onChange={(e) => setPaymentAmountInput(e.target.value)}
                    placeholder="Enter new installment / balance payment amount"
                    className="w-full p-2.5 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-bold text-stone-900"
                  />
                </div>
              )}

              <div>
                <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider mb-1.5 font-mono">Balance Due (Auto-calculated, Read-only)</label>
                <div className="relative">
                  <input
                    type="text"
                    readOnly
                    value={`₹ ${balanceDue.toLocaleString('en-IN')}`}
                    className="w-full p-2.5 bg-stone-100 border border-stone-200 cursor-not-allowed rounded-xl text-stone-700 font-black text-sm"
                  />
                  <span className="absolute right-3 top-2.5 text-[10px] text-emerald-700 font-bold font-mono">
                    {balanceDue === 0 ? '👍 FULLY PAID' : '⏳ BALANCE REMAINING'}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider mb-1.5 font-mono">Payment Date</label>
                  <input
                    type="date"
                    required
                    value={paymentDate}
                    onChange={(e) => setPaymentDate(e.target.value)}
                    className="w-full p-2.5 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-semibold text-stone-700"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider mb-1.5 font-mono">Payment Mode</label>
                  <select
                    value={paymentMode}
                    onChange={(e) => setPaymentMode(e.target.value as any)}
                    className="w-full p-2.5 bg-stone-50 border border-stone-250 focus:outline-none focus:border-[#593622] rounded-xl font-bold text-stone-700 capitalize"
                  >
                    <option value="cash">Cash 💵</option>
                    <option value="upi">UPI/Online QR 📱</option>
                    <option value="transfer">Bank Transfer 🏦</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-stone-600 uppercase tracking-wider mb-1.5 font-mono">Add Ledger Notes / Transaction ID Reference</label>
                <textarea
                  rows={2}
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  placeholder="e.g. Received ₹50k advance on UPI GPay. Dues pending on delivery check."
                  className="w-full p-2.5 bg-stone-50 border border-[#593622]/20 focus:outline-none focus:border-[#593622] rounded-xl font-medium text-stone-700 leading-normal"
                />
              </div>

              <button
                type="submit"
                className="w-full bg-[#593622] hover:bg-[#402414] text-white text-xs font-black py-3 rounded-xl shadow-md cursor-pointer transition uppercase tracking-wider flex items-center justify-center gap-2"
              >
                {isSubsequentPaymentMode ? '💾 Log Subsequent Payment' : '💾 Secure Payment Log'}
              </button>
            </form>
          </div>

          {/* Right panel: Receipt display card */}
          <div className="lg:col-span-6 bg-white rounded-2xl border border-stone-200/80 shadow-xs p-6 space-y-6 flex flex-col justify-between">
            <div>
              <div className="pb-3 border-b border-dashed border-stone-200 flex justify-between items-center">
                <div>
                  <strong className="block text-stone-900 text-sm">Bhise'z Workshop Bill</strong>
                  <span className="text-[10px] text-stone-400 font-mono tracking-widest block font-bold uppercase mt-0.5">
                    Order Ref: {order.article_no}
                    {hasInvoicedQuotation && linkedInvoicedQuote ? ` • Invoice: ${linkedInvoicedQuote.id}` : ''}
                  </span>
                </div>
                {balanceDue === 0 && effectiveTotalAmount > 0 ? (
                  <span className="h-fit px-3 py-1 rounded bg-green-50 text-green-700 border-2 border-green-300 text-[10px] font-black uppercase font-mono tracking-wider rotate-[-2deg]">
                    ★ FULLY PAID ★
                  </span>
                ) : effectiveTotalAmount > 0 && effectiveTotalReceived > 0 ? (
                  <span className="h-fit px-3 py-1 rounded bg-amber-50 text-amber-700 border-2 border-amber-300 text-[10px] font-black uppercase font-mono tracking-wider rotate-[-2deg]">
                    PARTIAL DUES
                  </span>
                ) : (
                  <span className="h-fit px-3 py-1 rounded bg-rose-50 text-rose-700 border-2 border-rose-300 text-[10px] font-black uppercase font-mono tracking-wider rotate-[-2deg]">
                    UNPAID LEDGER
                  </span>
                )}
              </div>

              <div className="py-4 space-y-4">
                <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                  <div>
                    <span className="text-stone-400 font-semibold uppercase block text-[10px] font-mono">Client</span>
                    <span className="text-stone-850 font-bold block">{cust?.name}</span>
                  </div>
                  <div>
                    <span className="text-stone-400 font-semibold uppercase block text-[10px] font-mono">Phone</span>
                    <span className="text-stone-850 font-bold font-mono block">{cust?.phone}</span>
                  </div>
                  <div className="col-span-2 mt-2">
                    <span className="text-stone-400 font-semibold uppercase block text-[10px] font-mono">Product spec</span>
                    <span className="text-stone-800 font-medium block whitespace-normal mt-0.5 leading-normal">
                      {order.category} &rsaquo; <strong>{order.sub_category}</strong> ({order.size})
                    </span>
                  </div>
                </div>

                <div className="bg-stone-50 border border-stone-150 rounded-xl p-4 space-y-2 text-xs font-mono">
                  {hasInvoicedQuotation && financialSummary.breakdown && (
                    <>
                      <div className="flex justify-between text-stone-500">
                        <span>Invoice Subtotal:</span>
                        <span>₹ {financialSummary.breakdown.subtotal.toLocaleString('en-IN')}</span>
                      </div>
                      {financialSummary.breakdown.transportationCharges > 0 && (
                        <div className="flex justify-between text-stone-500">
                          <span>Transportation:</span>
                          <span>+ ₹ {financialSummary.breakdown.transportationCharges.toLocaleString('en-IN')}</span>
                        </div>
                      )}
                      {financialSummary.breakdown.discount > 0 && (
                        <div className="flex justify-between text-emerald-700">
                          <span>Invoice Discount:</span>
                          <span>- ₹ {financialSummary.breakdown.discount.toLocaleString('en-IN')}</span>
                        </div>
                      )}
                      {financialSummary.breakdown.gstAmount > 0 && (
                        <div className="flex justify-between text-stone-500">
                          <span>GST ({financialSummary.breakdown.gstPercent}%):</span>
                          <span>+ ₹ {financialSummary.breakdown.gstAmount.toLocaleString('en-IN')}</span>
                        </div>
                      )}
                    </>
                  )}
                  <div className="flex justify-between text-stone-700 font-bold">
                    <span>{hasInvoicedQuotation ? 'Invoiced Grand Total:' : 'Base Contract Value:'}</span>
                    <span>₹ {effectiveTotalAmount.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="flex justify-between text-emerald-600 font-bold">
                    <span>{hasRecordedOrderPayments ? 'Total Payments Received:' : 'Advance Payment Logged:'}</span>
                    <span>- ₹ {effectiveTotalReceived.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="h-[1px] bg-stone-200 my-2" />
                  <div className="flex justify-between text-stone-900 font-black text-sm">
                    <span>Balance Dues Remaining:</span>
                    <span className={balanceDue > 0 ? 'text-rose-600' : 'text-emerald-700 font-extrabold'}>
                      ₹ {balanceDue.toLocaleString('en-IN')}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {orderPaymentHistory.length > 0 ? (
              <div className="bg-[#fcf8f6] border border-[#593622]/20 rounded-xl p-4 space-y-3 text-stone-700 text-xs">
                <div className="flex justify-between items-center">
                  <span className="text-[10px] uppercase font-bold tracking-wider font-mono text-stone-400">
                    LEDGER STATEMENT ({orderPaymentHistory.length} TRANSACTION{orderPaymentHistory.length > 1 ? 'S' : ''})
                  </span>
                  <span className="text-[10px] text-[#593622] font-semibold bg-[#593622]/5 px-2 py-0.5 rounded font-mono">FIRESTORE SECURED</span>
                </div>
                <div className="space-y-2.5 divide-y divide-[#593622]/10">
                  {orderPaymentHistory.map((payEntry) => (
                    <div key={payEntry.id} className="pt-2 first:pt-0 space-y-1 text-[11px] leading-relaxed text-stone-650">
                      <div className="flex items-center justify-between gap-2">
                        <span>• Receipt ID: <strong className="font-mono text-stone-900">{payEntry.id}</strong></span>
                        <strong className="font-mono text-emerald-700">₹ {(Number(payEntry.advance_paid) || 0).toLocaleString('en-IN')}</strong>
                      </div>
                      <p>• Transacted Mode: <strong className="capitalize text-stone-900">{payEntry.payment_mode}</strong> on <strong className="font-mono">{formatToDDMMYYYY(payEntry.payment_date)}</strong></p>
                      {payEntry.notes && <p>• Audited Notes: <span className="italic">"{payEntry.notes}"</span></p>}
                      <p className="text-[9px] text-stone-400 font-mono text-right">Recorded on {formatToDDMMYYYY(payEntry.created_at)} {new Date(payEntry.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="bg-stone-50 border rounded-xl p-4 text-center text-xs text-stone-400 leading-normal">
                No active billing receipts found for order {order.article_no}. Complete and lock payment values on the left form draft.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Toast notifications overlay */}
      <div className="fixed bottom-5 right-5 z-55 space-y-2 max-w-sm pointer-events-none">
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            initial={{ opacity: 0, y: 30, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9, y: -20 }}
            className={`p-3.5 rounded-xl border shadow-lg text-xs font-bold leading-normal flex items-center gap-2 pointer-events-auto ${
              t.type === 'success'
                ? 'bg-[#1c1917] text-white border-stone-850'
                : 'bg-rose-600 text-white border-rose-500'
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-emerald-450 bg-emerald-400 animate-pulse" />
            <span>{t.msg}</span>
          </motion.div>
        ))}
      </div>

      {/* QC Failure Reason note modal details dialog popup */}
      {showQcFailModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-6 shadow-2xl border border-stone-200 space-y-4 animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between border-b border-stone-100 pb-2">
              <strong className="text-stone-900 text-sm capitalize">Log QC Fail: {order.current_status}</strong>
              <button onClick={() => setShowQcFailModal(false)} className="text-stone-400 hover:text-stone-600">
                <X size={15} />
              </button>
            </div>
            
            <div className="space-y-3 text-xs">
              <p className="text-stone-500">
                QC audits failures will trigger order state routing backward to <strong>{qcFailLogStage}</strong> department.
              </p>
              <div>
                <label className="block text-xs font-bold text-stone-700 uppercase tracking-widest mb-1.5">Specify Fail Audit notes</label>
                <textarea
                  rows={3}
                  value={qcFailNote}
                  onChange={(e) => setQcFailNote(e.target.value)}
                  placeholder="e.g. Laminate edge banding bubbled near corners. Sand and re-coat varnish."
                  className="w-full p-2.5 bg-stone-50 border border-stone-250 rounded-lg focus:outline-none focus:border-rose-500 font-semibold"
                />
              </div>
            </div>

            <div className="flex gap-2 justify-end pt-2">
              <button
                onClick={() => setShowQcFailModal(false)}
                className="px-3.5 py-1.5 rounded-lg border text-stone-650 hover:bg-stone-50 font-bold"
              >
                Cancel
              </button>
              <button
                onClick={submitQcFailure}
                className="bg-rose-600 hover:bg-rose-700 text-white font-bold px-3.5 py-1.5 rounded-lg shadow-sm"
              >
                Commit QC Failure
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Image addition simulated URL popup modal */}
      {showImgModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-stone-200 space-y-4 animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between border-b border-stone-100 pb-2">
              <strong className="text-stone-900 text-sm font-black uppercase tracking-wider">Add Workshop Progress Photo</strong>
              <button 
                onClick={() => {
                  stopWebcam();
                  setShowImgModal(false);
                }} 
                className="text-stone-400 hover:text-stone-600"
              >
                <X size={15} />
              </button>
            </div>

            <div className="space-y-3.5 text-xs text-stone-600 font-sans">
              <div>
                <label className="block text-[10px] font-bold text-stone-700 tracking-wider uppercase mb-1.5">Photo Classification</label>
                <select
                  value={imgType}
                  onChange={(e) => setImgType(e.target.value as any)}
                  className="w-full p-2 bg-stone-50 border border-stone-250 focus:outline-none rounded-lg font-bold text-stone-900"
                >
                  <option value="In-Progress">In-Progress Workshop Photo</option>
                  <option value="Final">Final Finished Photo</option>
                  <option value="Design Reference">Design Reference Drawing</option>
                </select>
              </div>

              {/* Direct image input options cards */}
              <div className="space-y-2">
                <span className="block text-[10px] font-bold text-stone-700 tracking-wider uppercase">Capture &amp; Upload Options</span>
                
                <div className="grid grid-cols-1 gap-2">
                  {/* Local Browse Button */}
                  <div className="flex gap-2">
                    <label className="flex-1 bg-stone-50 border border-stone-300 rounded-xl p-2.5 flex items-center justify-center gap-2 hover:border-[#593622] hover:bg-stone-100/50 cursor-pointer shadow-3xs font-extrabold text-[11px] text-stone-800 transition">
                      <UploadCloud size={14} className="text-[#593622]" />
                      <span>PC/Mobile File</span>
                      <input
                        type="file"
                        accept="image/*"
                        onChange={handleLocalFileUpload}
                        className="hidden"
                      />
                    </label>

                    {/* Direct mobile camera capture */}
                    <label className="flex-1 bg-[#593622] text-white rounded-xl p-2.5 flex items-center justify-center gap-2 hover:bg-[#402414] cursor-pointer shadow-3xs font-black uppercase text-[11px] tracking-wider transition">
                      <Camera size={14} />
                      <span>Mobile Cam</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={handleLocalFileUpload}
                        className="hidden"
                      />
                    </label>
                  </div>

                  {/* Realtime webcam capturing */}
                  {!isWebcamActive ? (
                    <button
                      type="button"
                      onClick={startWebcam}
                      className="w-full bg-stone-100 border border-stone-250 hover:bg-stone-150 text-stone-700 font-bold text-[11px] uppercase tracking-wider p-2.5 rounded-xl flex items-center justify-center gap-2 transition"
                    >
                      <Video size={14} className="text-[#593622]" />
                      <span>Start Live Viewfinder</span>
                    </button>
                  ) : (
                    <div className="bg-stone-950 rounded-xl overflow-hidden relative border border-stone-900 aspect-video flex flex-col justify-end">
                      {webcamError ? (
                        <div className="p-3 text-[10px] text-red-400 font-bold text-center flex flex-col items-center justify-center h-full">
                          <span>{webcamError}</span>
                          <button
                            type="button"
                            onClick={stopWebcam}
                            className="mt-2 p-1 px-3 bg-white text-stone-900 rounded-lg text-[9px] uppercase font-black"
                          >
                            Dismiss
                          </button>
                        </div>
                      ) : (
                        <>
                          <video
                            ref={videoRef}
                            autoPlay
                            playsInline
                            className="absolute inset-0 object-cover w-full h-full scale-x-[-1]"
                          />
                          <div className="absolute top-2 right-2 bg-black/65 p-0.5 px-2 rounded-md font-mono text-[9px] text-stone-300 font-bold tracking-widest animate-pulse flex items-center gap-1 select-none">
                            <span className="h-1.5 w-1.5 bg-red-600 rounded-full inline-block" /> LIVE
                          </div>
                          <div className="absolute bottom-2 left-2 right-2 flex gap-1.5 z-10">
                            <button
                              type="button"
                              onClick={captureSnapshot}
                              className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white p-2 rounded-lg font-black uppercase text-[10px] tracking-wider shadow"
                            >
                              📸 SNAP &amp; UPLOAD
                            </button>
                            <button
                              type="button"
                              onClick={stopWebcam}
                              className="bg-red-700 hover:bg-red-800 text-white p-2 px-3 rounded-lg font-bold text-[10px] uppercase shadow"
                            >
                              Cancel
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* URL paste fallback */}
              <details className="group bg-stone-50 border border-stone-250/70 rounded-xl overflow-hidden text-xs">
                <summary className="p-2 font-bold text-stone-500 hover:text-stone-800 cursor-pointer select-none flex items-center justify-between text-[10px] uppercase tracking-wide">
                  <span>🔗 Paste picture link</span>
                  <span className="group-open:rotate-180 transition-transform">▼</span>
                </summary>
                
                <div className="p-3 border-t bg-stone-100/50 space-y-2.5">
                  <input
                    type="text"
                    value={newImgUrl}
                    onChange={(e) => setNewImgUrl(e.target.value)}
                    placeholder="https://images.unsplash.com/photo-..."
                    className="w-full p-2 bg-white border border-stone-250 focus:outline-none focus:border-[#593622] rounded-lg font-semibold text-stone-850"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setNewImgUrl('https://images.unsplash.com/photo-1595428774223-ef52624120d2')}
                      className="p-1 px-2.5 bg-white border rounded text-[9px] font-bold text-stone-700 active:bg-stone-50"
                    >
                      Use preset
                    </button>
                    <button
                      type="button"
                      onClick={handleAddImage}
                      className="ml-auto bg-[#593622] text-white hover:bg-[#402414] px-4 py-1 font-black text-[10px] uppercase rounded-lg shadow transition"
                    >
                      Append URL Link
                    </button>
                  </div>
                </div>
              </details>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t text-xs">
              <button
                onClick={() => {
                  stopWebcam();
                  setShowImgModal(false);
                }}
                className="px-3.5 py-1.5 rounded-lg border text-stone-500 font-bold hover:bg-stone-50"
              >
                Close form
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dispatch Confirmation Modal */}
      {showDispatchModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-white rounded-2xl p-6 max-w-lg w-full shadow-2xl border border-stone-200 space-y-4"
          >
            <div className="flex items-start justify-between gap-3 border-b border-stone-100 pb-3">
              <div className="flex items-center gap-2 text-emerald-700">
                <CheckCircle2 size={22} />
                <h3 className="font-bold text-lg text-stone-900 font-sans">
                  Confirm Order Dispatch
                </h3>
              </div>
              <button
                onClick={() => setShowDispatchModal(false)}
                className="text-stone-400 hover:text-stone-600 p-1 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>

            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900 font-medium">
              Confirm that this order has physically left the workshop and is now dispatched?
            </div>

            <div className="space-y-3 text-xs text-stone-700">
              <div>
                <label className="block text-[11px] font-bold text-stone-700 mb-1">
                  Dispatch Date *
                </label>
                <input
                  type="date"
                  value={dispatchForm.dispatchDate}
                  onChange={(e) => setDispatchForm({ ...dispatchForm, dispatchDate: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-xl focus:border-emerald-600 focus:outline-none font-medium"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-stone-700 mb-1">
                    Delivery Person / Driver Name
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Rajesh Kumar"
                    value={dispatchForm.deliveryPersonName}
                    onChange={(e) => setDispatchForm({ ...dispatchForm, deliveryPersonName: e.target.value })}
                    className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-xl focus:border-emerald-600 focus:outline-none font-medium"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-stone-700 mb-1">
                    Contact Phone
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. +91 9876543210"
                    value={dispatchForm.deliveryPersonContact}
                    onChange={(e) => setDispatchForm({ ...dispatchForm, deliveryPersonContact: e.target.value })}
                    className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-xl focus:border-emerald-600 focus:outline-none font-medium"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-stone-700 mb-1">
                  Vehicle Registration Number
                </label>
                <input
                  type="text"
                  placeholder="e.g. MH 04 AB 1234"
                  value={dispatchForm.vehicleNumber}
                  onChange={(e) => setDispatchForm({ ...dispatchForm, vehicleNumber: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-xl focus:border-emerald-600 focus:outline-none font-medium"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-stone-700 mb-1">
                  Dispatch Notes / Transport Manifest
                </label>
                <textarea
                  rows={2}
                  placeholder="Add packaging or dispatch notes..."
                  value={dispatchForm.dispatchNotes}
                  onChange={(e) => setDispatchForm({ ...dispatchForm, dispatchNotes: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-xl focus:border-emerald-600 focus:outline-none font-medium"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-stone-100">
              <button
                onClick={() => setShowDispatchModal(false)}
                className="px-4 py-2 rounded-xl text-stone-600 font-bold hover:bg-stone-100 transition text-xs"
              >
                Cancel
              </button>
              <button
                disabled={isAdvancing}
                onClick={handleConfirmDispatch}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold transition text-xs flex items-center gap-1.5 shadow-sm cursor-pointer"
              >
                <CheckCircle2 size={14} /> Confirm &amp; Mark Dispatched
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </div>
  );
}
