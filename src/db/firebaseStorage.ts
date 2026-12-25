/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { storage, auth } from './firebase';
import {
  ref,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
  listAll,
  getMetadata,
  UploadTask,
} from 'firebase/storage';

export interface CNCFileUploadResult {
  fileName: string;
  fileUrl: string;
  storagePath: string;
  fileSize: number;
  uploadedAt: string;
  // Backward compatibility fields
  name: string;
  url: string;
  size: number;
  isCloudStorage: boolean;
  design_file?: string;
  design_file_name?: string;
  design_file_url?: string;
  design_file_size?: number;
  design_file_uploaded_at?: string;
}

export interface UploadProgressInfo {
  percent: number;
  bytesTransferred: number;
  totalBytes: number;
}

const SUPPORTED_CNC_EXTENSIONS = ['.dxf', '.nc'];
const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50MB limit

/**
 * Validates whether a file is an acceptable CNC program file (.dxf or .nc)
 * and verifies that it does not exceed the maximum file size.
 */
export function validateCNCProgramFile(file: File): { isValid: boolean; error?: string } {
  if (!file) {
    return { isValid: false, error: 'No file selected.' };
  }

  const name = (file.name || '').toLowerCase();
  const hasValidExt = SUPPORTED_CNC_EXTENSIONS.some((ext) => name.endsWith(ext));

  if (!hasValidExt) {
    return {
      isValid: false,
      error: 'Unsupported file format. Please upload only .dxf or .nc CNC program files.',
    };
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      isValid: false,
      error: 'File size exceeds 50MB limit. Please upload a smaller .dxf or .nc file.',
    };
  }

  return { isValid: true };
}

/**
 * Diagnoses Firebase Storage errors and translates them into actionable user messages.
 */
export function diagnoseStorageError(error: any): string {
  if (!error) return 'Upload failed. Please try again.';

  const code = error.code || '';
  const message = error.message || '';

  if (code === 'auth/not-authenticated' || error.name === 'FirebaseAuthRequiredError') {
    return 'Authentication required: An active Firebase session is required to upload files to Cloud Storage. Please sign in with your authorized workshop account (Email & Password or Google).';
  }
  if (code === 'storage/unauthorized') {
    return 'Permission denied (storage/unauthorized): Firebase Storage security rules rejected this action. Ensure your account is active, assigned to this CNC job (or has CNC Manager/Admin access), and that the hardened storage.rules are published.';
  }
  if (code === 'storage/canceled') {
    return 'Upload was canceled.';
  }
  if (code === 'storage/retry-limit-exceeded' || code === 'storage/cannot-slice-blob') {
    return 'Upload timed out. Firebase Storage may be unreachable or the network connection dropped. Click Retry to try again.';
  }
  if (code === 'storage/unknown' || message.includes('404') || message.includes('NoSuchBucket')) {
    return "Firebase Storage bucket is not found or not yet enabled for project 'myworkshop-orderflow'. Please enable Storage in Firebase Console (Build > Storage > Get Started).";
  }
  if (code === 'storage/quota-exceeded') {
    return 'Storage quota exceeded for your Firebase project.';
  }
  if (code === 'storage/invalid-checksum') {
    return 'File checksum mismatch. Please try uploading the file again.';
  }

  return message || 'An unexpected error occurred during upload. Please retry.';
}

/**
 * Uploads a CNC program file (.dxf / .nc) directly to Firebase Storage using uploadBytesResumable.
 * Does NOT convert to base64 or perform unnecessary processing.
 *
 * Storage path format: cnc-programs/{jobId}/{timestamp}_{fileName}
 */
