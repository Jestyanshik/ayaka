import 'dotenv/config';
import process from 'node:process';
import { getRedeemGame } from './redeemer/constants.js';
import { loadPlaywright } from './redeemer/playwrightLoader.js';
import { hasHoYoLabCookies, hydrateAccountSession } from './redeemer/sessionHydration.js';
import { encryptTransportPayload } from './redeemer/transportEncryption.js';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 2_500;
const SUCCESS_CLOSE_DELAY_MS = 4_000;
const CONNECT_RETRY_DELAY_MS = 1_500;
const CONNECT_RETRY_COUNT = 5;
const VERIFY_URL = 'https://passport-api-sg.hoyoverse.com/account/ma-passport/token/verifyCookieToken';
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const BLANK_POPUP_CLOSE_DELAY_MS = 1500;

function printUsage() {
  console.log([
    'Usage:',
    '  node src/redeemer-helper.js --connect <connect-url>',
    '',
    'Example:',
    '  node src/redeemer-helper.js --connect https://your-host/redeem/connect/<token>',
    '',
    'Windows without installed Node.js:',
    '  Use Start-RedeemHelper.cmd from redeem-helper-windows.zip',
  ].join('\n'));
}

function parseCliArgs(argv) {
  const args = new Map();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      continue;
    }

    const key = token.slice(2);
    const value = argv[index + 1] && !argv[index + 1].startsWith('--')
      ? argv[index + 1]
      : 'true';
    args.set(key, value);

    if (value !== 'true') {
      index += 1;
    }
  }

  return args;
}

function normalizeConnectUrl(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) {
    throw new Error('Connect URL is required.');
  }

  const url = new URL(value);
  if (!/\/redeem\/connect\/[^/]+$/iu.test(url.pathname)) {
    throw new Error('Connect URL must look like /redeem/connect/<token>.');
  }

  if (url.hostname === 'localhost') {
    url.hostname = '127.0.0.1';
  }

  return url.toString().replace(/\/+$/u, '');
}

function normalizeRuntimeUrl(rawValue) {
  const url = new URL(rawValue);
  if (url.hostname === 'localhost') {
    url.hostname = '127.0.0.1';
  }

  return url.toString();
}

async function fetchTextDetailed(url, options = {}) {
  try {
    const response = await fetch(url, options);
    const responseText = await response.text();
    return { response, responseText };
  } catch (error) {
    const reason = error?.cause?.message || error?.message || 'unknown network error';
    throw new Error(`Request to ${url} failed: ${reason}`);
  }
}

async function retryOperation(label, operation, attempts = CONNECT_RETRY_COUNT) {
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        console.log(`${label} failed (attempt ${attempt}/${attempts}): ${error.message}. Retrying...`);
        await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_DELAY_MS));
      }
    }
  }

  throw lastError;
}

async function preflightConnectUrl(connectUrl) {
  const healthUrl = normalizeRuntimeUrl(connectUrl);
  await retryOperation('Connect preflight', async () => {
    await fetchTextDetailed(healthUrl, {
      method: 'GET',
    });
  });
}

function buildCookieSummary(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  const authCookieNames = new Set([
    'ltoken',
    'ltoken_v2',
    'ltmid',
    'ltmid_v2',
    'ltuid',
    'ltuid_v2',
    'cookie_token',
    'cookie_token_v2',
    'account_mid_v2',
    'account_id_v2',
  ]);
  const matchedCookies = cookies.filter((cookie) => authCookieNames.has(cookie.name) && String(cookie.value || '').trim());
  const hoyolabCookieNames = [...new Set(
    cookies
      .filter((cookie) => /(^|\.)hoyolab\.com$/iu.test(String(cookie.domain || '').replace(/^\./u, '').toLowerCase()))
      .map((cookie) => cookie.name)
      .filter(Boolean),
  )].sort();

  return {
    hasAuthCookies: matchedCookies.length > 0,
    matchedCookieNames: [...new Set(matchedCookies.map((cookie) => cookie.name))].sort(),
    hasHoYoLabCookies: hoyolabCookieNames.length > 0,
    hoyolabCookieNames,
  };
}

