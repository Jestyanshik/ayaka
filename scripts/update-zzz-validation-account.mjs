import 'dotenv/config';
import {
  listRedeemerAccounts,
  updateRedeemerAccountsByPredicate,
} from '../src/redeemer/accountStore.js';

function parseArgs(argv) {
  const args = {
    accountId: '',
    server: 'Europe',
    hoyoverseAccountName: '',
  };

  for (let index = 2; index < argv.length; index += 1) {
    const token = String(argv[index] || '').trim();

    if (token === '--account' || token === '-a') {
      args.accountId = String(argv[index + 1] || '').trim();
      index += 1;
      continue;
    }

    if (token === '--server' || token === '-s') {
      args.server = String(argv[index + 1] || '').trim() || 'Europe';
      index += 1;
      continue;
    }

    if (token === '--name' || token === '-n') {
      args.hoyoverseAccountName = String(argv[index + 1] || '').trim();
      index += 1;
    }
  }

  return args;
}

function printUsageAndExit() {
  console.error(
    'Usage: node scripts/update-zzz-validation-account.mjs --account <account-id> [--server Europe] [--name "Account Name"]',
  );
  process.exit(1);
}

const args = parseArgs(process.argv);
if (!args.accountId) {
  printUsageAndExit();
}

const accounts = await listRedeemerAccounts();
const target = accounts.find((account) => account.id === args.accountId);

if (!target) {
  console.error(`Redeemer account not found: ${args.accountId}`);
  process.exit(1);
}

const changed = await updateRedeemerAccountsByPredicate(
  (account) => account.id === args.accountId,
  (account) => ({
    ownerUserId: '',
    ownerUserTag: '',
    games: ['zzz'],
    server: args.server || account.server || 'Europe',
    ...(args.hoyoverseAccountName
      ? { hoyoverseAccountName: args.hoyoverseAccountName }
      : {}),
  }),
);

const updatedAccounts = await listRedeemerAccounts();
const updated = updatedAccounts.find((account) => account.id === args.accountId) || null;

console.log(JSON.stringify({
  changed,
  account: updated && {
    id: updated.id,
    ownerUserId: updated.ownerUserId,
    ownerUserTag: updated.ownerUserTag,
    hoyoverseAccountName: updated.hoyoverseAccountName,
    games: updated.games,
    server: updated.server,
    updatedAt: updated.updatedAt,
  },
}, null, 2));
