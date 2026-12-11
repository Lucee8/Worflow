# Security Specification & Invariants — OrderFlow Pro & CNC Workshop

## 1. Roles & Identity Source of Truth
- **Auth Mapping**: `/userAuthMap/{authUid}` links a Firebase Auth UID (`request.auth.uid`) to an authoritative staff record `{ userId, email, role, status }`.
- **Role Tiers**:
  - `super_admin` / `admin` (+ bootstrap verified admin `luceecode@gmail.com`): Full ERP and CNC Workshop administration, Operator account provisioning, cost parameters, revenue/billing visibility, and job deletion.
  - `cnc_workshop` / `cnc_manager`: CNC Workshop Manager access across Queue, Tool Inventory, and Non-Revenue/Workshop Reports (locked from Admin-only Operator Management and Cost Structure edits).
  - `cnc_operator`: Strictly scoped to own assigned `cncJobs` (`operator_id == staffUserId()`). Blocked from viewing billing/amounts, deleting jobs, modifying workshop cost structure, viewing other operators' jobs, and accessing CRM/Customer/Payment/Inventory collections.
  - Other ERP roles (`manager`, `wood_tab_manager`, `carpenter`, `polish_person`, `qc_staff`): Standard ERP operational access; blocked from Admin-only user management mutations.

## 2. Core Data Invariants (Eight Pillars)
1. **Master Gate (`/cncJobs/{jobId}/programFiles/{fileId}`)**: Subcollection reads/writes invoke `get()` on parent `/cncJobs/{jobId}` verifying either CNC Manager/Admin or matching `operator_id == staffUserId()`.
2. **Validation Blueprints**: Standalone `isValid*` helpers enforce required keys, allowed keys on create, strict type checks, string/number bounds, regex IDs (`^[a-zA-Z0-9_-]+$`), machine allowlist (`Small`, `Big`, plus legacy historical values on existing edits), and 24-hour `HH:MM` regex (`^([01][0-9]|2[0-3]):[0-5][0-9]$`) when `start_time`/`stop_time` are provided.
3. **Path Variable Hardening**: Every single-document `get`, `create`, `update`, `delete` enforces `isValidId(docId)`. List queries never inspect nonexistent path IDs.
4. **Tiered Identity Logic**:
   - Tier 1 (`isCNCManager()`): Can create, update non-immutable fields, reassign operators, adjust billing `amount`, and delete `cncJobs`.
   - Tier 2 (`isActiveOperator()`): Can only create/update jobs where `operator_id == staffUserId()`, cannot alter `amount`, `operator_id`, `operator_name`, `created_by`, `created_at`, or `id`, and cannot delete any job.
5. **Array Bounds**: Arrays (`items`, `images`) constrained with explicit upper `.size()` bounds.
6. **PII Isolation**: `/users/{userId}` `get`/`list` restricted strictly to `isAdmin()` or the owning staff user (`resource.data.auth_uid == request.auth.uid || resource.data.email == request.auth.token.email`). `/operatorInvites/{inviteId}` contains zero PII (hashed email doc ID, no email/phone stored) and allows single-doc `get` only (`list` restricted to `isAdmin()`).
7. **Privilege Escalation Prevention**: Self-registration of `/userAuthMap/{authUid}` strictly validates against the Admin-created `/users/{userId}` document (`email == request.auth.token.email` and exact `role`/`status` match).
8. **Secure List Queries**: `cncJobs` `list` enforces `isCNCManager() || (isActiveOperator() && resource.data.operator_id == staffUserId())`.

## 3. Adversarial Test Matrix
- **Unauthenticated read/write on any ERP/CNC collection**: Denied by default catch-all and explicit `isSignedIn()` gates.
- **Operator A attempting to read or query all `cncJobs` or Operator B's job**: Denied because `resource.data.operator_id != staffUserId()`.
- **Operator tampering with `amount` or `operator_id` on `cncJobs` update**: Denied via `affectedKeys().hasOnly(...)` allowlist.
- **Operator deleting a `cncJob` or editing `cncTools`**: Denied (`isCNCManager()` required).
- **Operator reading `crmQuotations`, `crmCustomers`, `payments`, `crmPayments`, `customers`, or `auditLogs`**: Denied (`isVerifiedStaff()` excludes `cnc_operator`).
- **Attacker forging `/userAuthMap/{uid}` with `role: 'admin'`**: Denied because `role` and `email` must match an Admin-provisioned `/users/{userId}` record.
- **Oversized/malformed IDs or invalid 24h time strings (`"25:00"`)**: Rejected by `isValidId()` and `isValid24hTime()`.

---

## 4. Phase 1 Extension: Centralized Recently Deleted (Trash) & Activity Timeline (Hardened)