function buildCookieHeader(storageState, url) {
  const targetUrl = new URL(url);
  const targetHost = targetUrl.hostname.toLowerCase();
  const targetPath = targetUrl.pathname || '/';
  const isSecure = targetUrl.protocol === 'https:';
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];

  return cookies
    .filter((cookie) => {
      const cookieDomain = String(cookie.domain || '').replace(/^\./u, '').toLowerCase();
      const cookiePath = cookie.path || '/';
      const hostMatches = cookieDomain
        ? targetHost === cookieDomain || targetHost.endsWith(`.${cookieDomain}`)
        : false;
      const pathMatches = targetPath.startsWith(cookiePath);
      const secureMatches = !cookie.secure || isSecure;
      return hostMatches && pathMatches && secureMatches && String(cookie.value || '').trim();
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

async function verifyHoYoverseSession(storageState) {
  const cookieHeader = buildCookieHeader(storageState, VERIFY_URL);
  if (!cookieHeader) {
    return {
      ok: false,
      message: 'Waiting for HoYoverse API cookies to appear after HoYoLab login.',
    };
  }

  try {
    const response = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        'user-agent': DEFAULT_USER_AGENT,
        referer: 'https://genshin.hoyoverse.com/',
        'x-rpc-app_id': 'ce1tbuwb00zk',
        'x-rpc-client_type': '5',
        'x-rpc-game_biz': 'hk4e_global',
        'x-rpc-language': 'en',
        'x-rpc-sdk_version': '2.51.0',
        cookie: cookieHeader,
      },
      body: JSON.stringify({}),
    });
    const payload = await response.json().catch(() => null);
    const ok = payload?.retcode === 0;
    return {
      ok,
      message: payload?.message || '',
      accountName: String(payload?.data?.user_info?.account_name || '').trim(),
    };
  } catch (error) {
    return {
      ok: false,
      message: error?.cause?.message || error?.message || 'Session verification failed.',
    };
  }
}

async function waitForManualLogin({ context, page, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let lastStatusLogAt = 0;

  while (Date.now() < deadline) {
    const storageState = await context.storageState();
    const cookieSummary = buildCookieSummary(storageState);
    if (cookieSummary.hasAuthCookies) {
      if (cookieSummary.hasHoYoLabCookies) {
        return {
          storageState,
          matchedCookieNames: cookieSummary.matchedCookieNames,
          accountName: '',
        };
      }

      const verification = await verifyHoYoverseSession(storageState);
      if (verification.ok) {
        return {
          storageState,
          matchedCookieNames: cookieSummary.matchedCookieNames,
          accountName: verification.accountName,
        };
      }

      if (Date.now() - lastStatusLogAt >= 5_000) {
        const hoyolabDetails = cookieSummary.hoyolabCookieNames.length > 0
          ? ` | HoYoLab cookies: ${cookieSummary.hoyolabCookieNames.join(', ')}`
          : '';
        console.log(`Auth cookies found, waiting for valid session... ${verification.message || 'not ready yet'}${hoyolabDetails}`);
        lastStatusLogAt = Date.now();
      }
    }

    if (page.isClosed()) {
      throw new Error('Browser window was closed before login completed.');
    }

    await page.waitForTimeout(POLL_INTERVAL_MS);
  }

  throw new Error('Timed out while waiting for HoYoLab login cookies.');
}

async function fetchBootstrap(connectUrl) {
  const { response, responseText } = await retryOperation('Bootstrap request', async () => (
    fetchTextDetailed(`${normalizeRuntimeUrl(connectUrl)}/bootstrap`)
  ));
  const data = responseText ? JSON.parse(responseText) : null;

  if (!response.ok) {
    throw new Error(data?.error || `Bootstrap request failed with status ${response.status}.`);
  }

  return data;
}

async function uploadEncryptedSession({ uploadUrl, payload }) {
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { response, responseText } = await fetchTextDetailed(uploadUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({ payload }),
      });
      const data = responseText ? JSON.parse(responseText) : null;

      if (!response.ok) {
        throw new Error(data?.error || `Upload failed with status ${response.status}.`);
      }

      return data;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        console.log(`Upload attempt ${attempt} failed: ${error?.cause?.message || error?.message || 'unknown error'}. Retrying...`);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
    }
  }

  throw new Error(lastError?.cause?.message || lastError?.message || 'Upload failed.');
}

