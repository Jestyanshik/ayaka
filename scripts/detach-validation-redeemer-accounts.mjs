import 'dotenv/config';
import {
  listRedeemerAccounts,
  updateRedeemerAccountsByPredicate,
} from '../src/redeemer/accountStore.js';

const TARGET_ACCOUNT_IDS = new Set([
  '467396986279034881-eindrucksvoll1-genshin-europe',
  '467396986279034881-eindrucksvoll2-hsr-europe',
  '467396986279034881-eindrucksvoll3-zzz-europe',
]);

const changed = await updateRedeemerAccountsByPredicate(
  (account) => TARGET_ACCOUNT_IDS.has(account.id),
  () => ({
    ownerUserId: '',
    ownerUserTag: '',
  }),
);

const accounts = await listRedeemerAccounts();
const detachedAccounts = accounts.filter((account) => TARGET_ACCOUNT_IDS.has(account.id));

console.log(JSON.stringify({
  changed,
  detachedAccounts: detachedAccounts.map((account) => ({
    id: account.id,
    ownerUserId: account.ownerUserId,
    ownerUserTag: account.ownerUserTag,
    hoyoverseAccountName: account.hoyoverseAccountName,
    games: account.games,
    server: account.server,
  })),
}, null, 2));
