import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  redeemGenshinCodeDirect,
  redeemHSRCodeDirect,
  redeemZZZCodeDirect,
} from './redeemer/directRedeem.js';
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

function normalizeText(value) {
  return String(value || '')
    .replace(/\s+/gu, ' ')
    .trim();
}

async function findFirstVisible(page, selectors) {
  const contexts = [page, ...page.frames()];

  for (const context of contexts) {
    for (const selector of selectors) {
      const locator = context.locator(selector).first();
      const count = await locator.count().catch(() => 0);
      if (count === 0) {
        continue;
      }

      const visible = await locator.isVisible({ timeout: 250 }).catch(() => false);
      const enabled = await locator.isEnabled({ timeout: 250 }).catch(() => false);
      const editable = await locator.isEditable({ timeout: 250 }).catch(() => false);

      if (count > 0 && visible && enabled && editable) {
        return { context, selector, locator };
      }
    }
  }

  return null;
}

async function clickFirstVisible(page, selectors) {
  const contexts = [page, ...page.frames()];

  for (const context of contexts) {
    for (const selector of selectors) {
      const locator = context.locator(selector).first();
      const count = await locator.count().catch(() => 0);
      if (count === 0) {
        continue;
      }

      const visible = await locator.isVisible({ timeout: 250 }).catch(() => false);
      const enabled = await locator.isEnabled({ timeout: 250 }).catch(() => false);

      if (count > 0 && visible && enabled) {
        await locator.click({ timeout: 5_000 });
        return {
          clicked: true,
          selector,
          url: typeof context.url === 'function' ? context.url() : page.url(),
        };
      }
    }
  }

  return {
    clicked: false,
    selector: '',
    url: page.url(),
  };
}