function watchBlankPopups(context, primaryPage) {
  context.on('page', (popup) => {
    if (popup === primaryPage) {
      return;
    }

    setTimeout(async () => {
      try {
        if (popup.isClosed()) {
          return;
        }

        const url = popup.url();
        if (!url || url === 'about:blank') {
          await popup.close().catch(() => {});
          await primaryPage.bringToFront().catch(() => {});
        }
      } catch {
        // ignore popup cleanup failures
      }
    }, BLANK_POPUP_CLOSE_DELAY_MS);
  });
}

async function forceSingleTabLoginFlow(context) {
  await context.addInitScript(() => {
    const nativeWindowOpen = window.open.bind(window);

    window.open = function patchedWindowOpen(url, target, features) {
      const normalizedUrl = String(url || '').trim();
      const normalizedTarget = String(target || '').trim().toLowerCase();

      if (!normalizedUrl || normalizedUrl === 'about:blank') {
        return window;
      }

      if (!normalizedTarget || normalizedTarget === '_blank') {
        window.location.assign(normalizedUrl);
        return window;
      }

      return nativeWindowOpen(url, target, features);
    };
  });
}

async function run() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.has('help') || !args.has('connect')) {
    printUsage();
    process.exit(args.has('help') ? 0 : 1);
  }

  const connectUrl = normalizeConnectUrl(args.get('connect'));
  console.log(`Fetching connect bootstrap: ${connectUrl}`);
  await preflightConnectUrl(connectUrl);
  const bootstrap = await fetchBootstrap(connectUrl);
  const loginGame = getRedeemGame(bootstrap.loginGame);
  console.log(`Games: ${(bootstrap.games || []).join(', ')}`);
  console.log(`Server: ${bootstrap.server || 'Not set'}`);
  console.log(`Opening browser for: ${loginGame.label}`);

  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({
    headless: false,
  });
  let shouldCloseBrowser = false;

  try {
    const context = await browser.newContext();
    await forceSingleTabLoginFlow(context);
    const page = await context.newPage();
    watchBlankPopups(context, page);
    await page.goto(bootstrap.loginUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });

    console.log('Browser opened. Ask the user to log in on the official HoYoLab page.');
    const { storageState, matchedCookieNames, accountName } = await waitForManualLogin({
      context,
      page,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });

    console.log(`Hydrating session coverage for games: ${(bootstrap.games || []).join(', ') || bootstrap.loginGame}`);
    const hydratedStorageState = await hydrateAccountSession({
      context,
      page,
      games: bootstrap.games || [bootstrap.loginGame],
      onStep: (message) => {
        console.log(message);
      },
    });
    if (!hasHoYoLabCookies(hydratedStorageState || storageState)) {
      throw new Error('HoYoLab cookies were not captured. Open hoyolab.com in the same browser session, confirm you are signed in, and run the helper again.');
    }

    console.log(`Login cookies detected: ${matchedCookieNames.join(', ')}`);
    if (accountName) {
      console.log(`Verified HoYoLab account: ${accountName}`);
    }
    const transportEnvelope = encryptTransportPayload({
      storageState: hydratedStorageState || storageState,
      capturedAt: new Date().toISOString(),
      games: bootstrap.games,
      server: bootstrap.server || '',
      loginGame: bootstrap.loginGame,
      helperVersion: 1,
    }, bootstrap.publicKeyPem);

    console.log('Uploading encrypted session to server...');
    const uploadResult = await uploadEncryptedSession({
      uploadUrl: normalizeRuntimeUrl(bootstrap.uploadUrl),
      payload: transportEnvelope,
    });
    console.log(uploadResult.message || 'Encrypted session uploaded successfully.');
    console.log(`Browser will close in ${Math.round(SUCCESS_CLOSE_DELAY_MS / 1000)} seconds...`);
    await page.waitForTimeout(SUCCESS_CLOSE_DELAY_MS).catch(() => {});
    shouldCloseBrowser = true;
  } finally {
    if (shouldCloseBrowser) {
      await browser.close().catch(() => {});
    } else {
      console.log('Browser left open because the helper did not finish successfully.');
    }
  }
}

run().catch((error) => {
  console.error(`Redeem helper failed: ${error.message}`);
  process.exit(1);
});