### A. Corrected Role & Access Matrix
| Capability | Super Admin (`super_admin`) & Verified Owner (`luceecode@gmail.com`) | Admin (`admin`) | CNC Manager (`cnc_workshop` / `cnc_manager`) | CNC Operator (`cnc_operator` / `operator`) | Manager (`manager`) | Wood Mgr (`wood_tab_manager`) / Floor Staff (`carpenter`, `polish_person`, `qc_staff`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| View `/recentlyDeleted` (`get`, `list`) & `/chunks`, `/related` | **Allow** | **Allow** | Deny | Deny | Deny | Deny |
| Archive to `/recentlyDeleted` (`create` + `/chunks` + `/related`) | **Allow** (All valid targets, atomic source delete required) | **Allow** (All valid targets, atomic source delete required) | **Allow (`cnc_workshop` only)**: `cnc_job`, `cnc_program_file`, `cnc_tool` (atomic source delete required) | **Allow (Own job's `cnc_program_file` only)** (`parentJob.operator_id == staffUserId()`, atomic delete required) | **Deny Direct Client SDK** (CRM quotation soft-delete runs exclusively via trusted `softDeleteCRMQuotation` Cloud Function writing `IN_TRASH` + `SERVER_VERIFIED` atomically) | **Deny** (No Firestore collection delete authority; broad `isVerifiedStaff()` removed) |
| Restore `/recentlyDeleted` (`update` `IN_TRASH` -> `RESTORED`) | **Allow** | **Allow** | Deny | Deny | Deny | Deny |
| Permanent Purge (`delete` or `PURGED` update) & Expired Cleanup | **Allow (Exclusive)** | **Deny** | Deny | Deny | Deny | Deny |
| View `/activityTimeline` (`get`, `list`) | **Allow** | **Allow** | Deny | Deny | Deny | Deny |
| Log `SERVER_VERIFIED` (`source: 'server_trusted'`) | **Server Admin SDK / Cloud Functions Only** (incl. `softDeleteCRMQuotation`) | **Deny (Client)** | **Deny** | **Deny** | **Deny** | **Deny** |
| Log Critical Mutations (`CREATE`, `UPDATE`, `DELETE`, `PAYMENT`, `STAGE_CHANGE`, `STATUS_CHANGE`, `ASSIGN`, `UPLOAD`, `RESTORE`, `PURGE`) | **Allow (`RULE_BOUND_MUTATION` + atomic `proof`)** | **Allow (`RULE_BOUND_MUTATION` + atomic `proof`; `PURGE` denied)** | **Allow (`RULE_BOUND_MUTATION` + atomic `proof`; `RESTORE`/`PURGE` denied)** | **Allow (`RULE_BOUND_MUTATION` + atomic `proof` on own CNC ops)** | **Allow (`RULE_BOUND_MUTATION` + atomic `proof` on permitted ops)** | **Allow (`RULE_BOUND_MUTATION` + atomic `proof` on permitted ops)** |
| Log Telemetry (`LOGIN`, `EXPORT`, `LOGIN_DENIED`, `ACCESS_DENIED`) | **Allow (`CLIENT_TELEMETRY`)** | **Allow (`CLIENT_TELEMETRY`)** | **Allow (`CLIENT_TELEMETRY`)** | **Allow (`CLIENT_TELEMETRY`)** | **Allow (`CLIENT_TELEMETRY`)** | **Allow (`CLIENT_TELEMETRY`)** |
| Update / Delete `/activityTimeline` | **Deny (Immutable)** | **Deny (Immutable)** | **Deny (Immutable)** | **Deny (Immutable)** | **Deny (Immutable)** | **Deny (Immutable)** |
| Legacy `/auditLogs` (`get`, `list`, `create`) | Preserved | Preserved | Create only (`update`/`delete` denied) | Create only (`update`/`delete` denied) | Create only (`update`/`delete` denied) | Create only (`update`/`delete` denied) |

### B. Identity, Authenticity, Storage & 1 MB Invariants
1. **Consistent Owner Authority (No Production Record Mutation)**:
   - `src/permissions.ts` (`OWNER_ACCOUNT_EMAIL = 'luceecode@gmail.com'`, `isSuperAdminUser()`, `isOwnerAccount()`, `getEffectiveUserRole()`) elevates the active verified owner account to Super Admin purge authority in UI parity with Firestore `isBootstrapAdmin()`, while standard `admin` accounts remain denied and `/users/user_lucee_gmail` (`role: 'admin'`) stays untouched.
   - `isActorIdentityBound()` binds `deletedBy*`, `restoredBy*`, `purgedBy*`, and `actor*` fields to `request.auth.uid` and `/userAuthMap/{request.auth.uid}`.
2. **Trash Anti-Poisoning & Module Isolation**:
   - Broad `isVerifiedStaff()` is completely eliminated from `/recentlyDeleted`, `/chunks`, and `/related`.
   - `isValidTrashTarget()` enforces strict 1-to-1 `(module, entityType, originalCollection, parentId)` pairing.
   - `isTrashSourceDeleted()` requires `exists(source) && !existsAfter(source)` in the same atomic batch for all Firestore-backed collections, blocking bogus Trash creation for active or nonexistent records.
   - `/chunks` and `/related` enforce parent `getAfter()` checks (`deletedByAuthUid == request.auth.uid`, `canArchiveTrashRecord(parent)`, `snapshotMode == 'chunked'`, `isValidTrashRelatedTarget()`).
3. **Verifiable Activity Timeline Authenticity**:
   - `source: 'server_trusted'` and `verificationStatus: 'SERVER_VERIFIED'` are blocked for all client SDK writes.
   - Critical operations (`CREATE`, `UPDATE`, `DELETE`, `PAYMENT`, `STAGE_CHANGE`, `STATUS_CHANGE`, `ASSIGN`, `UPLOAD`, `RESTORE`, `PURGE`) cannot be logged standalone; `isVerifiedActivityProof()` verifies the matching pre/post database state (`exists`, `existsAfter`, `getAfter`) in the exact same `writeBatch`.
   - Unbatched client logs (`CLIENT_TELEMETRY`) are restricted exclusively to `['LOGIN', 'EXPORT', 'LOGIN_DENIED', 'ACCESS_DENIED']`.
4. **Server Timestamp Integrity**:
   - `recentlyDeleted.deletedAt == request.time`, `expiresAt` within `request.time + 30d (+/- 5m)`, `retentionDays == 30`, `restoredAt == request.time`, `purgedAt == request.time`, and `activityTimeline.createdAt == request.time`.
5. **1 MiB Firestore Document Guard & Deferred Firebase Storage Cleanup**:
   - Inline (`<= 650 KB`) vs chunked (`<= 500 KB` UTF-8 JSON slices in `/chunks`) + `/related` child subcollection.
   - Existing immediate `deleteCNCProgramFileFromStorage()` calls (`src/components/CNCProgramFiles.tsx:511`, `src/components/CNCWorkshopTab.tsx:1137`, `src/components/CNCWorkshopTab.tsx:1248`) will be removed from ordinary deletion/replacement flows in Phase 2/3 so `/cnc-programs/...` files stay intact in Trash and are deleted ONLY during authorized Super Admin / Owner permanent purge after active-reference verification.

### C. Automated Emulator Adversarial Security Test Suite (`firestore.rules.test.ts` & `phase2.engine.test.ts`)
Verified against local Firebase Firestore Emulator (port 8085) covering:
- Owner (`luceecode@gmail.com` with `role: 'admin'`) parity for purge & `PURGE` log vs unverified email spoofing rejection.
- Dedicated `super_admin` exclusive permanent delete/purge vs standard `admin` permanent delete/`PURGED` denial.
- Manager direct SDK `deleteDoc(crmQuotations/{id})` and client `recentlyDeleted` write rejection (`assertFails`), enforcing `softDeleteCRMQuotation` Cloud Function routing (`SERVER_VERIFIED` + `server_trusted` transaction).
- Broad `isVerifiedStaff()` exclusion (`carpenter`, `polish_person`, `qc_staff`, `wood_tab_manager` denied on Trash/chunks/related).
- Scoped `cnc_workshop` manager (allowed real CNC job archival + related `programFiles`; denied cross-collection poisoning into `users`/`orders` or non-deleted jobs).
- Scoped `cnc_operator` (allowed own job `programFile` archival only; denied other operators' files, `cncJobs`, and `cncTools`).
- Chunked 1 MB archival, orphaned chunk denial, and backdated/tampered `deletedAt`/`expiresAt` (`+5d`, `+365d`) rejection.
- Activity Timeline anti-forgery (`SERVER_VERIFIED`/`server_trusted` blocked from clients, unbatched `CREATE`/`PAYMENT`/`PURGE`/`STAGE_CHANGE` blocked, `CLIENT_TELEMETRY` action smuggling blocked, identity spoofing blocked, `update`/`delete` permanently denied).

### D. Narrowed Work Order Creation (`create_order` vs `create_standalone_order`)
- `create_order` allows Managers to access the Work Orders view, convert Approved/Invoiced CRM quotations via `DetailOrderFormTab`, and assign/reassign carpenters.
- `create_standalone_order` (`canCreateStandaloneOrder`) is restricted to `admin` / `super_admin` / Owner; `OrderForm`, `CRMTab` (unquoted lead confirm), and `App.tsx` (`handleSaveOrder`) reject unquoted standalone orders when invoked by Managers.
