import 'dotenv/config';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { redeemerConfig } from './config.js';
import { logToFile } from './logger.js';
import { upsertRedeemerAccount } from './redeemer/accountStore.js';
import { getRedeemGame, REDEEM_GAME_KEYS } from './redeemer/constants.js';
import { loadPlaywright } from './redeemer/playwrightLoader.js';
import { hasHoYoLabCookies, hydrateAccountSession } from './redeemer/sessionHydration.js';

function parseArgs(argv) {
  const args = {
    accountId: '',
    game: redeemerConfig.defaultGame,
    label: '',
  };

  for (let index = 2; index < argv.length; index += 1) {
    const current = argv[index];

    if (current === '--account' || current === '-a') {
      args.accountId = argv[index + 1] || '';
      index += 1;
      continue;
    }

    if (current === '--game' || current === '-g') {
      args.game = argv[index + 1] || args.game;
      index += 1;
      continue;
    }

    if (current === '--label' || current === '-l') {
      args.label = argv[index + 1] || '';
      index += 1;
    }
  }

  return args;
}

async function askMissingArgs(args) {
  const rl = readline.createInterface({ input, output });

  try {
    if (!args.accountId) {
      args.accountId = (await rl.question('Account ID (example: main): ')).trim();
    }

    if (!args.game) {
      args.game = (await rl.question(`Game (${REDEEM_GAME_KEYS.join('/')}): `)).trim();
    }

    if (!args.label) {
      args.label = (await rl.question('Label (optional, Enter to skip): ')).trim();
    }
  } finally {
    rl.close();
  }

  return args;
}

async function waitForEnter(promptText) {
  const rl = readline.createInterface({ input, output });
  try {
    await rl.question(promptText);
  } finally {
    rl.close();
  }
}

async function main() {
  let args = parseArgs(process.argv);
  args = await askMissingArgs(args);

  if (!args.accountId) {
    throw new Error('Account ID is required.');
  }

  const game = getRedeemGame(args.game);
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({
    headless: false,
  });

  const context = await browser.newContext();
  const page = await context.newPage();

  console.log('');
  console.log(`Opening ${game.label} HoYoLab page for manual login...`);
  console.log(`URL: ${game.loginUrl || game.redeemUrl}`);
  console.log('1. Log in manually in the opened browser window.');
  console.log('2. Make sure the HoYoLab page is fully loaded under your account.');
  console.log('3. Return here and press Enter. The encrypted session cookies will be saved to Google Sheets.');
  console.log('');

  await page.goto(game.loginUrl || game.redeemUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });

  await waitForEnter('Press Enter after login is complete and the HoYoLab page is visible...');

  const storageState = await hydrateAccountSession({
    context,
    page,
    games: REDEEM_GAME_KEYS,
    onStep: (message) => {
      console.log(message);
    },
  });
  if (!hasHoYoLabCookies(storageState)) {
    throw new Error('HoYoLab cookies were not captured. Open hoyolab.com in the same browser session, confirm login there, and retry saving the session.');
  }

  const account = await upsertRedeemerAccount({
    accountId: args.accountId,
    label: args.label || args.accountId,
    games: REDEEM_GAME_KEYS,
    storageState,
  });

  await browser.close();

  logToFile(`Saved HoYoLab session for account ${account.id} (${game.key}) with redeem + HoYoLab coverage.`);
  console.log('');
  console.log('Session saved successfully.');
  console.log(`Account ID: ${account.id}`);
  console.log('Storage: Google Sheets (encrypted)');
  console.log('Next step: use this stored session for automated redeem/status checks.');
}

main().catch((error) => {
  console.error(`Redeemer login setup failed: ${error.message}`);
  process.exitCode = 1;
});