export function uploadCNCProgramFile(
  file: File,
  jobId: string,
  options?: {
    onProgress?: (progress: UploadProgressInfo) => void;
    onTaskCreated?: (task: UploadTask) => void;
  }
): Promise<CNCFileUploadResult> {
  const validation = validateCNCProgramFile(file);
  if (!validation.isValid) {
    return Promise.reject(new Error(validation.error || 'Invalid file.'));
  }

  if (!auth.currentUser) {
    const authErr: any = new Error(
      'Authentication required: An active Firebase Authentication session is required to upload files to Firebase Storage. Please sign in with your authorized workshop account.'
    );
    authErr.code = 'auth/not-authenticated';
    authErr.name = 'FirebaseAuthRequiredError';
    return Promise.reject(authErr);
  }

  // Sanitize path names
  const cleanName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeJobId = (jobId || 'new_job').replace(/[^a-zA-Z0-9_-]/g, '_');
  const timestamp = Date.now();
  const storagePath = `cnc-programs/${safeJobId}/${timestamp}_${cleanName}`;
  const storageRef = ref(storage, storagePath);

  const isDxf = file.name.toLowerCase().endsWith('.dxf');
  const contentType = isDxf ? 'application/dxf' : 'text/plain';

  return new Promise((resolve, reject) => {
    try {
      const uploadTask = uploadBytesResumable(storageRef, file, {
        contentType,
        customMetadata: {
          originalName: file.name,
          jobId: safeJobId,
          fileSize: String(file.size),
          uploadedAt: new Date().toISOString(),
          uploadedByUid: auth.currentUser.uid,
        },
      });

      if (options?.onTaskCreated) {
        options.onTaskCreated(uploadTask);
      }

      uploadTask.on(
        'state_changed',
        (snapshot) => {
          if (snapshot.totalBytes > 0 && options?.onProgress) {
            const percent = Math.min(
              100,
              Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)
            );
            options.onProgress({
              percent,
              bytesTransferred: snapshot.bytesTransferred,
              totalBytes: snapshot.totalBytes,
            });
          }
        },
        (error) => {
          const userMessage = diagnoseStorageError(error);
          console.error('[Firebase Storage] Upload failed:', error.code, error.message);
          const customErr = new Error(userMessage);
          (customErr as any).code = error.code;
          reject(customErr);
        },
        async () => {
          try {
            const downloadUrl = await getDownloadURL(uploadTask.snapshot.ref);
            const isoTimestamp = new Date().toISOString();

            if (options?.onProgress) {
              options.onProgress({
                percent: 100,
                bytesTransferred: file.size,
                totalBytes: file.size,
              });
            }

            resolve({
              fileName: file.name,
              fileUrl: downloadUrl,
              storagePath,
              fileSize: file.size,
              uploadedAt: isoTimestamp,
              // Backward compatibility aliases
              name: file.name,
              url: downloadUrl,
              size: file.size,
              isCloudStorage: true,
              design_file: file.name,
              design_file_name: file.name,
              design_file_url: downloadUrl,
              design_file_size: file.size,
              design_file_uploaded_at: isoTimestamp,
            });
          } catch (urlErr: any) {
            console.error('[Firebase Storage] Failed to get download URL:', urlErr);
            reject(new Error(diagnoseStorageError(urlErr)));
          }
        }
      );
    } catch (err: any) {
      console.error('[Firebase Storage] Immediate upload initialization failure:', err);
      reject(new Error(diagnoseStorageError(err)));
    }
  });
}

/**
 * Opens the uploaded file directly in a new browser tab.
 */
export function openCNCProgramFile(fileUrl: string): void {
  if (!fileUrl) return;
  window.open(fileUrl, '_blank', 'noopener,noreferrer');
}

/**
 * Downloads a CNC program file (.dxf or .nc) onto the user's local machine.
 */
export function downloadCNCProgramFile(fileUrl: string, fileName?: string): void {
  if (!fileUrl) return;

  const targetName = fileName || 'cnc_program.nc';

  // Handle blob or data URL
  if (fileUrl.startsWith('data:') || fileUrl.startsWith('blob:')) {
    const a = document.createElement('a');
    a.href = fileUrl;
    a.download = targetName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return;
  }

  // Handle remote Firebase Storage download URL
  fetch(fileUrl)
    .then((response) => {
      if (!response.ok) throw new Error('Network fetch response not ok');
      return response.blob();
    })
    .then((blob) => {
      const blobUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = targetName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => window.URL.revokeObjectURL(blobUrl), 2000);
    })
    .catch((err) => {
      console.warn('Direct blob download failed, falling back to anchor click:', err);
      const a = document.createElement('a');
      a.href = fileUrl;
      a.download = targetName;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    });
}

/**
 * Safely deletes a file from Firebase Storage given its storage path or full download URL.
 */
export async function deleteCNCProgramFileFromStorage(storagePathOrUrl: string): Promise<boolean> {
  if (!storagePathOrUrl) return false;

  try {
    let fileRef;
    if (storagePathOrUrl.startsWith('http://') || storagePathOrUrl.startsWith('https://')) {
      if (!storagePathOrUrl.includes('firebasestorage.googleapis.com')) {
        return false;
      }
      fileRef = ref(storage, storagePathOrUrl);
    } else {
      fileRef = ref(storage, storagePathOrUrl);
    }

    await deleteObject(fileRef);
    return true;
  } catch (err: any) {
    // If already deleted or not found (404), treat as benign
    if (err?.code === 'storage/object-not-found') {
      return true;
    }
    console.warn('Could not delete old file from Firebase Storage:', err?.message || err);
    return false;
  }
}

/**
 * Uploads an individual CNC program file (.dxf / .nc) to Firebase Storage
 * under path: cnc-programs/{jobId}/{fileId}/{fileName}
 * Uses uploadBytesResumable directly from browser with progress and cancel support.
 */
