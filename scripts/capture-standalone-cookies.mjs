import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadPlaywright } from '../src/redeemer/playwrightLoader.js';
import { getRedeemGame } from '../src/redeemer/constants.js';
import { hasHoYoLabCookies, hydrateAccountSession } from '../src/redeemer/sessionHydration.js';

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 2_000;

function parseArgs(argv) {
  const args = {
    game: 'zzz',
    outDir: path.resolve(process.cwd(), 'storage', 'standalone-cookies'),
    headless: false,
  };

  for (let index = 2; index < argv.length; index += 1) {
    const token = String(argv[index] || '').trim();

    if (token === '--game' || token === '-g') {
      args.game = String(argv[index + 1] || '').trim().toLowerCase() || 'zzz';
      index += 1;
      continue;
    }

    if (token === '--out' || token === '-o') {
      args.outDir = path.resolve(String(argv[index + 1] || '').trim() || args.outDir);
      index += 1;
      continue;
    }

    if (token === '--headless') {
      args.headless = true;
    }
  }

  return args;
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

function buildCookieHeader(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  return cookies
    .filter((cookie) => cookie?.name && String(cookie.value || '').trim())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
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
const game = getRedeemGame(args.game);

await mkdir(args.outDir, { recursive: true });

console.log(`Opening browser for ${game.label}`);
console.log(`Output folder: ${args.outDir}`);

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
  await page.goto(game.loginUrl || game.redeemUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });

  console.log('Browser opened. Log in on HoYoLab and complete any captcha.');
  const storageState = await waitForManualLogin(context);
  const hydratedStorageState = await hydrateAccountSession({
    context,
    page,
    games: [game.key],
    onStep: (message) => console.log(message),
  });

  const finalState = hydratedStorageState || storageState;
  if (!hasHoYoLabCookies(finalState) || !hasAuthCookies(finalState)) {
    throw new Error('Login completed, but required cookies were not captured.');
  }

  const storageStatePath = path.join(args.outDir, `${game.key}-storageState.json`);
  const cookieHeaderPath = path.join(args.outDir, `${game.key}-cookie-header.txt`);

  await writeFile(storageStatePath, JSON.stringify(finalState, null, 2), 'utf8');
  await writeFile(cookieHeaderPath, `${buildCookieHeader(finalState)}\n`, 'utf8');

  console.log('');
  console.log(`Saved storage state: ${storageStatePath}`);
  console.log(`Saved cookie header: ${cookieHeaderPath}`);
  console.log('Use the cookie header value in standalone_crimsonwitch_auto_redeem.py as the token string.');
} finally {
  await browser.close().catch(() => {});
}
