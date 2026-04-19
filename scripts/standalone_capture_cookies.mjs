#!/usr/bin/env node

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 2_000;
const HYDRATION_DELAY_MS = 1_500;

const GAME_CONFIGS = {
  genshin: {
    key: 'genshin',
    label: 'Genshin Impact',
    loginUrl: 'https://act.hoyolab.com/ys/event/signin-sea-v3/index.html?act_id=e202102251931481',
    redeemUrl: 'https://genshin.hoyoverse.com/en/gift',
  },
  hsr: {
    key: 'hsr',
    label: 'Honkai: Star Rail',
    loginUrl: 'https://act.hoyolab.com/bbs/event/signin/hkrpg/index.html?act_id=e202303301540311',
    redeemUrl: 'https://hsr.hoyoverse.com/gift',
  },
  zzz: {
    key: 'zzz',
    label: 'Zenless Zone Zero',
    loginUrl: 'https://act.hoyolab.com/bbs/event/signin/zzz/index.html?act_id=e202406031448091',
    redeemUrl: 'https://zenless.hoyoverse.com/redemption',
  },
};

function parseArgs(argv) {
  const args = {
    game: 'zzz',
    outDir: path.resolve(process.cwd(), 'storage', 'standalone-cookies'),
    headless: false,
  };

  for (let index = 2; index < argv.length; index += 1) {
    const token = String(argv[index] || '').trim();

    if (token === '--game' || token === '-g') {
      args.game = String(argv[index + 1] || '').trim().toLowerCase() || args.game;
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

function hasHoYoLabCookies(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  return cookies.some((cookie) => /(^|\.)hoyolab\.com$/iu.test(normalizeCookieDomain(cookie.domain)));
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

function uniqueUrls(values) {
  const seen = new Set();
  const result = [];

  for (const value of values) {
    const url = String(value || '').trim();
    if (!url || seen.has(url)) {
      continue;
    }

    seen.add(url);
    result.push(url);
  }

  return result;
}

function buildHydrationUrls(gameKey) {
  const game = GAME_CONFIGS[gameKey];
  return uniqueUrls([
    'https://www.hoyolab.com/',
    'https://act.hoyolab.com/',
    game.loginUrl,
    game.redeemUrl,
  ]);
}

async function hydrateSession({ context, page, gameKey }) {
  for (const url of buildHydrationUrls(gameKey)) {
    try {
      console.log(`Hydrating session via ${url}`);
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await page.waitForTimeout(HYDRATION_DELAY_MS);
    } catch (error) {
      console.log(`Hydration warning for ${url}: ${error.message}`);
    }
  }

  return context.storageState();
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

async function main() {
  const args = parseArgs(process.argv);
  const game = GAME_CONFIGS[args.game];
  if (!game) {
    throw new Error(`Unknown game: ${args.game}. Use genshin, hsr, or zzz.`);
  }

  let playwright;
  try {
    playwright = await import('playwright');
  } catch (error) {
    throw new Error('Playwright is not installed. Run `npm install` and `npx playwright install chromium` first.', { cause: error });
  }

  await mkdir(args.outDir, { recursive: true });

  console.log(`Opening browser for ${game.label}`);
  console.log(`Output folder: ${args.outDir}`);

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
    const initialState = await waitForManualLogin(context);
    const finalState = await hydrateSession({
      context,
      page,
      gameKey: game.key,
    }) || initialState;

    if (!hasHoYoLabCookies(finalState) || !hasAuthCookies(finalState)) {
      throw new Error('Required HoYoLab/auth cookies were not captured.');
    }

    const storageStatePath = path.join(args.outDir, `${game.key}-storageState.json`);
    const cookieHeaderPath = path.join(args.outDir, `${game.key}-cookie-header.txt`);

    await writeFile(storageStatePath, JSON.stringify(finalState, null, 2), 'utf8');
    await writeFile(cookieHeaderPath, `${buildCookieHeader(finalState)}\n`, 'utf8');

    console.log('');
    console.log(`Saved storage state: ${storageStatePath}`);
    console.log(`Saved cookie header: ${cookieHeaderPath}`);
    console.log('Use the cookie-header text as the token value in standalone_crimsonwitch_auto_redeem.py.');
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