async function clickServerOption(page, serverLabel) {
  const contexts = [page, ...page.frames()];
  const exactTextPattern = new RegExp(`^${serverLabel.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'iu');
  const selectors = [
    `[role="option"]:has-text("${serverLabel}")`,
    `[role="menuitem"]:has-text("${serverLabel}")`,
    `[role="listbox"] *:has-text("${serverLabel}")`,
    `[class*="select"] [class*="option"]:has-text("${serverLabel}")`,
    `[class*="dropdown"] [class*="item"]:has-text("${serverLabel}")`,
    `li:has-text("${serverLabel}")`,
  ];

  for (const context of contexts) {
    for (const selector of selectors) {
      const locator = context.locator(selector);
      const count = await locator.count().catch(() => 0);

      for (let index = 0; index < count; index += 1) {
        const option = locator.nth(index);
        const visible = await option.isVisible({ timeout: 250 }).catch(() => false);
        const enabled = await option.isEnabled({ timeout: 250 }).catch(() => false);
        const text = normalizeText(await option.innerText().catch(() => ''));

        if (!visible || !enabled || !exactTextPattern.test(text)) {
          continue;
        }

        await option.click({ timeout: 5_000 });
        return {
          clicked: true,
          selector,
          text,
          url: typeof context.url === 'function' ? context.url() : page.url(),
        };
      }
    }
  }

  return {
    clicked: false,
    selector: '',
    text: '',
    url: page.url(),
  };
}

async function selectServerIfNeeded(page, serverLabel) {
  let onStep = () => {};
  if (typeof serverLabel === 'object' && serverLabel !== null) {
    onStep = serverLabel.onStep || (() => {});
    serverLabel = serverLabel.serverLabel || '';
  }

  if (!serverLabel) {
    return { changed: false, reason: 'server_not_configured' };
  }

  onStep(`Selecting server: ${serverLabel}`);
  const trigger = await clickFirstVisible(page, [
    'button:has-text("Select server")',
    'button:has-text("Server")',
    'div:has-text("Select server")',
    'div:has-text("Server")',
    'text=/select server/i',
  ]);

  if (!trigger.clicked) {
    onStep('Server trigger not found');
    return { changed: false, reason: 'server_trigger_not_found' };
  }

  onStep(`Server trigger clicked via ${trigger.selector}`);
  await page.waitForTimeout(800);

  const option = await clickServerOption(page, serverLabel);

  if (!option.clicked) {
    onStep(`Server option not found: ${serverLabel}`);
    return { changed: false, reason: 'server_option_not_found' };
  }

  onStep(`Server option clicked: ${serverLabel} via ${option.selector}`);
  const serverApplied = await waitForServerApplied(page, serverLabel, 5_000, onStep);
  return {
    changed: serverApplied,
    reason: serverApplied ? 'server_applied' : 'server_not_applied',
    trigger,
    option,
  };
}

async function waitForServerApplied(page, serverLabel, timeoutMs = 5_000, onStep = () => {}) {
  const deadline = Date.now() + timeoutMs;
  const escapedLabel = serverLabel.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  let lastHeartbeatAt = 0;

  while (Date.now() < deadline) {
    const bodyText = normalizeText(await page.locator('body').innerText().catch(() => ''));
    const labelPresent = new RegExp(escapedLabel, 'iu').test(bodyText);
    const selectServerStillPresent = /select server/iu.test(bodyText);

    if (Date.now() - lastHeartbeatAt >= 1_500) {
      onStep(`Waiting for server apply: labelPresent=${labelPresent} selectServerStillPresent=${selectServerStillPresent}`);
      lastHeartbeatAt = Date.now();
    }

    if (labelPresent && !selectServerStillPresent) {
      onStep(`Server applied: ${serverLabel}`);
      return true;
    }

    await page.waitForTimeout(250);
  }

  onStep(`Server was not applied: ${serverLabel}`);
  return false;
}

async function collectResultText(page) {
  const contexts = [page, ...page.frames()];
  const selectors = [
    '[role="dialog"]',
    '[class*="dialog"]',
    '[class*="modal"]',
    '[class*="toast"]',
    '[class*="message"]',
    '[class*="error"]',
    '[class*="success"]',
    '.swal2-popup',
  ];

  for (const context of contexts) {
    for (const selector of selectors) {
      const locator = context.locator(selector).first();
      const count = await locator.count().catch(() => 0);
      const visible = await locator.isVisible().catch(() => false);

      if (count > 0 && visible) {
        const text = normalizeText(await locator.innerText().catch(() => ''));
        if (text) {
          return {
            source: selector,
            url: typeof context.url === 'function' ? context.url() : page.url(),
            text,
          };
        }
      }
    }
  }

  const fallbackText = normalizeText(await page.locator('body').innerText().catch(() => ''));
  return {
    source: 'body',
    url: page.url(),
    text: fallbackText.slice(0, 600),
  };
}

function classifyRedeemResult(text) {
  const normalized = normalizeText(text).toLowerCase();

  if (!normalized) {
    return 'unknown';
  }

  if (/already redeemed|already used|already activated|already claimed/iu.test(normalized)) {
    return 'already_redeemed';
  }

  if (/already in use/iu.test(normalized)) {
    return 'already_redeemed';
  }

  if (/select server/iu.test(normalized)) {
    return 'server_required';
  }

  if (/select character|select role|select uid|select nickname/iu.test(normalized)) {
    return 'character_required';
  }

  if (/expired/iu.test(normalized)) {
    return 'expired';
  }

  if (/invalid|does not exist|redemption code error|cannot be redeemed/iu.test(normalized)) {
    return 'invalid';
  }

  if (/success|redeemed|claimed|sent to your in-game mail|mailbox/iu.test(normalized)) {
    return 'success';
  }

  if (/log in|sign in|login/iu.test(normalized)) {
    return 'not_authenticated';
  }

  return 'unknown';
}

export async function probeRedeemCode({
  accountId,
  game: gameKey,
  code,
  server = '',
  onStep = () => {},
}) {
  if (!accountId || !gameKey || !code) {
    throw new Error('accountId, game, and code are required.');
  }

  const game = getRedeemGame(gameKey);
  if (game.key === 'genshin') {
    const directResult = await redeemGenshinCodeDirect({
      accountId,
      code,
      server,
      onStep,
    });

    return {
      accountId,
      game: 'genshin',
      code,
      loginVisible: directResult.loginVisible,
      selectedServer: directResult.selectedServer,
      serverSelection: directResult.serverSelection,
      codeFieldSelector: 'direct_http',
      codeFieldUrl: directResult.submitUrl,
      submit: {
        clicked: directResult.classification !== 'not_authenticated' && directResult.classification !== 'character_required',
        selector: 'direct_http',
        url: directResult.submitUrl,
      },
      classification: directResult.classification,
      result: directResult.result,
      observedResponses: directResult.observedResponses,
    };
  }

  if (game.key === 'hsr') {
    const directResult = await redeemHSRCodeDirect({
      accountId,
      code,
      server,
      onStep,
    });

    return {
      accountId,
      game: 'hsr',
      code,
      loginVisible: directResult.loginVisible,
      selectedServer: directResult.selectedServer,
      serverSelection: directResult.serverSelection,
      codeFieldSelector: 'direct_http',
      codeFieldUrl: directResult.submitUrl,
      submit: {
        clicked: directResult.classification !== 'not_authenticated' && directResult.classification !== 'character_required',
        selector: 'direct_http',
        url: directResult.submitUrl,
      },
      classification: directResult.classification,
      result: directResult.result,
      observedResponses: directResult.observedResponses,
    };
  }

  if (game.key === 'zzz') {
    const directResult = await redeemZZZCodeDirect({
      accountId,
      code,
      server,
      onStep,
    });

    return {
      accountId,
      game: 'zzz',
      code,
      loginVisible: directResult.loginVisible,
      selectedServer: directResult.selectedServer,
      serverSelection: directResult.serverSelection,
      codeFieldSelector: 'direct_http',
      codeFieldUrl: directResult.submitUrl,
      submit: {
        clicked: directResult.classification !== 'not_authenticated' && directResult.classification !== 'character_required',
        selector: 'direct_http',
        url: directResult.submitUrl,
      },
      classification: directResult.classification,
      result: directResult.result,
      observedResponses: directResult.observedResponses,
    };
  }

  onStep(`Loading stored session for ${accountId}`);
  const account = await loadRedeemerAccount(accountId);
  if (!account?.storageState) {
    throw new Error(`Stored session for account "${accountId}" was not found.`);
  }

  const { chromium } = await loadPlaywright();
  onStep(`Launching Playwright for ${game.label}`);
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext({ storageState: account.storageState });
    const page = await context.newPage();
    const observedResponses = [];

    page.on('response', async (response) => {
      const url = response.url();
      if (!/redeem|gift|redemption|cdkey|code/iu.test(url)) {
        return;
      }

      let body = '';
      try {
        const contentType = response.headers()['content-type'] || '';
        if (/json|text|javascript/iu.test(contentType)) {
          body = normalizeText(await response.text());
        }
      } catch {
        body = '';
      }

      observedResponses.push({
        url,
        status: response.status(),
        body: body.slice(0, 600),
      });
    });

    onStep(`Opening redeem page: ${game.redeemUrl}`);
    await page.goto(game.redeemUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(2_000);

    const loginVisible = await page.getByText(/log in|sign in/iu).first().isVisible().catch(() => false);
    const selectedServer = server || account.server || '';
    onStep(`Redeem page loaded. Login visible=${loginVisible}; configured server=${selectedServer || 'not set'}`);

    const serverSelection = await selectServerIfNeeded(page, {
      serverLabel: selectedServer,
      onStep,
    });
    onStep(`Server selection result: ${serverSelection.changed ? 'applied' : serverSelection.reason}`);
    if (selectedServer && !serverSelection.changed) {
      return {
        accountId,
        game: game.key,
        code,
        loginVisible,
        selectedServer,
        serverSelection,
        codeFieldSelector: '',
        codeFieldUrl: page.url(),
        submit: {
          clicked: false,
          selector: '',
          url: page.url(),
        },
        classification: 'server_required',
        result: {
          source: 'server',
          url: page.url(),
          text: 'Select server',
        },
        observedResponses: observedResponses.slice(-8),
      };
    }

    onStep('Searching redeem code input');
    const codeField = await findFirstVisible(page, [
      'input[name*="code" i]:not([disabled]):not([readonly])',
      'input[id*="code" i]:not([disabled]):not([readonly])',
      'input[placeholder*="code" i]:not([disabled]):not([readonly])',
      'input[placeholder*="rede" i]:not([disabled]):not([readonly])',
      'input[type="text"]:not([disabled]):not([readonly])',
    ]);

    if (!codeField) {
      throw new Error('Redeem code input was not found.');
    }

    await codeField.locator.fill(code, { timeout: 5_000 });
    onStep(`Code field filled via ${codeField.selector}`);

    onStep('Searching redeem submit button');
    const submit = await clickFirstVisible(page, [
      'button:has-text("Redeem")',
      'button:has-text("Claim")',
      'button:has-text("Exchange")',
      'button:has-text("Confirm")',
      'button[type="submit"]',
      'text=/^redeem$/i',
      'text=/^claim$/i',
      'text=/^exchange$/i',
    ]);

    if (!submit.clicked) {
      throw new Error('Redeem submit button was not found.');
    }

    onStep(`Submit clicked via ${submit.selector || 'unknown'}`);
    await page.waitForTimeout(3_500);

    const result = await collectResultText(page);
    const classification = classifyRedeemResult(result.text);
    onStep(`Probe result classification: ${classification}`);

    return {
      accountId,
      game: game.key,
      code,
      loginVisible,
      selectedServer,
      serverSelection,
      codeFieldSelector: codeField.selector,
      codeFieldUrl: typeof codeField.context.url === 'function' ? codeField.context.url() : page.url(),
      submit,
      classification,
      result,
      observedResponses: observedResponses.slice(-8),
    };
  } finally {
    onStep('Closing Playwright browser');
    await browser.close();
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.accountId || !args.game || !args.code) {
    throw new Error('Usage: npm run redeem:probe -- --account <id> --game <genshin|hsr|zzz> --code <PROMOCODE>');
  }

  const probe = await probeRedeemCode(args);
  console.log(`Probe target: ${getRedeemGame(args.game).label}`);
  console.log(`Login visible on page: ${probe.loginVisible}`);
  console.log(`Configured server: ${probe.selectedServer || '(none)'}`);
  console.log(`Server resolution: ${probe.serverSelection.changed ? `resolved ${probe.selectedServer}` : probe.serverSelection.reason}`);
  console.log(`Code field filled via ${probe.codeFieldSelector} @ ${probe.codeFieldUrl}`);
  console.log(`Submit clicked: ${probe.submit.clicked} via ${probe.submit.selector || 'none'} @ ${probe.submit.url || 'unknown'}`);
  console.log('');
  console.log(`Result classification: ${probe.classification}`);
  console.log(`Result source: ${probe.result.source} @ ${probe.result.url}`);
  console.log(`Result text: ${probe.result.text || '(empty)'}`);

  if (probe.observedResponses.length > 0) {
    console.log('');
    console.log('Observed redeem-related responses:');
    for (const response of probe.observedResponses) {
      console.log(`- [${response.status}] ${response.url}`);
      if (response.body) {
        console.log(`  ${response.body}`);
      }
    }
  }
}

const entryScriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectExecution = entryScriptPath
  && pathToFileURL(entryScriptPath).href === import.meta.url;

if (isDirectExecution) {
  main().catch((error) => {
    console.error(`Redeem probe failed: ${error.message}`);
    process.exitCode = 1;
  });
}
