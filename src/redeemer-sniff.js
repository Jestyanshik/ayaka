import 'dotenv/config';
import path from 'node:path';
import readline from 'node:readline/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { stdin as input, stdout as output } from 'node:process';
import { loadRedeemerAccount } from './redeemer/accountStore.js';
import { getRedeemGame } from './redeemer/constants.js';
import { loadPlaywright } from './redeemer/playwrightLoader.js';

function parseArgs(argv) {
  const args = {
    accountId: '',
    game: '',
    code: '',
    server: '',
  };

  for (let index = 2; index < argv.length; index += 1) {
    const current = argv[index];

    if (current === '--account' || current === '-a') {
      args.accountId = argv[index + 1] || '';
      index += 1;
      continue;
    }

    if (current === '--game' || current === '-g') {
      args.game = argv[index + 1] || '';
      index += 1;
      continue;
    }

    if (current === '--code' || current === '-c') {
      args.code = argv[index + 1] || '';
      index += 1;
      continue;
    }

    if (current === '--server' || current === '-s') {
      args.server = argv[index + 1] || '';
      index += 1;
    }
  }

  return args;
}

function normalizeBody(value, maxLength = 20_000) {
  return String(value || '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength);
}

function shouldTrackUrl(url) {
  return /redeem|gift|redemption|cdkey|code|verifyCookieToken|getUserGameRolesByCookieToken|public-operation|passport-api|api-account-os/iu.test(url);
}

function buildDebugStamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-');
}

async function ensureDebugDir() {
  const debugDir = path.join(process.cwd(), 'storage', 'redeemer-debug');
  await mkdir(debugDir, { recursive: true });
  return debugDir;
}

async function waitForEnter() {
  const rl = readline.createInterface({ input, output });
  try {
    await rl.question('Press Enter after you finish the manual redeem flow in the browser...');
  } finally {
    rl.close();
  }
}

async function collectResponseBody(response) {
  try {
    const headers = response.headers();
    const contentType = headers['content-type'] || '';

    if (!/json|text|javascript|html/iu.test(contentType)) {
      return '';
    }

    return normalizeBody(await response.text());
  } catch {
    return '';
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.accountId || !args.game) {
    throw new Error('Usage: npm run redeem:sniff -- --account <id> --game <genshin|hsr|zzz> [--code PROMOCODE] [--server SERVER]');
  }

  const game = getRedeemGame(args.game);
  const account = await loadRedeemerAccount(args.accountId);
  if (!account?.storageState) {
    throw new Error(`Stored session for account "${args.accountId}" was not found.`);
  }

  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: false });
  const events = [];

  try {
    const context = await browser.newContext({
      storageState: account.storageState,
    });
    const page = await context.newPage();

    context.on('request', (request) => {
      const url = request.url();
      if (!shouldTrackUrl(url)) {
        return;
      }

      events.push({
        type: 'request',
        ts: new Date().toISOString(),
        method: request.method(),
        resourceType: request.resourceType(),
        url,
        postData: normalizeBody(request.postData() || ''),
        headers: request.headers(),
      });
    });

    context.on('response', async (response) => {
      const url = response.url();
      if (!shouldTrackUrl(url)) {
        return;
      }

      events.push({
        type: 'response',
        ts: new Date().toISOString(),
        status: response.status(),
        url,
        headers: response.headers(),
        body: await collectResponseBody(response),
      });
    });

    await page.goto(game.redeemUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });

    if (args.code) {
      console.log(`Sniff target code: ${args.code}`);
    }
    if (args.server || account.server) {
      console.log(`Configured server: ${args.server || account.server}`);
    }

    console.log(`Opened ${game.label} redeem page in a visible browser.`);
    console.log('Complete the flow manually: login if needed, choose server/character, enter the code, and submit it.');

    await waitForEnter();

    const debugDir = await ensureDebugDir();
    const debugPath = path.join(
      debugDir,
      `redeem-sniff-${game.key}-${args.accountId}-${buildDebugStamp()}.json`,
    );

    await writeFile(debugPath, JSON.stringify({
      accountId: args.accountId,
      game: game.key,
      pageUrl: game.redeemUrl,
      title: await page.title().catch(() => ''),
      configuredCode: args.code || '',
      configuredServer: args.server || account.server || '',
      events,
    }, null, 2), 'utf8');

    console.log(`Saved sniff log: ${debugPath}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`Redeem sniff failed: ${error.message}`);
  process.exitCode = 1;
});
