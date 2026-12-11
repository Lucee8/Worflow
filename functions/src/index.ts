/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import {
  executeSoftDeleteCRMQuotation,
  ServerFirestoreLike,
  ServerSoftDeleteError,
} from './softDeleteCRMQuotation.js';

const app = getApps().length ? getApp() : initializeApp();
const databaseId = process.env.FIRESTORE_DATABASE_ID;
const adminDb = databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);

export const softDeleteCRMQuotation = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeSoftDeleteCRMQuotation(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean },
          }
        : null,
      (request.data || {}) as { quotationId?: unknown },
      {
        db: adminDb as unknown as ServerFirestoreLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
        fromMillis: (ms: number) => Timestamp.fromMillis(ms),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerSoftDeleteError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to soft-delete quotation.';
    throw new HttpsError('internal', message);
  }
});
