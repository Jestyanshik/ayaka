param(
  [string]$ConnectUrl
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Write-Step {
  param([string]$Message)
  Write-Host "[Ayaka Redeem Helper] $Message"
}

function Get-EmbeddedHelperCode {
  @'
import crypto from 'node:crypto';
import process from 'node:process';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 2_500;
const SUCCESS_CLOSE_DELAY_MS = 4_000;
const CONNECT_RETRY_DELAY_MS = 1_500;
const CONNECT_RETRY_COUNT = 5;
const VERIFY_URL = 'https://passport-api-sg.hoyoverse.com/account/ma-passport/token/verifyCookieToken';
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const HYDRATION_DELAY_MS = 1_500;
const HOYOLAB_ROOT_URL = 'https://www.hoyolab.com/';
const HOYOLAB_ACT_ROOT_URL = 'https://act.hoyolab.com/';
const CHECK_IN_PAGE_URLS = {
  genshin: 'https://act.hoyolab.com/ys/event/signin-sea-v3/index.html?act_id=e202102251931481',
  hsr: 'https://act.hoyolab.com/bbs/event/signin/hkrpg/index.html?act_id=e202303301540311',
  zzz: 'https://act.hoyolab.com/bbs/event/signin/zzz/index.html?act_id=e202406031448091',
};
const REDEEM_PAGE_URLS = {
  genshin: 'https://genshin.hoyoverse.com/en/gift',
  hsr: 'https://hsr.hoyoverse.com/gift',
  zzz: 'https://zenless.hoyoverse.com/redemption',
};
const BLANK_POPUP_CLOSE_DELAY_MS = 1500;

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

function normalizePem(value) {
  return String(value || '')
    .trim()
    .replace(/\\n/gu, '\n');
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
    try {
      await fetchTextDetailed(healthUrl, {
        method: 'GET',
      });
    } catch (error) {
      throw new Error(`Cannot reach the local redeem server. ${error.message}`);
    }
  });
}