export function uploadJobProgramFile(
  file: File,
  jobId: string,
  fileId: string,
  options?: {
    onProgress?: (progress: UploadProgressInfo) => void;
    onTaskCreated?: (task: UploadTask) => void;
  }
): Promise<{ fileUrl: string; storagePath: string; size: number; fileName: string; extension: string }> {
  const validation = validateCNCProgramFile(file);
  if (!validation.isValid) {
    return Promise.reject(new Error(validation.error || 'Invalid file format.'));
  }

  if (!auth.currentUser) {
    const authErr: any = new Error(
      'Authentication required: An active Firebase Authentication session is required to upload files to Firebase Storage. Please sign in with your authorized workshop account.'
    );
    authErr.code = 'auth/not-authenticated';
    authErr.name = 'FirebaseAuthRequiredError';
    return Promise.reject(authErr);
  }

  const cleanName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeJobId = (jobId || 'new_job').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeFileId = (fileId || 'file_' + Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');
  const storagePath = `cnc-programs/${safeJobId}/${safeFileId}/${cleanName}`;
  const storageRef = ref(storage, storagePath);

  const isDxf = file.name.toLowerCase().endsWith('.dxf');
  const contentType = isDxf ? 'application/dxf' : 'text/plain';

  return new Promise((resolve, reject) => {
    try {
      const uploadTask = uploadBytesResumable(storageRef, file, {
        contentType,
        customMetadata: {
          originalName: file.name,
          jobId: safeJobId,
          fileId: safeFileId,
          fileSize: String(file.size),
          uploadedAt: new Date().toISOString(),
          uploadedByUid: auth.currentUser.uid,
        },
      });

      if (options?.onTaskCreated) {
        options.onTaskCreated(uploadTask);
      }

      uploadTask.on(
        'state_changed',
        (snapshot) => {
          if (snapshot.totalBytes > 0 && options?.onProgress) {
            const percent = Math.min(
              100,
              Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)
            );
            options.onProgress({
              percent,
              bytesTransferred: snapshot.bytesTransferred,
              totalBytes: snapshot.totalBytes,
            });
          }
        },
        (error) => {
          const userMessage = diagnoseStorageError(error);
          console.error('[Firebase Storage] Program file upload failed:', error.code, error.message);
          const customErr = new Error(userMessage);
          (customErr as any).code = error.code;
          reject(customErr);
        },
        async () => {
          try {
            const downloadUrl = await getDownloadURL(uploadTask.snapshot.ref);
            if (options?.onProgress) {
              options.onProgress({
                percent: 100,
                bytesTransferred: file.size,
                totalBytes: file.size,
              });
            }
            resolve({
              fileUrl: downloadUrl,
              storagePath,
              size: file.size,
              fileName: file.name,
              extension: isDxf ? '.dxf' : '.nc',
            });
          } catch (urlErr) {
            console.error('[Firebase Storage] Failed to get download URL:', urlErr);
            reject(new Error(diagnoseStorageError(urlErr)));
          }
        }
      );
    } catch (err) {
      console.error('[Firebase Storage] Direct upload start error:', err);
      reject(new Error(diagnoseStorageError(err)));
    }
  });
}

const SUPPORTED_JOB_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'] as const;
const NORMALIZED_UPLOAD_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const SUPPORTED_JOB_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/png',
  'image/x-png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
]);
const MAX_JOB_IMAGE_SIZE_BYTES = 15 * 1024 * 1024; // 15MB per image
const MAX_NORMALIZABLE_IMAGE_BYTES = 35 * 1024 * 1024; // Upper safety bound for client-side mobile conversion/compression

export type NormalizedJobImageMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type DetectedImageFormat = NormalizedJobImageMime | 'image/heic';

export function normalizeMobileImageMimeType(rawMime?: string | null): string {
  const mime = (rawMime || '').trim().toLowerCase().split(';')[0].trim();
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    return '';
  }
  if (mime === 'image/jpg' || mime === 'image/pjpeg') return 'image/jpeg';
  if (mime === 'image/x-png') return 'image/png';
  if (mime === 'image/heif' || mime === 'image/heic-sequence' || mime === 'image/heif-sequence') {
    return 'image/heic';
  }
  return mime;
}

function getFileExtensionLower(fileName: string): string {
  const trimmed = (fileName || '').trim().toLowerCase();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) return '';
  return trimmed.slice(lastDot);
}

/**
 * Inspects actual binary magic bytes of an image header rather than trusting filename extensions.
 * Returns null if bytes are all-zero/empty (e.g. lightweight synthetic mocks) or unrecognized,
 * and returns 'UNSUPPORTED_BINARY' when bytes match a known non-image or disallowed format (PDF/ZIP/EXE/GIF/SVG).
 */
