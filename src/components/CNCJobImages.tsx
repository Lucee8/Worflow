/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import { CNCJobImage, User } from '../types';
import { auth } from '../db/firebase';
import {
  PreparedInlineCNCJobImage,
  compressImageToInlineDataUrl,
  isInlineCNCJobImageUrl,
  validateCNCJobImageFile,
} from '../db/firebaseStorage';
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  Image as ImageIcon,
  Loader2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';

export interface StagedCNCJobImage {
  tempId: string;
  file: File;
  previewUrl: string;
  inlineDataUrl?: string;
  fileName: string;
  size: number;
  contentType: string;
  progress?: number;
  status?: 'pending' | 'uploading' | 'error';
  error?: string;
}

interface CNCJobImagesProps {
  existingImages: CNCJobImage[];
  pendingImages: StagedCNCJobImage[];
  currentUser: User;
  readOnly?: boolean;
  isSaving?: boolean;
  maxImages?: number;
  uploadError?: string | null;
  onAddFiles: (files: File[]) => void;
  onAddPreparedImages?: (items: PreparedInlineCNCJobImage[]) => void;
  onRemoveExistingImage: (imageId: string) => void;
  onRemovePendingImage: (tempId: string) => void;
  onClearError?: () => void;
}

type UnifiedPreviewItem =
  | {
      kind: 'saved';
      key: string;
      src: string;
      fileName: string;
      size: number;
      uploadedAt?: string;
      uploadedBy?: string;
      statusLabel: string;
      externalUrl?: string;
    }
  | {
      kind: 'pending';
      key: string;
      src: string;
      fileName: string;
      size: number;
      statusLabel: string;
      externalUrl?: undefined;
    };

function formatImageSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const CNCJobImages: React.FC<CNCJobImagesProps> = ({
  existingImages,
  pendingImages,
  currentUser,
  readOnly = false,
  isSaving = false,
  maxImages = 20,
  uploadError = null,
  onAddFiles,
  onAddPreparedImages,
  onRemoveExistingImage,
  onRemovePendingImage,
  onClearError,
}) => {
  const inputId = useRef(`cnc-job-img-input-${Math.random().toString(36).slice(2, 9)}`).current;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isPreparingFiles, setIsPreparingFiles] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [copiedRules, setCopiedRules] = useState(false);

  const isRoleAuthorized = Boolean(
    currentUser &&
      ['super_admin', 'admin', 'cnc_manager', 'cnc_workshop', 'cnc_operator', 'operator'].includes(
        (currentUser.role || '').toLowerCase().replace(/[\s-]+/g, '_')
      )
  );
  const canManage = !readOnly && isRoleAuthorized && !isSaving && !isPreparingFiles;

  const totalCount = existingImages.length + pendingImages.length;

  const unifiedPreviewItems: UnifiedPreviewItem[] = [
    ...existingImages.map((img) => ({
      kind: 'saved' as const,
      key: img.id,
      src: img.imageUrl,
      fileName: img.fileName,
      size: img.size,
      uploadedAt: img.uploadedAt,
      uploadedBy: img.uploadedBy,
      statusLabel: 'Saved',
      externalUrl: isInlineCNCJobImageUrl(img.imageUrl) ? undefined : img.imageUrl,
    })),
    ...pendingImages.map((img) => ({
      kind: 'pending' as const,
      key: img.tempId,
      src: img.previewUrl,
      fileName: img.fileName,
      size: img.size,
      statusLabel:
        img.status === 'uploading'
          ? `Uploading ${img.progress ?? 0}%`
          : img.status === 'error'
          ? 'Upload Failed'
          : 'Ready to Save',
    })),
  ];

  useEffect(() => {
    if (previewIndex !== null && previewIndex >= unifiedPreviewItems.length) {
      setPreviewIndex(unifiedPreviewItems.length > 0 ? unifiedPreviewItems.length - 1 : null);
    }
  }, [previewIndex, unifiedPreviewItems.length]);

  const handleFilesInput = async (fileList: FileList | File[]) => {
    if (!canManage) return;
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;

    setValidationError(null);
    onClearError?.();

    const availableSlots = Math.max(0, maxImages - totalCount);
    if (availableSlots <= 0) {
      setValidationError(`Maximum of ${maxImages} images allowed per CNC job.`);
      return;
    }

    setIsPreparingFiles(true);
    const validFiles: File[] = [];
    const preparedInline: PreparedInlineCNCJobImage[] = [];
    const errors: string[] = [];

    try {
      for (const file of incoming) {
        if (preparedInline.length >= availableSlots || validFiles.length >= availableSlots) {
          errors.push(`Limit reached: only ${availableSlots} more image(s) can be added (max ${maxImages}).`);
          break;
        }
        const quickCheck = validateCNCJobImageFile(file, {
          allowHeic: true,
          allowOversizeForCompression: true,
        });
        try {
          if (onAddPreparedImages) {
            const compressed = await compressImageToInlineDataUrl(file);
            preparedInline.push(compressed);
          } else {
            const compressed = await compressImageToInlineDataUrl(file);
            validFiles.push(compressed.file);
          }
        } catch (prepErr: any) {
          errors.push(
            prepErr?.message || quickCheck.error || `Invalid image "${file.name}".`
          );
        }
      }

      if (errors.length > 0) {
        setValidationError(errors[0]);
      }
      if (onAddPreparedImages && preparedInline.length > 0) {
        onAddPreparedImages(preparedInline);
      } else if (validFiles.length > 0) {
        onAddFiles(validFiles);
      }
    } finally {
      setIsPreparingFiles(false);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (canManage) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (!canManage) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFilesInput(e.dataTransfer.files);
    }
  };

  const activeError = uploadError || validationError;
  const activePreviewItem =
    previewIndex !== null && unifiedPreviewItems[previewIndex]
      ? unifiedPreviewItems[previewIndex]
      : null;

  return (
    <div className="space-y-2.5">
      <input
        id={inputId}
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*"
        className="hidden"
        disabled={!canManage}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void handleFilesInput(Array.from(e.target.files));
          }
          if (fileInputRef.current) {
            fileInputRef.current.value = '';
          }
        }}
      />

      {/* Section Header */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-xs font-semibold text-stone-700 flex items-center gap-1.5">
            <ImageIcon size={13} className="text-teal-700" />
            <span>Job Images</span>
          </label>
          <span className="px-2 py-0.5 bg-teal-100 text-teal-900 font-mono text-[10px] font-extrabold rounded-full border border-teal-200">
            {totalCount} {totalCount === 1 ? 'Image' : 'Images'}
          </span>
          {pendingImages.length > 0 && (
            <span className="px-2 py-0.5 bg-amber-50 text-amber-800 font-mono text-[10px] font-bold rounded-full border border-amber-200">
              {pendingImages.length} pending save
            </span>
          )}
        </div>

        {!readOnly && isRoleAuthorized && (
          <button
            type="button"
            disabled={!canManage}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#115e59] hover:bg-[#0f4c4a] disabled:opacity-50 text-white rounded-lg text-[11px] font-bold transition shadow-2xs cursor-pointer"
            title="Browse and select JPG, JPEG, PNG, or WEBP images"
          >
            <Upload size={12} />
            <span>Browse</span>
          </button>
        )}
      </div>

      {/* Inline Validation / Upload Error */}
      {activeError && (
        <div className="space-y-2 text-[11px] font-semibold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-1.5">
              <AlertCircle size={13} className="text-rose-600 shrink-0 mt-0.5" />
              <span className="leading-snug">{activeError}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setValidationError(null);
                onClearError?.();
              }}
              className="text-rose-400 hover:text-rose-700 p-0.5 rounded cursor-pointer shrink-0"
              aria-label="Dismiss image error"
            >
              <X size={12} />
            </button>
          </div>

          {activeError.includes('storage/unauthorized') && auth.currentUser && (
            <div className="space-y-1.5 text-[10px] text-stone-700 font-normal pt-1.5 border-t border-rose-200/80">
              <p className="font-semibold text-rose-900 leading-tight">
                Signed in as{' '}
                <span className="font-mono font-bold text-stone-900">
                  {auth.currentUser.email || auth.currentUser.uid}
                </span>
                , but Firebase Storage Rules for bucket{' '}
                <code className="bg-stone-100 px-1 py-0.5 rounded font-mono text-rose-900">
                  myworkshop-orderflow.firebasestorage.app
                </code>{' '}
                must be published to permit uploads to{' '}
                <code className="bg-stone-100 px-1 py-0.5 rounded font-mono text-rose-900">
                  cnc-job-images/
                </code>
                .
              </p>
              <div className="flex items-center gap-2 flex-wrap pt-0.5">
                <a
                  href="https://console.firebase.google.com/project/myworkshop-orderflow/storage/rules"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 px-2.5 py-1 bg-[#115e59] hover:bg-[#0f4c4a] text-white rounded-lg text-[10px] font-bold shadow-2xs transition"
                >
                  <ExternalLink size={10} />
                  <span>Open Firebase Storage Rules</span>
                </a>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(
                      "rules_version = '2';\nservice firebase.storage {\n  match /b/{bucket}/o {\n    match /cnc-programs/{allPaths=**} {\n      allow read, write: if request.auth != null;\n    }\n    match /cnc-job-images/{allPaths=**} {\n      allow read: if request.auth != null;\n      allow write: if request.auth != null\n        && (\n          request.resource == null\n          || (\n            request.resource.size <= 15 * 1024 * 1024\n            && request.resource.contentType.matches('image/(jpeg|jpg|png|webp)')\n          )\n        );\n    }\n    match /{allPaths=**} {\n      allow read, write: if false;\n    }\n  }\n}"
                    );
                    setCopiedRules(true);
                    setTimeout(() => setCopiedRules(false), 2500);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 bg-white hover:bg-stone-100 border border-stone-300 text-stone-700 rounded-lg text-[10px] font-bold transition shadow-2xs cursor-pointer"
                >
                  <CheckCircle2
                    size={10}
                    className={copiedRules ? 'text-emerald-600' : 'text-stone-400'}
                  />
                  <span>{copiedRules ? 'Rules Copied!' : 'Copy Storage Rules'}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Drag & Drop Zone (label-wrapped like Quotations for reliable mobile camera/gallery picker) */}
      {!readOnly && isRoleAuthorized && (
        <label
          htmlFor={inputId}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`border-2 border-dashed rounded-xl p-3 text-center transition flex flex-col items-center justify-center gap-1.5 ${
            !canManage
              ? 'border-stone-200 bg-stone-100/70 opacity-70 cursor-not-allowed pointer-events-none'
              : isDragging
              ? 'border-teal-500 bg-teal-50/90 ring-2 ring-teal-300 cursor-pointer'
              : 'border-stone-200 hover:border-teal-300 bg-white/70 hover:bg-teal-50/30 cursor-pointer'
          }`}
        >
          <div className="w-8 h-8 rounded-lg bg-teal-50 text-teal-700 flex items-center justify-center border border-teal-100 pointer-events-none">
            {isPreparingFiles ? <Loader2 size={15} className="animate-spin" /> : <ImageIcon size={15} />}
          </div>
          <div className="pointer-events-none">
            <span className="text-xs font-bold text-teal-950 block">
              {isPreparingFiles ? (
                'Compressing and attaching images...'
              ) : (
                <>
                  Drag &amp; Drop job images here, or <span className="text-teal-700 underline">Browse</span>
                </>
              )}
            </span>
            <span className="text-[10px] text-stone-500 block">
              JPG, PNG, WEBP, HEIC &amp; Phone Camera • Auto-compressed • Multiple images
            </span>
          </div>
        </label>
      )}

      {/* Empty State or Thumbnail Previews */}
      {totalCount === 0 ? (
        <div className="p-3 bg-white/80 rounded-xl border border-stone-200/80 text-center">
          <p className="text-[11px] font-medium text-stone-500">
            No job images attached yet.
          </p>
          {!readOnly && isRoleAuthorized && (
            <p className="text-[10px] text-stone-400 mt-0.5">
              Add reference photos, wood grain snapshots, or finished carving pictures above.
            </p>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
          {existingImages.map((img, idx) => (
            <div
              key={img.id}
              className="group relative bg-white rounded-xl border border-stone-200 overflow-hidden shadow-2xs flex flex-col"
            >
              <div className="relative aspect-square bg-stone-100 overflow-hidden">
                <img
                  src={img.imageUrl}
                  alt={img.fileName}
                  onClick={() => setPreviewIndex(idx)}
                  className="w-full h-full object-cover cursor-pointer group-hover:scale-105 transition-transform duration-200"
                />
                <div className="absolute top-1.5 left-1.5">
                  <span className="px-1.5 py-0.5 rounded bg-emerald-900/80 text-emerald-50 text-[9px] font-bold backdrop-blur-xs">
                    Saved
                  </span>
                </div>
                <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setPreviewIndex(idx)}
                    className="w-6 h-6 rounded-lg bg-black/60 hover:bg-black/80 text-white flex items-center justify-center transition cursor-pointer"
                    title={`Preview ${img.fileName}`}
                    aria-label={`Preview ${img.fileName}`}
                  >
                    <Eye size={12} />
                  </button>
                  {canManage && (
                    <button
                      type="button"
                      onClick={() => onRemoveExistingImage(img.id)}
                      className="w-6 h-6 rounded-lg bg-rose-600/90 hover:bg-rose-700 text-white flex items-center justify-center transition cursor-pointer"
                      title={`Remove ${img.fileName}`}
                      aria-label={`Remove ${img.fileName}`}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
              <div className="px-2 py-1.5 border-t border-stone-100 bg-white">
                <p className="text-[10px] font-semibold text-stone-800 truncate" title={img.fileName}>
                  {img.fileName}
                </p>
                <p className="text-[9px] font-mono text-stone-400">
                  {formatImageSize(img.size)}
                </p>
              </div>
            </div>
          ))}

          {pendingImages.map((img, pIdx) => {
            const globalIdx = existingImages.length + pIdx;
            return (
              <div
                key={img.tempId}
                className={`group relative bg-white rounded-xl border overflow-hidden shadow-2xs flex flex-col ${
                  img.status === 'error'
                    ? 'border-rose-300'
                    : 'border-amber-200'
                }`}
              >
                <div className="relative aspect-square bg-stone-100 overflow-hidden">
                  <img
                    src={img.previewUrl}
                    alt={img.fileName}
                    onClick={() => setPreviewIndex(globalIdx)}
                    className="w-full h-full object-cover cursor-pointer group-hover:scale-105 transition-transform duration-200"
                  />
                  <div className="absolute top-1.5 left-1.5">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[9px] font-bold backdrop-blur-xs ${
                        img.status === 'error'
                          ? 'bg-rose-700/90 text-white'
                          : img.status === 'uploading'
                          ? 'bg-teal-800/90 text-white'
                          : 'bg-amber-600/90 text-white'
                      }`}
                    >
                      {img.status === 'uploading'
                        ? `${img.progress ?? 0}%`
                        : img.status === 'error'
                        ? 'Failed'
                        : 'Pending'}
                    </span>
                  </div>
                  <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setPreviewIndex(globalIdx)}
                      className="w-6 h-6 rounded-lg bg-black/60 hover:bg-black/80 text-white flex items-center justify-center transition cursor-pointer"
                      title={`Preview ${img.fileName}`}
                      aria-label={`Preview ${img.fileName}`}
                    >
                      <Eye size={12} />
                    </button>
                    {canManage && (
                      <button
                        type="button"
                        onClick={() => onRemovePendingImage(img.tempId)}
                        className="w-6 h-6 rounded-lg bg-rose-600/90 hover:bg-rose-700 text-white flex items-center justify-center transition cursor-pointer"
                        title={`Remove ${img.fileName}`}
                        aria-label={`Remove ${img.fileName}`}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>

                  {img.status === 'uploading' && (
                    <div className="absolute inset-x-0 bottom-0 bg-black/55 px-2 py-1.5 flex items-center gap-1.5">
                      <Loader2 size={11} className="animate-spin text-teal-200 shrink-0" />
                      <div className="flex-1 h-1.5 bg-white/30 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-teal-400 transition-all duration-150"
                          style={{ width: `${Math.max(8, img.progress ?? 0)}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
                <div className="px-2 py-1.5 border-t border-stone-100 bg-white">
                  <p className="text-[10px] font-semibold text-stone-800 truncate" title={img.fileName}>
                    {img.fileName}
                  </p>
                  <p className="text-[9px] font-mono text-stone-400">
                    {formatImageSize(img.size)}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Full-Size Lightbox Preview Modal */}
      {activePreviewItem && previewIndex !== null && (
        <div
          className="fixed inset-0 z-[70] bg-black/80 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setPreviewIndex(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-hidden shadow-2xl border border-stone-200 flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 bg-[#115e59] text-white flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-bold truncate">{activePreviewItem.fileName}</p>
                <p className="text-[10px] text-teal-100/80 font-mono">
                  {formatImageSize(activePreviewItem.size)} • {activePreviewItem.statusLabel} •{' '}
                  {previewIndex + 1} of {unifiedPreviewItems.length}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {activePreviewItem.externalUrl && (
                  <a
                    href={activePreviewItem.externalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-white/15 hover:bg-white/25 text-white rounded-lg text-[11px] font-semibold transition"
                  >
                    <ExternalLink size={12} />
                    <span>Open</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setPreviewIndex(null)}
                  className="p-1.5 rounded-lg text-teal-100 hover:text-white hover:bg-white/15 transition cursor-pointer"
                  aria-label="Close image preview"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="relative bg-stone-950 flex items-center justify-center flex-1 min-h-[260px] max-h-[72vh] overflow-hidden p-3">
              <img
                src={activePreviewItem.src}
                alt={activePreviewItem.fileName}
                className="max-w-full max-h-[68vh] object-contain rounded-lg"
              />

              {unifiedPreviewItems.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      setPreviewIndex(
                        (previewIndex - 1 + unifiedPreviewItems.length) % unifiedPreviewItems.length
                      )
                    }
                    className="absolute left-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-black/60 hover:bg-black/85 text-white flex items-center justify-center transition cursor-pointer"
                    aria-label="Previous image"
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setPreviewIndex((previewIndex + 1) % unifiedPreviewItems.length)
                    }
                    className="absolute right-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-black/60 hover:bg-black/85 text-white flex items-center justify-center transition cursor-pointer"
                    aria-label="Next image"
                  >
                    <ChevronRight size={18} />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
