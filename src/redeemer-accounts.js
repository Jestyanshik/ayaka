import { listRedeemerAccounts } from './redeemer/accountStore.js';

async function main() {
  const accounts = await listRedeemerAccounts();

  if (accounts.length === 0) {
    console.log('No redeem accounts configured yet.');
    return;
  }

  console.log('Configured redeem accounts:');
  for (const account of accounts) {
    console.log(`- ${account.id} | label=${account.label} | hoyo=${account.hoyoverseAccountName || 'unknown'} | games=${account.games.join(', ')} | server=${account.server || 'unknown'}`);
  }
}

main().catch((error) => {
  console.error(`Failed to list redeem accounts: ${error.message}`);
  process.exitCode = 1;
});