export function detectImageFormatFromBytes(
  bytes: Uint8Array
): DetectedImageFormat | 'UNSUPPORTED_BINARY' | null {
  if (!bytes || bytes.length < 4) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WEBP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // ISO Base Media File Format (HEIC / HEIF): ....ftyp<brand>
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brandChars = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    const tailBrands =
      bytes.length >= 16
        ? String.fromCharCode(...Array.from(bytes.slice(8, Math.min(bytes.length, 32)))).toLowerCase()
        : brandChars;
    if (
      ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heis', 'hevm', 'hevs'].some(
        (b) => brandChars === b || tailBrands.includes(b)
      )
    ) {
      return 'image/heic';
    }
  }

  // Explicitly reject disguised executables, documents, archives, GIFs, or SVG XML payloads
  if (
    // %PDF
    (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) ||
    // MZ (Windows PE/EXE)
    (bytes[0] === 0x4d && bytes[1] === 0x5a) ||
    // ELF
    (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) ||
    // PK\x03\x04 (ZIP/DOCX/XLSX)
    (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) ||
    // GIF8
    (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
  ) {
    return 'UNSUPPORTED_BINARY';
  }

  const asciiPrefix = String.fromCharCode(...Array.from(bytes.slice(0, Math.min(bytes.length, 24))))
    .trimStart()
    .toLowerCase();
  if (asciiPrefix.startsWith('<svg') || asciiPrefix.startsWith('<?xml') || asciiPrefix.startsWith('<!doctype')) {
    return 'UNSUPPORTED_BINARY';
  }

  return null;
}

function buildNormalizedImageFileName(originalName: string, mime: NormalizedJobImageMime): string {
  const targetExt = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
  const raw = (originalName || '').trim();
  if (!raw) {
    return `cnc_job_photo_${Date.now()}${targetExt}`;
  }
  const lastDot = raw.lastIndexOf('.');
  const existingExt = lastDot > 0 ? raw.slice(lastDot).toLowerCase() : '';
  const stem = (lastDot > 0 ? raw.slice(0, lastDot) : raw).slice(0, 170) || `cnc_photo_${Date.now()}`;
  if (
    (mime === 'image/jpeg' && (existingExt === '.jpg' || existingExt === '.jpeg')) ||
    (mime === 'image/png' && existingExt === '.png') ||
    (mime === 'image/webp' && existingExt === '.webp')
  ) {
    return `${stem}${existingExt}`;
  }
  return `${stem}${targetExt}`;
}

async function readFileHeaderBytes(file: Blob, maxBytes = 32): Promise<Uint8Array | null> {
  try {
    const slice = file.slice(0, maxBytes);
    if (typeof slice.arrayBuffer === 'function') {
      const buf = await slice.arrayBuffer();
      return new Uint8Array(buf);
    }
    return null;
  } catch {
    return null;
  }
}

async function convertImageFileToNormalizedJpeg(
  file: File,
  options?: { maxDimension?: number; maxBytes?: number }
): Promise<File> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error(
      `HEIC/HEIF image "${file.name}" cannot be converted outside a browser environment. Please upload JPG, PNG, or WEBP.`
    );
  }

  let drawable: { width: number; height: number; source: CanvasImageSource; cleanup: () => void } | null = null;

  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      drawable = {
        width: bitmap.width,
        height: bitmap.height,
        source: bitmap,
        cleanup: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      drawable = null;
    }
  }

  if (!drawable) {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = objectUrl;
      });
      drawable = {
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        source: img,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      };
    } catch {
      URL.revokeObjectURL(objectUrl);
      throw new Error(
        `HEIC/HEIF image "${file.name}" could not be decoded on this browser. Please select JPG, PNG, or WEBP (or set iPhone Camera > Formats to "Most Compatible").`
      );
    }
  }

  try {
    const maxDim = options?.maxDimension ?? 2560;
    const scale =
      drawable.width > maxDim || drawable.height > maxDim
        ? Math.min(maxDim / drawable.width, maxDim / drawable.height)
        : 1;
    const targetW = Math.max(1, Math.round(drawable.width * scale));
    const targetH = Math.max(1, Math.round(drawable.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable for image normalization.');
    }
    // Fill white background before JPEG conversion so transparent images never render black
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(drawable.source, 0, 0, targetW, targetH);

    const maxBytes = options?.maxBytes ?? MAX_JOB_IMAGE_SIZE_BYTES;
    for (const quality of [0.9, 0.8, 0.68, 0.55]) {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', quality)
      );
      if (blob && blob.size <= maxBytes) {
        const normalizedName = buildNormalizedImageFileName(file.name, 'image/jpeg');
        return new File([blob], normalizedName, {
          type: 'image/jpeg',
          lastModified: file.lastModified || Date.now(),
        });
      }
    }

    throw new Error(`Normalized image "${file.name}" still exceeds the 15MB limit.`);
  } finally {
    drawable.cleanup();
  }
}

