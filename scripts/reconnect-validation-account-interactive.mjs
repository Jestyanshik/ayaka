import 'dotenv/config';
import {
  listRedeemerAccounts,
  upsertRedeemerAccount,
  updateRedeemerAccountsByPredicate,
} from '../src/redeemer/accountStore.js';
import { getRedeemGame } from '../src/redeemer/constants.js';
import { loadPlaywright } from '../src/redeemer/playwrightLoader.js';
import { hasHoYoLabCookies, hydrateAccountSession } from '../src/redeemer/sessionHydration.js';

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 2_000;

function parseArgs(argv) {
  const args = {
    accountId: '',
    game: '',
    server: '',
    name: '',
    headless: false,
  };

  for (let index = 2; index < argv.length; index += 1) {
    const token = String(argv[index] || '').trim();

    if (token === '--account' || token === '-a') {
      args.accountId = String(argv[index + 1] || '').trim();
      index += 1;
      continue;
    }

    if (token === '--game' || token === '-g') {
      args.game = String(argv[index + 1] || '').trim();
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
      continue;
    }

    if (token === '--headless') {
      args.headless = true;
    }
  }

  return args;
}

function printUsageAndExit() {
  console.error(
    'Usage: node scripts/reconnect-validation-account-interactive.mjs --account <account-id> [--game zzz] [--server Europe] [--name "Account Name"] [--headless]',
  );
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeCookieDomain(domain) {
  return String(domain || '').replace(/^\./u, '').toLowerCase();
}

function hasAuthCookies(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  return cookies.some((cookie) => {
    const name = String(cookie?.name || '').trim().toLowerCase();
    const domain = normalizeCookieDomain(cookie?.domain);
    return (
      ['ltoken_v2', 'ltuid_v2', 'cookie_token_v2', 'account_mid_v2', 'account_id_v2'].includes(name)
      && (/hoyolab\.com$/iu.test(domain) || /hoyoverse\.com$/iu.test(domain))
    );
  });
}

async function installSingleTabGuard(context) {
  await context.addInitScript(() => {
    const originalOpen = window.open.bind(window);
    window.open = function patchedOpen(url, target, features) {
      const normalizedTarget = typeof target === 'string' ? target.toLowerCase() : '';
      if (!normalizedTarget || normalizedTarget === '_blank') {
        if (typeof url === 'string' && url) {
          window.location.assign(url);
        }
        return window;
      }

      return originalOpen(url, target, features);
    };
  });

  context.on('page', (page) => {
    setTimeout(async () => {
      try {
        if (!page.isClosed() && page.url() === 'about:blank') {
          await page.close();
        }
      } catch {
        // ignore popup cleanup issues
      }
    }, 1_000);
  });
}

async function waitForManualLogin(context) {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let lastStatusLogAt = 0;

  while (Date.now() < deadline) {
    const storageState = await context.storageState();
    const hasHoYoLab = hasHoYoLabCookies(storageState);
    const hasAuth = hasAuthCookies(storageState);

    if (hasHoYoLab && hasAuth) {
      return storageState;
    }

    if (Date.now() - lastStatusLogAt >= 5_000) {
      if (hasAuth) {
        console.log('Auth cookies found, waiting for HoYoLab cookies to finish propagating...');
      } else if (hasHoYoLab) {
        console.log('HoYoLab page cookies found, waiting for actual login cookies...');
      } else {
        console.log('Waiting for login cookies...');
      }
      lastStatusLogAt = Date.now();
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error('Timed out while waiting for HoYoLab login cookies.');
}

const args = parseArgs(process.argv);
if (!args.accountId) {
  printUsageAndExit();
}

const accounts = await listRedeemerAccounts();
const existing = accounts.find((account) => account.id === args.accountId);
if (!existing) {
  throw new Error(`Redeemer account not found: ${args.accountId}`);
}

const selectedGameKey = (args.game || existing.games?.[0] || '').trim().toLowerCase();
if (!selectedGameKey) {
  throw new Error('Could not determine which game login page to open. Pass --game explicitly.');
}

const selectedGame = getRedeemGame(selectedGameKey);
const games = Array.isArray(existing.games) && existing.games.length > 0 ? existing.games : [selectedGameKey];

console.log(`Opening browser for ${selectedGame.label}`);
console.log(`Validation account: ${existing.id}`);
console.log(`Games on account: ${games.join(', ')}`);

const playwright = await loadPlaywright();
const browser = await playwright.chromium.launch({
  headless: args.headless,
  channel: process.platform === 'win32' ? 'msedge' : undefined,
});

try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  await installSingleTabGuard(context);

  const page = await context.newPage();
  await page.goto(selectedGame.loginUrl || selectedGame.redeemUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });

  console.log('Browser opened. Log in on HoYoLab and complete any captcha.');
  const storageState = await waitForManualLogin(context);
  const hydratedStorageState = await hydrateAccountSession({
    context,
    page,
    games,
    onStep: (message) => console.log(message),
  });

  if (!hasHoYoLabCookies(hydratedStorageState || storageState)) {
    throw new Error('HoYoLab cookies were not found after login hydration.');
  }

  const updated = await upsertRedeemerAccount({
    accountId: existing.id,
    ownerUserId: '',
    ownerUserTag: '',
    label: existing.label || existing.id,
    games,
    server: args.server || existing.server || 'Europe',
    storageState: hydratedStorageState || storageState,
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
    },
  }, null, 2));
} finally {
  await browser.close().catch(() => {});
}
