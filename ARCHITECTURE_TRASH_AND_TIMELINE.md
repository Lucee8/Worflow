# OrderFlow Pro — Phase 1 Architecture Specification: Recently Deleted & Activity Timeline

## 1. Scope & Governance Decisions
- **Owner & Super Admin Parity (No Production User Modification)**:
  - `user_lucee_gmail` (`luceecode@gmail.com`) carries `role: 'admin'` in `src/db/store.ts` / production `/users`.
  - To align frontend RBAC with Firestore's `isBootstrapAdmin()`, `src/permissions.ts` exports `OWNER_ACCOUNT_EMAIL`, `isOwnerAccount()`, `isSuperAdminUser()`, and `getEffectiveUserRole()`, granting the active verified owner account `super_admin` purge authority while leaving standard `admin` accounts strictly denied from permanent purge/cleanup and keeping `/users` records untouched.
- **Recently Deleted (Trash)**: Viewable and restorable by `admin`, `super_admin`, and verified Owner only. Permanent deletion and post-expiry manual cleanup are restricted strictly to `super_admin` and verified Owner.
- **Activity Timeline**: Readable by `admin`, `super_admin`, and verified Owner only; strictly append-only (`allow update, delete: if false`).
- **Retention**: 30 days (`TRASH_RETENTION_DAYS = 30`). No automatic permanent deletion initially; expired records are reviewed and manually purged by `super_admin` / Owner.
- **Backward Compatibility**: Existing `/auditLogs/{logId}`, `/statusLogs/{logId}`, and `/crmTimelineEvents/{eventId}` remain intact and operational.

---

## 2. Module-Specific Trash Authorization (Zero `isVerifiedStaff()`)
- Broad `isVerifiedStaff()` has been completely removed from `/recentlyDeleted`, `/chunks`, and `/related`.
- Archival (`create`) permission is restricted strictly to roles authorized to delete the underlying Firestore records:
  - `super_admin`, verified Owner, and `admin`: all valid Trash targets.
  - `cnc_workshop` / `cnc_manager`: strictly `module == 'cnc_workshop'` (`cnc_job`, `cnc_program_file`, `cnc_tool`).
  - `cnc_operator` / `operator`: strictly `module == 'cnc_workshop' && entityType == 'cnc_program_file'` on a parent `cncJobs/{parentId}` where `operator_id == staffUserId()`.
  - `manager`, `wood_tab_manager`, `carpenter`, `polish_person`, `qc_staff`: explicitly denied from archiving until/unless module delete permissions are approved and updated atomically on source collections.
- `isValidTrashTarget()` locks `(module, entityType, originalCollection, parentId)` 1-to-1, and `isTrashSourceDeleted()` verifies `exists(source) && !existsAfter(source)` in the same atomic `writeBatch` so clients cannot fabricate Trash snapshots for active or nonexistent records.

---

## 3. Firestore 1 MB Document Limit & Safe Snapshot Strategy

Several collections in OrderFlow Pro (`crmQuotations`, `orders`, `crmAttachments`) can store large embedded base64 images or numerous cascaded child records. To guarantee Trash operations never exceed Firestore's 1 MiB (`1,048,576` bytes) document limit:

1. **Primary Envelope (`/recentlyDeleted/{trashId}`)**:
   - Holds summary metadata (`displayTitle`, `displaySubtitle`, `module`, `entityType`, `originalCollection`, `originalId`, optional `parentId`), retention fields (`deletedAt`, `expiresAt` within `request.time + 30d +/- 5m`, `retentionDays: 30`), actor identity (`deletedByAuthUid`, `deletedByUserId`, `deletedByRole`, etc.), preserved Storage paths (`storagePaths[]`), and `snapshotMode`.
   - **Inline Mode (`snapshotMode: 'inline'`)**: Used when the serialized document JSON is `<= 650 KB` (`TRASH_INLINE_MAX_BYTES`), storing `payload` directly on the Trash document (`chunkCount: 0`).