export function validateCNCJobImageFile(
  file: File,
  options?: { allowHeic?: boolean; allowOversizeForCompression?: boolean }
): { isValid: boolean; contentType?: DetectedImageFormat; error?: string } {
  if (!file) {
    return { isValid: false, error: 'No image file selected.' };
  }

  if (typeof file.size === 'number' && file.size === 0) {
    return {
      isValid: false,
      error: `Image "${file.name || 'selected file'}" is empty (0 bytes). If it is stored in iCloud/Google Photos, download it first and retry.`,
    };
  }

  const nameLower = (file.name || '').trim().toLowerCase();
  const ext = getFileExtensionLower(nameLower);
  const matchedExt = SUPPORTED_JOB_IMAGE_EXTENSIONS.find((candidate) => nameLower.endsWith(candidate));
  const rawMimeLower = (file.type || '').trim().toLowerCase().split(';')[0].trim();
  const normalizedMime = normalizeMobileImageMimeType(rawMimeLower);

  // Reject explicit non-image MIME types (e.g. application/x-msdownload, application/pdf)
  if (
    rawMimeLower &&
    rawMimeLower !== 'application/octet-stream' &&
    rawMimeLower !== 'binary/octet-stream' &&
    !SUPPORTED_JOB_IMAGE_MIME_TYPES.has(rawMimeLower)
  ) {
    return {
      isValid: false,
      error: `Unsupported image MIME type (${file.type}) for "${file.name}". Please upload JPG, JPEG, PNG, WEBP, or HEIC images.`,
    };
  }

  // Reject explicit non-image extensions like .dxf, .nc, .pdf, .exe
  if (ext && !matchedExt) {
    return {
      isValid: false,
      error: `Unsupported image format "${file.name}". Please upload JPG, JPEG, PNG, WEBP, or HEIC images.`,
    };
  }

  // Android Photo Picker / mobile content URIs may omit the file extension while supplying a valid image MIME type
  if (!matchedExt && !normalizedMime) {
    return {
      isValid: false,
      error: `Unsupported image format "${file.name}". Please upload JPG, JPEG, PNG, WEBP, or HEIC images.`,
    };
  }

  if (options?.allowHeic === false && (matchedExt === '.heic' || matchedExt === '.heif' || normalizedMime === 'image/heic')) {
    return {
      isValid: false,
      error: `HEIC image "${file.name}" must be converted to JPEG before upload.`,
    };
  }

  const maxSize = options?.allowOversizeForCompression ? MAX_NORMALIZABLE_IMAGE_BYTES : MAX_JOB_IMAGE_SIZE_BYTES;
  if (file.size > maxSize) {
    return {
      isValid: false,
      error: `Image "${file.name}" exceeds the ${options?.allowOversizeForCompression ? '35MB' : '15MB'} size limit.`,
    };
  }

  const resolvedContentType: DetectedImageFormat =
    normalizedMime === 'image/heic' || matchedExt === '.heic' || matchedExt === '.heif'
      ? 'image/heic'
      : normalizedMime === 'image/png' || matchedExt === '.png'
      ? 'image/png'
      : normalizedMime === 'image/webp' || matchedExt === '.webp'
      ? 'image/webp'
      : 'image/jpeg';

  return { isValid: true, contentType: resolvedContentType };
}

/**
 * Inspects binary magic bytes, converts iPhone/Android HEIC/HEIF photos (or >15MB mobile photos)
 * into browser-universal JPEG when needed, and guarantees normalized File name & MIME type
 * matching Firebase Storage rules (`image/(jpeg|jpg|png|webp)`).
 */
export async function prepareCNCJobImageForUpload(
  file: File
): Promise<{ file: File; contentType: NormalizedJobImageMime; fileName: string; wasConverted: boolean }> {
  const initialCheck = validateCNCJobImageFile(file, {
    allowHeic: true,
    allowOversizeForCompression: typeof document !== 'undefined',
  });

  const headerBytes = await readFileHeaderBytes(file, 32);
  const detectedFromBytes = headerBytes ? detectImageFormatFromBytes(headerBytes) : null;

  if (detectedFromBytes === 'UNSUPPORTED_BINARY') {
    throw new Error(
      `Invalid file content in "${file.name}". Only real JPG, PNG, WEBP, or HEIC images are permitted.`
    );
  }

  // If binary signature is recognized, trust actual image format over missing/wrong mobile filename or MIME
  if (!initialCheck.isValid && (!detectedFromBytes || file.size > MAX_NORMALIZABLE_IMAGE_BYTES)) {
    throw new Error(initialCheck.error || `Unsupported image "${file.name}".`);
  }

  const actualFormat: DetectedImageFormat =
    detectedFromBytes || initialCheck.contentType || 'image/jpeg';

  let workingFile = file;
  let finalMime: NormalizedJobImageMime;
  let wasConverted = false;

  if (actualFormat === 'image/heic' || workingFile.size > MAX_JOB_IMAGE_SIZE_BYTES) {
    workingFile = await convertImageFileToNormalizedJpeg(workingFile);
    finalMime = 'image/jpeg';
    wasConverted = true;
  } else {
    finalMime = actualFormat;
  }

  if (workingFile.size > MAX_JOB_IMAGE_SIZE_BYTES) {
    throw new Error(`Image "${file.name}" exceeds the 15MB size limit.`);
  }

  const normalizedFileName = buildNormalizedImageFileName(workingFile.name || file.name, finalMime);
  const currentExt = getFileExtensionLower(workingFile.name || '');

  if (
    workingFile.type !== finalMime ||
    workingFile.name !== normalizedFileName ||
    !NORMALIZED_UPLOAD_EXTENSIONS.has(currentExt)
  ) {
    if (typeof File !== 'undefined') {
      workingFile = new File([workingFile], normalizedFileName, {
        type: finalMime,
        lastModified: workingFile.lastModified || Date.now(),
      });
    }
  }

  return {
    file: workingFile,
    contentType: finalMime,
    fileName: normalizedFileName,
    wasConverted,
  };
}

