# Security Summary

- **Closed CRM Quotation Direct-Delete Bypass (Firestore + Client SDK)**:
  - Reverted `/crmQuotations/{quotationId}` `allow delete` in `firestore.rules` strictly to `isValidId(quotationId) && isAdmin()` and removed `manager` from `isMappedCreateTrashValid()` / `isMappedTrashArchiveAllowed()`. Managers can no longer invoke `deleteDoc()` directly on `/crmQuotations/{id}` or write `/recentlyDeleted` records via the client SDK.
  - Added a trusted Firebase Cloud Function (`functions/src/softDeleteCRMQuotation.ts`, exported via `functions/src/index.ts`) that verifies Firebase Authentication + verified email, checks active `/userAuthMap/{uid}` and `/users/{userId}` identity & role (`manager`, `admin`, `super_admin`, or bootstrap owner), and executes an atomic Admin SDK `runTransaction` to create the 30-day `/recentlyDeleted` snapshot (inline `<= 650 KB` or UTF-8 chunked `<= 500 KB`), log a `SERVER_VERIFIED` (`source: 'server_trusted'`) `DELETE` event in `/activityTimeline`, and delete `/crmQuotations/{quotationId}`.
  - Updated `src/permissions.ts` (`canMoveModuleRecordToTrash` returns `false` for Manager; `canSoftDeleteCRMQuotation` returns `true` for active Manager/Admin/Super Admin) and `src/db/firebaseService.ts` (`deleteCRMQuotationFromFirebase` routes active Managers strictly to `httpsCallable(functions, 'softDeleteCRMQuotation')` and fails closed without falling back to `deleteDoc()`).
- **Scoped `create_order` Permission**:
  - Audited every reference to `create_order` across `src/`. Kept `create_order` for Work Orders navigation/tab access (`DetailOrderFormTab` conversion + `OrderForm` carpenter assignment/reassignment), while introducing `create_standalone_order` (`canCreateStandaloneOrder`) restricted to Admin / Super Admin / Owner.
  - Updated `OrderForm.tsx`, `DetailOrderFormTab.tsx`, `CRMTab.tsx`, and `App.tsx` (`handleSaveOrder`) so Managers cannot submit blank standalone unquoted orders and are guided to Approved / Invoiced CRM quotation conversion, with actual `currentUser.id` recorded in `created_by` / `uploaded_by`.
- **Assessed Findings & Production Safety**:
  - No `firestore.rules` or Cloud Functions were deployed; production Firestore and Auth were untouched.

## PoC Verification

- **Firestore Emulator Rules & Engine Verification (`127.0.0.1:8085`)**:
  - Executed `firebase emulators:exec --only firestore --project demo-orderflow-security "npx tsx --test firestore.rules.test.ts"` -> **19/19 passed**, proving Manager direct `deleteDoc(crmQuotations/quote_1)` and direct client `recentlyDeleted` write batches are rejected (`PERMISSION_DENIED`) while Admin/Super Admin archive, restore, and Super Admin-only purge remain enforced.
  - Executed `firebase emulators:exec --only firestore --project demo-orderflow-phase2 "npx tsx --test phase2.engine.test.ts"` -> **7/7 passed**, confirming client `moveToTrash` as Manager on `crm_quotation` is rejected while `quote_small` stays intact.
- **Cloud Function, RBAC & Callable Service Verification**:
  - Executed `npx tsx --test managerPermissionsNavigation.test.ts cncWorkshopPhase1.test.ts hardwareStage4Permissions.test.ts paymentsLedgerQuotationSync.test.ts` -> **29/29 passed**, validating `executeSoftDeleteCRMQuotation` server auth/email/role checks, transaction rollback atomicity (zero partial deletions or orphan trash/activity docs), Manager callable routing without `deleteDoc` fallback, Admin recovery, and narrowed `canCreateStandaloneOrder`.