2. **Chunked Overflow Subcollection (`/recentlyDeleted/{trashId}/chunks/{chunkId}`)**:
   - **Chunked Mode (`snapshotMode: 'chunked'`)**: When a document's serialized payload exceeds `650 KB`, `payload` is omitted from the parent Trash document and the UTF-8 JSON string is split into `<= 500 KB` (`TRASH_CHUNK_MAX_BYTES`) slices stored under `/recentlyDeleted/{trashId}/chunks/{chunkId}` (`chunkIndex`, `totalChunks`, `encoding: 'utf-8-json-slice'`, `data`, `byteLength`).
   - Rules enforce atomic parent creation (`existsAfter` + `getAfter`), `snapshotMode == 'chunked'`, `chunkIndex < chunkCount`, and `canArchiveTrashRecord(parent)`.
3. **Cascaded Child Subcollection (`/recentlyDeleted/{trashId}/related/{relatedId}`)**:
   - Cascaded child records (`statusLogs`, `payments` for Orders; `programFiles` metadata for CNC Jobs; `operatorInvites` / `userAuthMap` for Users; CRM child items for Customers) are stored as individual immutable documents in `/recentlyDeleted/{trashId}/related/{relatedId}` validated by `isValidTrashRelatedTarget()`.

---

## 4. Firebase Storage Preservation Lifecycle (CNC Program Files)
- **Confirmed Phase 2/3 Removal of Immediate Storage Deletions**:
  The following existing `deleteCNCProgramFileFromStorage()` call sites will be removed or deferred from ordinary deletion/replacement flows:
  1. `src/components/CNCProgramFiles.tsx:511` (`confirmDeleteFile` — currently calls `deleteCNCProgramFileFromStorage()` before deleting subcollection metadata).
  2. `src/components/CNCWorkshopTab.tsx:1137` (`executeFileUpload` legacy replacement cleanup — must archive replaced version or verify zero active/trash references before deletion).
  3. `src/components/CNCWorkshopTab.tsx:1248` (`handleRemoveProgramFile` — currently deletes Storage object on edit form clear before job save/trash).
- **Deferred Cleanup Lifecycle**:
  - When a `cncJob` or `cncProgramFile` (`.dxf` / `.nc`) is moved to Trash, Firebase Storage objects under `/cnc-programs/...` remain untouched and their paths are recorded in `recentlyDeleted.storagePaths[]`.
  - If restored, existing Storage URLs continue to work immediately without re-upload.
  - `deleteCNCProgramFileFromStorage()` (`deleteObject`) runs **only** during authorized **Super Admin / Owner permanent purge**, and only after checking that no remaining active `/cncJobs`, `/cncJobs/*/programFiles`, or non-purged `/recentlyDeleted` records reference the same `storagePath`.

---

## 5. ID Collision Prevention & Relationship Graph Restoration
1. **Pre-Restore Collision Check (`TrashDependencyCheck`)**:
   - Before writing restored records, Phase 2 checks active doc existence at `originalCollection/originalId`.
   - If an active document already occupies `originalId`, restoration **must not overwrite it**. The Admin is prompted to cancel or restore under a newly generated `restoreTargetId`, atomically remapping foreign keys (`order_id`, `jobId`, `customer_id`) on restored children.
2. **Relationship Integrity**:
   - **Order restore**: Atomically restores `Order` + `related` `statusLogs` and `payments` in a single `writeBatch`, checking `customer_id` / `quotation_ref`.
   - **Customer restore**: Pairs `customers` and `crmCustomers` when trashed under the same `batchId`.
   - **CNC Job restore**: Atomically restores `cncJobs/{jobId}` + `programFiles` subcollection metadata (with Storage binaries still preserved).
   - **User restore**: Restores `/users/{userId}` + `operatorInvites` and flags `/userAuthMap/{authUid}` re-linking if needed.

---

## 6. Activity Timeline Authenticity & Trusted Server-Side Logging Architecture

Append-only client rules alone cannot prevent a malicious authenticated client from claiming fake critical events. OrderFlow Pro uses a two-layer authenticity architecture that clearly distinguishes provenance:

