/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { httpsCallable } from 'firebase/functions';
import { functions } from './firebase';

export interface SetStaffLoginPasswordResponse {
  ok: true;
  userId: string;
  uid: string;
  email: string;
  action: 'updated_existing_uid' | 'created_new_uid';
  preservedGoogleProvider: boolean;
}

export async function setStaffLoginPasswordRemote(params: {
  userId: string;
  newPassword: string;
}): Promise<SetStaffLoginPasswordResponse> {
  const fn = httpsCallable<
    { userId: string; newPassword: string },
    SetStaffLoginPasswordResponse
  >(functions, 'setStaffLoginPassword');
  const res = await fn(params);
  return res.data;
}
