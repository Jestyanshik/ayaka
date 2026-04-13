import 'dotenv/config';
import { listRedeemerAccounts, removeRedeemerAccountsByPredicate } from '../src/redeemer/accountStore.js';

const targets = new Set([
  'nirrtih',
  'n****ih',
  'clous miller',
]);

function normalize(value) {
  return String(value || '').trim().toLowerCase();
}

const before = await listRedeemerAccounts();
const removed = await removeRedeemerAccountsByPredicate((account) => (
  targets.has(normalize(account.hoyoverseAccountName))
));
const after = await listRedeemerAccounts();

console.log(`Redeemer accounts before: ${before.length}`);
console.log(`Removed: ${removed}`);
console.log(`Redeemer accounts after: ${after.length}`);
