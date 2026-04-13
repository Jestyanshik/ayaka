import 'dotenv/config';
import {
  listRedeemerAccounts,
  loadRedeemerAccount,
  updateRedeemerAccountsByPredicate,
} from '../src/redeemer/accountStore.js';
import { encryptSessionState } from '../src/redeemer/encryption.js';

const accounts = await listRedeemerAccounts();
let migratedCount = 0;
const summary = [];

for (const account of accounts) {
  const before = String(account.sessionStateEnc || '');
  if (!before || /"cmp":"br"/u.test(before)) {
    summary.push({
      id: account.id,
      migrated: false,
      beforeLength: before.length,
      afterLength: before.length,
    });
    continue;
  }

  const loaded = await loadRedeemerAccount(account.id);
  if (!loaded?.storageState) {
    summary.push({
      id: account.id,
      migrated: false,
      beforeLength: before.length,
      afterLength: before.length,
    });
    continue;
  }

  let afterLength = before.length;
  await updateRedeemerAccountsByPredicate(
    (candidate) => candidate.id === account.id,
    () => {
      const reencrypted = encryptSessionState(loaded.storageState);
      afterLength = reencrypted.length;
      return {
        sessionStateEnc: reencrypted,
        createdAt: account.createdAt || '',
        updatedAt: account.updatedAt || '',
        lastLoginAt: account.lastLoginAt || '',
      };
    },
  );

  migratedCount += 1;
  summary.push({
    id: account.id,
    migrated: true,
    beforeLength: before.length,
    afterLength,
  });
}

console.log(JSON.stringify({
  migratedCount,
  summary,
}, null, 2));