function encryptTransportPayload(payload, publicKeyPem) {
  const publicKey = normalizePem(publicKeyPem);
  if (!publicKey) {
    throw new Error('Public key is required for transport encryption.');
  }

  const iv = crypto.randomBytes(12);
  const sessionKey = crypto.randomBytes(32);
  const cipher = crypto.createCipheriv('aes-256-gcm', sessionKey, iv);
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const encryptedData = Buffer.concat([
    cipher.update(json, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  const encryptedKey = crypto.publicEncrypt({
    key: publicKey,
    oaepHash: 'sha256',
    padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
  }, sessionKey);

  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm+rsa-oaep-sha256',
    key: encryptedKey.toString('base64'),
    iv: iv.toString('base64'),
    tag: authTag.toString('base64'),
    data: encryptedData.toString('base64'),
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

function buildHydrationUrls(games = []) {
  const normalizedGames = [...new Set(
    (Array.isArray(games) ? games : [])
      .map((game) => String(game || '').trim().toLowerCase())
      .filter(Boolean),
  )];

  return uniqueUrls([
    HOYOLAB_ROOT_URL,
    HOYOLAB_ACT_ROOT_URL,
    ...normalizedGames.map((gameKey) => CHECK_IN_PAGE_URLS[gameKey]).filter(Boolean),
    ...normalizedGames.map((gameKey) => REDEEM_PAGE_URLS[gameKey]).filter(Boolean),
  ]);
}

async function hydrateAccountSession({
  context,
  page = null,
  games = [],
  onStep = () => {},
}) {
  const targetPage = page || await context.newPage();
  const hydrationUrls = buildHydrationUrls(games);

  for (const url of hydrationUrls) {
    try {
      onStep(`Hydrating session via ${url}`);
      await targetPage.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await targetPage.waitForTimeout(HYDRATION_DELAY_MS);
    } catch (error) {
      onStep(`Hydration warning for ${url}: ${error.message}`);
    }
  }

  return context.storageState();
}

function hasHoYoLabCookies(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  return cookies.some((cookie) => /(^|\.)hoyolab\.com$/iu.test(String(cookie.domain || '').replace(/^\./u, '').toLowerCase()));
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

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const connectUrl = normalizeConnectUrl(args.get('connect'));
  console.log(`Fetching connect bootstrap: ${connectUrl}`);
  await preflightConnectUrl(connectUrl);

  const bootstrap = await fetchBootstrap(connectUrl);
  console.log(`Account alias: ${bootstrap.accountAlias}`);
  console.log(`Games: ${(bootstrap.games || []).join(', ')}`);
  console.log(`Server: ${bootstrap.server || 'Not set'}`);
  console.log(`Opening browser for: ${bootstrap.loginGameLabel}`);

  const { chromium } = await import('playwright');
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

    console.log('Browser opened. Log in on the official HoYoLab page and complete any captcha if it appears.');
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

    console.log('Uploading encrypted session...');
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

main().catch((error) => {
  console.error(`Redeem helper failed: ${error.message}`);
  process.exit(1);
});
'@
}

function Get-NodeArchitecture {
  if ([Environment]::Is64BitOperatingSystem -eq $false) {
    throw '32-bit Windows is not supported.'
  }

  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
    return 'arm64'
  }

  return 'x64'
}

function Ensure-Directory {
  param([string]$Path)

  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Path $Path | Out-Null
  }
}

function Ensure-PortableNode {
  param(
    [string]$CacheRoot,
    [string]$Architecture
  )

  $nodeVersion = 'v18.20.4'
  $nodeFolderName = "node-$nodeVersion-win-$Architecture"
  $nodeRoot = Join-Path $CacheRoot $nodeFolderName
  $nodeExe = Join-Path $nodeRoot 'node.exe'

  if (Test-Path -LiteralPath $nodeExe) {
    return @{
      NodeRoot = $nodeRoot
      NodeExe = $nodeExe
      NpmCmd = Join-Path $nodeRoot 'npm.cmd'
      NpxCmd = Join-Path $nodeRoot 'npx.cmd'
    }
  }

  $zipPath = Join-Path $CacheRoot "$nodeFolderName.zip"
  $downloadUrl = "https://nodejs.org/dist/$nodeVersion/$nodeFolderName.zip"
  Write-Step "Downloading portable Node.js $nodeVersion ($Architecture)..."
  Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath
  Write-Step 'Extracting portable Node.js...'
  Expand-Archive -LiteralPath $zipPath -DestinationPath $CacheRoot -Force

  return @{
    NodeRoot = $nodeRoot
    NodeExe = $nodeExe
    NpmCmd = Join-Path $nodeRoot 'npm.cmd'
    NpxCmd = Join-Path $nodeRoot 'npx.cmd'
  }
}

function Ensure-HelperRuntime {
  param([string]$RuntimeRoot)

  Ensure-Directory -Path $RuntimeRoot

  $packageJsonPath = Join-Path $RuntimeRoot 'package.json'
  $helperPath = Join-Path $RuntimeRoot 'redeem-helper.mjs'
  $packageJson = @'
{
  "name": "ayaka-redeem-helper-runtime",
  "private": true,
  "type": "module",
  "dependencies": {
    "playwright": "1.59.1"
  }
}
'@

  Set-Content -LiteralPath $packageJsonPath -Value $packageJson -Encoding UTF8
  Set-Content -LiteralPath $helperPath -Value (Get-EmbeddedHelperCode) -Encoding UTF8

  return @{
    PackageJsonPath = $packageJsonPath
    HelperPath = $helperPath
  }
}

function Ensure-HelperDependencies {
  param(
    [string]$RuntimeRoot,
    [string]$NpmCmd,
    [string]$NpxCmd
  )

  $nodeModulesPath = Join-Path $RuntimeRoot 'node_modules'
  $playwrightBrowserPath = Join-Path $RuntimeRoot 'ms-playwright'
  $env:PLAYWRIGHT_BROWSERS_PATH = $playwrightBrowserPath

  if (-not (Test-Path -LiteralPath $nodeModulesPath)) {
    Write-Step 'Installing helper dependencies...'
    & $NpmCmd install --no-fund --no-audit --omit=dev
    if ($LASTEXITCODE -ne 0) {
      throw 'npm install failed.'
    }
  }

  $chromiumMarker = Get-ChildItem -Path $playwrightBrowserPath -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like 'chromium-*' } |
    Select-Object -First 1

  if (-not $chromiumMarker) {
    Write-Step 'Installing Chromium for Playwright...'
    & $NpxCmd playwright install chromium
    if ($LASTEXITCODE -ne 0) {
      throw 'Playwright browser install failed.'
    }
  }
}

if (-not $ConnectUrl) {
  $ConnectUrl = Read-Host 'Paste the full connect URL from Discord'
}

$ConnectUrl = "$ConnectUrl".Trim()
if (-not $ConnectUrl) {
  throw 'Connect URL is required.'
}

$cacheRoot = Join-Path $env:LOCALAPPDATA 'AyakaRedeemHelper'
$runtimeRoot = Join-Path $cacheRoot 'runtime'
$logsRoot = Join-Path $cacheRoot 'logs'
Ensure-Directory -Path $cacheRoot
Ensure-Directory -Path $logsRoot

$architecture = Get-NodeArchitecture
$portableNode = Ensure-PortableNode -CacheRoot $cacheRoot -Architecture $architecture
Ensure-HelperRuntime -RuntimeRoot $runtimeRoot | Out-Null

Push-Location $runtimeRoot
try {
  Ensure-HelperDependencies -RuntimeRoot $runtimeRoot -NpmCmd $portableNode.NpmCmd -NpxCmd $portableNode.NpxCmd

  $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $runtimeRoot 'ms-playwright'
  $helperLogPath = Join-Path $logsRoot ("helper-" + (Get-Date -Format "yyyy-MM-dd_HH-mm-ss") + ".log")
  Write-Step 'Starting redeem helper...'
  Write-Step "Helper log: $helperLogPath"
  & $portableNode.NodeExe (Join-Path $runtimeRoot 'redeem-helper.mjs') --connect $ConnectUrl 2>&1 |
    Tee-Object -FilePath $helperLogPath
  $nodeExitCode = $LASTEXITCODE
  if ($nodeExitCode -ne 0) {
    throw "Redeem helper process failed with exit code $nodeExitCode. See log: $helperLogPath"
  }
} finally {
  Pop-Location
}

Write-Step 'Done. The encrypted session was uploaded successfully.'