1. **Three Explicit Verification Tiers (`verificationStatus` + `source`)**:
   - **`SERVER_VERIFIED` (`source: 'server_trusted'`)**: Emitted exclusively by Cloud Functions v2 / Firebase Admin SDK (bypassing client rules). Client SDK writes with `'server_trusted'` or `'SERVER_VERIFIED'` are **permanently blocked** in `firestore.rules`.
   - **`RULE_BOUND_MUTATION` (`source: 'web_client'`)**: Used for critical client `writeBatch` operations (`CREATE`, `UPDATE`, `DELETE`, `PAYMENT`, `STAGE_CHANGE`, `STATUS_CHANGE`, `ASSIGN`, `UPLOAD`, `RESTORE`, `PURGE`). `isVerifiedActivityProof()` in `firestore.rules` atomically inspects `exists`, `existsAfter`, and `getAfter` on the referenced `proof.collection/proof.documentId` (and `proof.trashId` for `DELETE`/`RESTORE`/`PURGE`) in the **same batch**, rejecting any standalone or forged event (e.g., logging `PAYMENT` without writing a payment/invoice, logging `STAGE_CHANGE` without actually changing `orders.current_stage`, or logging `PURGE` without purging a real Trash item).
   - **`CLIENT_TELEMETRY` (`source: 'web_client'`)**: Restricted strictly to non-mutating events (`LOGIN`, `EXPORT`, `LOGIN_DENIED`, `ACCESS_DENIED`). Rules block critical mutation actions from using `CLIENT_TELEMETRY`.

2. **Trusted Server-Side Logging Design (Blaze / User-Owned GCP IAM Target)**:
   When deployed on a user-owned Firebase project with Cloud Billing & IAM enabled, critical audit authenticity moves to server-side Cloud Functions (`firebase-admin`) triggers and HTTPS Callables:
   - **Firestore Document Triggers (`onDocumentWritten`)**:
     - `orders/{orderId}` -> emits `SERVER_VERIFIED` `CREATE`, `STAGE_CHANGE`, `UPDATE`, `DELETE` events by comparing `event.data.before` vs `event.data.after` (`authType` / actor from validated change context or transaction token).
     - `payments/{paymentId}`, `crmPayments/{paymentId}`, `crmQuotations/{quotationId}` -> emits authoritative `SERVER_VERIFIED` `PAYMENT` / `STATUS_CHANGE` events from immutable server deltas.
     - `recentlyDeleted/{trashId}` -> emits `SERVER_VERIFIED` `RESTORE` / `PURGE` events on `IN_TRASH -> RESTORED` / `PURGED` / delete.
     - `users/{userId}` -> emits `SERVER_VERIFIED` role/status change events.
   - **HTTPS Callable Functions (Verified ID Token + Admin SDK)**:
     - `purgeTrashItem({ trashId })`: Verifies `verifyIdToken(idToken, true)`, enforces `super_admin` or `luceecode@gmail.com`, performs reference checks on `storagePaths`, deletes Storage objects via Admin Storage bucket, hard-deletes `/recentlyDeleted/{trashId}` + subcollections, and writes `SERVER_VERIFIED` `PURGE` activity.
     - `recordAuthFailure({ emailHash, reason })`: Records pre-auth failed login attempts where `request.auth == null` with server rate limiting and `SERVER_VERIFIED` `LOGIN_DENIED`.
   - **Project Tier Compatibility Note**: On Google-hosted Starter Tier projects without Cloud Functions/IAM (`admin-sdk.md`), the hardened Firestore Rules atomic-proof gate (`RULE_BOUND_MUTATION`) provides cryptographic batch coupling against fake client events without requiring Admin SDK IAM.

---

## 7. Quota Protection: Bounded Queries & Lean Local Cache
- `/activityTimeline` and `/recentlyDeleted` will **never** be attached as unbounded `onSnapshot` collection listeners in `syncFirestore()`.
- Queries will use cursor pagination (`orderBy(..., 'desc')`, `limit(50)`, `startAfter(lastDoc)`), loading `/chunks` and `/related` **on demand** during inspection or restore.
- Trash snapshots and timeline history will **never** be persisted into `localStorage` (`bhise_workshop_tracker_db`).
