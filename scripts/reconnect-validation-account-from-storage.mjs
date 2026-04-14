import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  listRedeemerAccounts,
  upsertRedeemerAccount,
  updateRedeemerAccountsByPredicate,
} from '../src/redeemer/accountStore.js';
import { hasHoYoLabCookies } from '../src/redeemer/sessionHydration.js';

function parseArgs(argv) {
  const args = {
    accountId: '',
    storageStateFile: '',
    server: '',
    name: '',
  };

  for (let index = 2; index < argv.length; index += 1) {
    const token = String(argv[index] || '').trim();

    if (token === '--account' || token === '-a') {
      args.accountId = String(argv[index + 1] || '').trim();
      index += 1;
      continue;
    }

    if (token === '--storage' || token === '--state' || token === '-f') {
      args.storageStateFile = String(argv[index + 1] || '').trim();
      index += 1;
      continue;
    }

    if (token === '--server' || token === '-s') {
      args.server = String(argv[index + 1] || '').trim();
      index += 1;
      continue;
    }

    if (token === '--name' || token === '-n') {
      args.name = String(argv[index + 1] || '').trim();
      index += 1;
    }
  }

  return args;
}

function printUsageAndExit() {
  console.error(
    'Usage: node scripts/reconnect-validation-account-from-storage.mjs --account <account-id> --storage <storage-state.json> [--server Europe] [--name "Account Name"]',
  );
  process.exit(1);
}

function validateStorageState(storageState) {
  if (!storageState || typeof storageState !== 'object') {
    throw new Error('Storage state must be a JSON object.');
  }

  if (!Array.isArray(storageState.cookies)) {
    throw new Error('Storage state does not contain a cookies array.');
  }

  if (!hasHoYoLabCookies(storageState)) {
    throw new Error('Storage state does not contain HoYoLab cookies. Re-login before importing it.');
  }
}

const args = parseArgs(process.argv);
if (!args.accountId || !args.storageStateFile) {
  printUsageAndExit();
}

const accounts = await listRedeemerAccounts();
const existing = accounts.find((account) => account.id === args.accountId);
if (!existing) {
  throw new Error(`Redeemer account not found: ${args.accountId}`);
}

const storageStatePath = path.resolve(args.storageStateFile);
const raw = await readFile(storageStatePath, 'utf8');
const storageState = JSON.parse(raw);
validateStorageState(storageState);

const updated = await upsertRedeemerAccount({
  accountId: existing.id,
  ownerUserId: '',
  ownerUserTag: '',
  label: existing.label || existing.id,
  games: existing.games,
  server: args.server || existing.server || 'Europe',
  storageState,
});

if (args.name) {
  await updateRedeemerAccountsByPredicate(
    (account) => account.id === updated.id,
    () => ({
      hoyoverseAccountName: args.name,
    }),
  );
}

const finalAccounts = await listRedeemerAccounts();
const finalAccount = finalAccounts.find((account) => account.id === updated.id) || updated;

console.log(JSON.stringify({
  ok: true,
  account: {
    id: finalAccount.id,
    ownerUserId: finalAccount.ownerUserId,
    ownerUserTag: finalAccount.ownerUserTag,
    hoyoverseAccountName: finalAccount.hoyoverseAccountName,
    games: finalAccount.games,
    server: finalAccount.server,
    updatedAt: finalAccount.updatedAt,
    importedFrom: storageStatePath,
  },
}, null, 2));