export interface CNCJobImageUploadResult {
  id: string;
  fileName: string;
  contentType: string;
  storagePath: string;
  imageUrl: string;
  size: number;
  uploadedAt: string;
}

/**
 * Uploads an individual CNC job image (JPG, JPEG, PNG, WEBP, or normalized HEIC -> JPEG)
 * to Firebase Storage under dedicated path: cnc-job-images/{jobId}/{imageId}_{fileName}
 * Kept completely separate from cnc-programs/.
 */
export async function uploadCNCJobImage(
  file: File,
  jobId: string,
  imageId: string,
  options?: {
    onProgress?: (progress: UploadProgressInfo) => void;
    onTaskCreated?: (task: UploadTask) => void;
  }
): Promise<CNCJobImageUploadResult> {
  const prepared = await prepareCNCJobImageForUpload(file);
  const normalizedFile = prepared.file;
  const contentType = prepared.contentType;
  const finalFileName = prepared.fileName;

  if (!auth.currentUser && typeof auth.authStateReady === 'function') {
    await auth.authStateReady().catch(() => {});
  }

  if (!auth.currentUser) {
    const authErr: any = new Error(
      'Authentication required: An active Firebase Authentication session is required to upload job images to Firebase Storage.'
    );
    authErr.code = 'auth/not-authenticated';
    authErr.name = 'FirebaseAuthRequiredError';
    authErr.firebaseStage = 'auth';
    throw authErr;
  }

  // Ensure mobile Safari/Chrome backgrounded tabs have a fresh Firebase Auth ID token before Storage upload
  try {
    if (typeof auth.currentUser.getIdToken === 'function') {
      await auth.currentUser.getIdToken();
    }
  } catch (tokenErr: any) {
    const authErr: any = new Error(
      'Your sign-in session expired on this device. Please sign in again and retry the image upload.'
    );
    authErr.code = tokenErr?.code || 'auth/user-token-expired';
    authErr.firebaseStage = 'auth';
    throw authErr;
  }

  const cleanName = finalFileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-180) || `image_${Date.now()}.jpg`;
  const safeJobId = (jobId || 'new_job').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const safeImageId = (imageId || `img_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const storagePath = `cnc-job-images/${safeJobId}/${safeImageId}_${cleanName}`;
  const storageRef = ref(storage, storagePath);

  return new Promise((resolve, reject) => {
    try {
      const uploadTask = uploadBytesResumable(storageRef, normalizedFile, {
        contentType,
        customMetadata: {
          originalName: finalFileName.slice(0, 200),
          jobId: safeJobId,
          imageId: safeImageId,
          fileSize: String(normalizedFile.size),
          uploadedAt: new Date().toISOString(),
          uploadedByUid: auth.currentUser.uid,
        },
      });

      if (options?.onTaskCreated) {
        options.onTaskCreated(uploadTask);
      }

      uploadTask.on(
        'state_changed',
        (snapshot) => {
          if (snapshot.totalBytes > 0 && options?.onProgress) {
            const percent = Math.min(
              100,
              Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)
            );
            options.onProgress({
              percent,
              bytesTransferred: snapshot.bytesTransferred,
              totalBytes: snapshot.totalBytes,
            });
          }
        },
        (error) => {
          const userMessage = diagnoseStorageError(error);
          console.error('[Firebase Storage] CNC Job image upload failed:', error.code, error.message);
          const customErr = new Error(userMessage);
          (customErr as any).code = error.code;
          (customErr as any).firebaseStage = 'storage';
          reject(customErr);
        },
        async () => {
          try {
            const imageUrl = await getDownloadURL(uploadTask.snapshot.ref);
            const uploadedAt = new Date().toISOString();
            if (options?.onProgress) {
              options.onProgress({
                percent: 100,
                bytesTransferred: normalizedFile.size,
                totalBytes: normalizedFile.size,
              });
            }
            resolve({
              id: safeImageId,
              fileName: finalFileName,
              contentType,
              storagePath,
              imageUrl,
              size: normalizedFile.size,
              uploadedAt,
            });
          } catch (urlErr: any) {
            console.error('[Firebase Storage] Failed to get job image download URL:', urlErr);
            const customErr = new Error(diagnoseStorageError(urlErr));
            (customErr as any).code = urlErr?.code;
            (customErr as any).firebaseStage = 'storage';
            reject(customErr);
          }
        }
      );
    } catch (err: any) {
      console.error('[Firebase Storage] Job image upload start error:', err);
      const customErr = new Error(diagnoseStorageError(err));
      (customErr as any).code = err?.code;
      (customErr as any).firebaseStage = 'storage';
      reject(customErr);
    }
  });
}

/**
 * Lists CNC job images already uploaded to Firebase Storage under cnc-job-images/{jobId}/
 * (used to recover/display images if an earlier upload succeeded before Firestore saved).
 */
export async function listCNCJobImagesFromStorage(
  jobId: string
): Promise<CNCJobImageUploadResult[]> {
  if (!auth.currentUser || !jobId) return [];
  const safeJobId = jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const folderRef = ref(storage, `cnc-job-images/${safeJobId}`);

  try {
    const listed = await listAll(folderRef);
    const items = listed.items.slice(0, 20);
    const resolved = await Promise.all(
      items.map(async (itemRef, idx): Promise<CNCJobImageUploadResult | null> => {
        try {
          const [imageUrl, meta] = await Promise.all([
            getDownloadURL(itemRef),
            getMetadata(itemRef).catch(() => null),
          ]);
          const rawName = itemRef.name || '';
          const matchPrefix = rawName.match(/^(img_[a-zA-Z0-9_-]+)_(.+)$/);
          const fileName =
            meta?.customMetadata?.originalName ||
            (matchPrefix ? matchPrefix[2] : rawName) ||
            `job_image_${idx + 1}.jpg`;
          const lower = fileName.toLowerCase();
          if (!SUPPORTED_JOB_IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
            return null;
          }
          const imageId =
            meta?.customMetadata?.imageId ||
            (matchPrefix ? matchPrefix[1] : `img_rec_${idx}`);
          const sizeFromMeta = meta?.customMetadata?.fileSize
            ? Number(meta.customMetadata.fileSize)
            : undefined;
          const size = Number.isFinite(sizeFromMeta)
            ? Number(sizeFromMeta)
            : Number(meta?.size || 0);
          const contentType =
            meta?.contentType ||
            (lower.endsWith('.png')
              ? 'image/png'
              : lower.endsWith('.webp')
              ? 'image/webp'
              : 'image/jpeg');
          const uploadedAt =
            meta?.customMetadata?.uploadedAt ||
            meta?.timeCreated ||
            new Date().toISOString();

          return {
            id: imageId,
            fileName,
            contentType,
            storagePath: itemRef.fullPath,
            imageUrl,
            size,
            uploadedAt,
          };
        } catch {
          return null;
        }
      })
    );

    return resolved
      .filter((item): item is CNCJobImageUploadResult => item !== null)
      .sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt));
  } catch (err) {
    console.warn('[Firebase Storage] Could not list cnc-job-images folder:', err);
    return [];
  }
}

/**
 * Deletes an uploaded CNC job image from Firebase Storage only if its path belongs to cnc-job-images/.
 */
export async function deleteCNCJobImageFromStorage(storagePath?: string): Promise<boolean> {
  if (!storagePath || !storagePath.startsWith('cnc-job-images/')) {
    return false;
  }
  return deleteCNCProgramFileFromStorage(storagePath);
}

export const CNC_INLINE_IMAGE_MAX_DATA_URL_LENGTH = 350_000;
export const CNC_INLINE_IMAGE_TOTAL_BUDGET_CHARS = 650_000;

export interface PreparedInlineCNCJobImage {
  file: File;
  fileName: string;
  contentType: 'image/jpeg';
  dataUrl: string;
  sizeBytes: number;
}

export function isInlineCNCJobImagePath(storagePath?: string | null): boolean {
  return typeof storagePath === 'string' && storagePath.startsWith('inline:');
}

export function isInlineCNCJobImageUrl(url?: string | null): boolean {
  if (typeof url !== 'string') return false;
  return (
    url.startsWith('data:image/jpeg;base64,') ||
    url.startsWith('data:image/png;base64,') ||
    url.startsWith('data:image/webp;base64,')
  );
}

function estimateBase64Bytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return 0;
  const b64 = dataUrl.slice(commaIdx + 1);
  return Math.max(0, Math.round((b64.length * 3) / 4));
}

function renderDrawableToJpegDataUrl(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  maxDim: number,
  quality: number
): string {
  let width = Math.max(1, srcWidth || 800);
  let height = Math.max(1, srcHeight || 600);
  if (width > maxDim || height > maxDim) {
    if (width > height) {
      height = Math.round((height * maxDim) / width);
      width = maxDim;
    } else {
      width = Math.round((width * maxDim) / height);
      height = maxDim;
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Image compression canvas is unavailable on this browser.');
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality);
}

/**
 * Compresses a selected/captured mobile or desktop photo into an inline JPEG data URL
 * using the same reliable approach as CRM Quotation product photos:
 *   1) maxDim 800px @ JPEG 0.65
 *   2) if > 110,000 chars (~80 KB), re-compress to maxDim 600px @ JPEG 0.50
 *   3) if > 220,000 chars, re-compress to maxDim 480px @ JPEG 0.42
 * Validates real image bytes first and rejects SVG/PDF/executables/corrupt files.
 */
export async function compressImageToInlineDataUrl(
  file: File
): Promise<PreparedInlineCNCJobImage> {
  if (!file || typeof file !== 'object') {
    throw new Error('Invalid image file selected.');
  }
  if (file.size === 0) {
    throw new Error(
      `Image "${file.name || 'photo'}" is empty (0 bytes). Please retake or select a valid photo.`
    );
  }

  const headerBytes = await readFileHeaderBytes(file, 32);
  const detected = headerBytes ? detectImageFormatFromBytes(headerBytes) : null;
  if (detected === 'UNSUPPORTED_BINARY') {
    throw new Error(
      `Invalid file content in "${file.name}". Only real JPG, PNG, WEBP, or HEIC images are permitted.`
    );
  }

  const initialCheck = validateCNCJobImageFile(file, {
    allowHeic: true,
    allowOversizeForCompression: true,
  });
  if (!initialCheck.isValid && !detected) {
    throw new Error(initialCheck.error || `Unsupported image "${file.name}".`);
  }

  if (typeof document === 'undefined' || typeof FileReader === 'undefined') {
    throw new Error('Image compression requires a browser environment.');
  }

  let drawable: { width: number; height: number; source: CanvasImageSource; cleanup: () => void } | null = null;

  // Try ImageBitmap first (great for large mobile camera shots & EXIF auto-orientation)
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      drawable = {
        width: bitmap.width,
        height: bitmap.height,
        source: bitmap,
        cleanup: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      drawable = null;
    }
  }

  // Fallback to FileReader.readAsDataURL + HTMLImageElement (exact CRM Quotation pattern)
  if (!drawable) {
    const rawDataUrl = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(typeof e.target?.result === 'string' ? e.target.result : '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
    if (!rawDataUrl) {
      throw new Error(`Could not read image "${file.name}". Please retake or choose another photo.`);
    }
    const imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new window.Image();
      img.onload = () => {
        if (!img.naturalWidth || !img.naturalHeight) {
          reject(new Error('Image dimensions missing'));
          return;
        }
        resolve(img);
      };
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = rawDataUrl;
    }).catch(() => {
      throw new Error(
        `Could not decode "${file.name}" on this browser. Please select JPG, PNG, or WEBP (or set iPhone Camera > Formats to "Most Compatible").`
      );
    });
    drawable = {
      width: imgEl.naturalWidth || imgEl.width || 800,
      height: imgEl.naturalHeight || imgEl.height || 600,
      source: imgEl,
      cleanup: () => {},
    };
  }

  try {
    let dataUrl = renderDrawableToJpegDataUrl(drawable.source, drawable.width, drawable.height, 800, 0.65);
    if (dataUrl.length > 110_000) {
      dataUrl = renderDrawableToJpegDataUrl(drawable.source, drawable.width, drawable.height, 600, 0.50);
    }
    if (dataUrl.length > 220_000) {
      dataUrl = renderDrawableToJpegDataUrl(drawable.source, drawable.width, drawable.height, 480, 0.42);
    }

    if (!dataUrl.startsWith('data:image/jpeg;base64,')) {
      throw new Error(`Failed to compress "${file.name}" into JPEG format.`);
    }
    if (dataUrl.length > CNC_INLINE_IMAGE_MAX_DATA_URL_LENGTH) {
      throw new Error(
        `Image "${file.name}" is still too large after compression. Please crop it or pick a smaller photo.`
      );
    }

    const fileName = buildNormalizedImageFileName(file.name, 'image/jpeg');
    const sizeBytes = estimateBase64Bytes(dataUrl);
    return {
      file,
      fileName,
      contentType: 'image/jpeg',
      dataUrl,
      sizeBytes,
    };
  } finally {
    drawable.cleanup();
  }
}
