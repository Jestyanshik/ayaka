import * as CONSTS from './consts.js';
import { EmbedFromCodes } from './embedcreater.js';
import { botConfig } from './config.js';
import {
  GetCurrentActiveCodesGI,
  GetCurrentActiveCodesHSR,
  GetCurrentActiveCodesZZZ,
  GetPendingCodeInfosGI,
  GetPendingCodeInfosHSR,
  GetPendingCodeInfosZZZ,
  MarkCodesSentGI,
  MarkCodesSentHSR,
  MarkCodesSentZZZ,
  ensureDatabaseReady,
} from './database.js';
import { listSubscriberRows, listSubscribers } from './subscribers.js';
import { sendCodesToSubscribers, sendComponentMessage } from './codePosting.js';
import { sendDirectMessage, sendErrorReport } from './discordClient.js';
import { buildGameJobs, getAllGameDefinitions, getGameByAlias } from './gameCatalog.js';
import { probeRedeemCode } from './redeemer-probe.js';
import { previewRecentRedditPost } from './redditParser.js';
import {
  buildRedeemConnectUrl,
  createRedeemConnectRequest,
} from './redeemer/connectFlow.js';
import {
  listRedeemerAccounts,
  loadRedeemerAccount,
  markRedeemerAccountLastSessionCheck,
  updateRedeemerAccountStatus,
} from './redeemer/accountStore.js';
import { markRedeemerAccountIssue } from './redeemer/accountStatus.js';
import { getRedeemGame, getRedeemServer } from './redeemer/constants.js';
import { redeemCodeDirectByGame } from './redeemer/directRedeem.js';

const SESSION_CHECK_CONCURRENCY = 1;
const SESSION_CHECK_DELAY_MS = 1_500;
let runningSessionCheckPromise = null;

function formatStatusLine(label, count) {
  return `${label}: ${count}`;
}

function chunkArray(items, chunkSize) {
  const chunks = [];

  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }

  return chunks;
}

async function sendAdminResponse(message, content) {
  try {
    await message.reply(content);
    return;
  } catch (error) {
    if (message.channel?.isTextBased?.()) {
      await message.channel.send(content);
      return;
    }

    throw error;
  }
}

async function handleSummonCommand(message, args, client) {
  const channelId = args[1];
  const gameArg = (args[2] || 'genshin').toLowerCase();
  const countArg = Number.parseInt(args[3] || '1', 10);

  if (!channelId) {
    await sendAdminResponse(message, 'Usage: `!summon <channelId> [genshin|hsr|zzz] [count]`');
    return;
  }

  const game = getGameByAlias(gameArg);
  if (game === undefined) {
    await sendAdminResponse(message, 'Unknown game. Use `genshin`, `hsr`, or `zzz`.');
    return;
  }

  if (Number.isNaN(countArg) || countArg < 1 || countArg > 5) {
    await sendAdminResponse(message, 'Count must be a number from 1 to 5.');
    return;
  }

  const targetChannel = await client.channels.fetch(channelId).catch(() => null);
  if (!targetChannel?.isTextBased()) {
    await sendAdminResponse(message, 'Channel not found or not text-based.');
    return;
  }

  const base = getAllGameDefinitions().find((definition) => definition.game === game)?.placeholder;
  const previewSuffix = 'Preview Bundle includes bonus currency, upgrade materials, enhancement items, character resources, and a few extra limited-time rewards for layout testing';
  const placeholders = Array.from({ length: countArg }, (_, index) => {
    return new CONSTS.PromoCodeInfo(
      `${base.Code}${index + 1}`,
      `${base.Description}, ${previewSuffix}${countArg > 1 ? `, Preview Bundle ${index + 1}` : ''}`,
    );
  });

  const messageData = await EmbedFromCodes(placeholders, game, 'default');
  await sendComponentMessage(targetChannel, messageData);
  await sendAdminResponse(message, `Preview card sent to <#${channelId}> with ${countArg} placeholder code(s).`);
}

async function handlePostPendingCommand(message, gameArg, processGameCodes) {
  const gameJobs = buildGameJobs();
  const selectedJobs = gameArg === 'all'
    ? gameJobs
    : gameJobs.filter((job) => job.label === gameArg);

  if (selectedJobs.length === 0) {
    await sendAdminResponse(message, 'Usage: `!postpending [all|genshin|hsr|zzz]`');
    return;
  }

  for (const job of selectedJobs) {
    await processGameCodes(job);
  }

  await sendAdminResponse(message, `Pending Google Sheets codes posted for: ${selectedJobs.map((job) => job.label).join(', ')}.`);
}

async function handleStatusCommand(message, logToFile) {
  try {
    const [giPending, hsrPending, zzzPending, subscribers] = await Promise.all([
      GetPendingCodeInfosGI(),
      GetPendingCodeInfosHSR(),
      GetPendingCodeInfosZZZ(),
      listSubscribers(),
    ]);

    const lines = [
      '**Ayaka Status**',
      formatStatusLine('Genshin pending', giPending.length),
      formatStatusLine('HSR pending', hsrPending.length),
      formatStatusLine('ZZZ pending', zzzPending.length),
      formatStatusLine('Subscribers', subscribers.length),
    ];

    await sendAdminResponse(message, lines.join('\n'));
  } catch (error) {
    logToFile(`Status command failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, `Status check failed: ${error.message}`);
  }
}

async function handleSubscribersCommand(message, logToFile) {
  try {
    const subscribers = await listSubscribers();
    const preview = subscribers.slice(0, 20);
    const lines = [
      `Subscribers total: ${subscribers.length}`,
      preview.length > 0 ? preview.map((userId) => `- ${userId}`).join('\n') : 'No subscribers found.',
    ];

    if (subscribers.length > preview.length) {
      lines.push(`...and ${subscribers.length - preview.length} more`);
    }

    await sendAdminResponse(message, lines.join('\n'));
  } catch (error) {
    logToFile(`Subscribers command failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, `Subscribers check failed: ${error.message}`);
  }
}

async function handleSheetsCheckCommand(message, logToFile) {
  try {
    await ensureDatabaseReady();
    await sendAdminResponse(message, 'Google Sheets connection is healthy.');
  } catch (error) {
    logToFile(`Sheets health check failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, `Google Sheets check failed: ${error.message}`);
  }
}

async function sendChunkedAdminResponse(message, lines, {
  maxLength = 1800,
  fallbackFileName = 'session-check-report.txt',
} = {}) {
  const content = Array.isArray(lines) ? lines.join('\n') : String(lines || '');
  if (content.length <= maxLength) {
    await sendAdminResponse(message, content);
    return;
  }

  if (content.length <= 12_000) {
    const chunks = [];
    let currentChunk = '';
    for (const line of content.split('\n')) {
      const nextChunk = currentChunk ? `${currentChunk}\n${line}` : line;
      if (nextChunk.length > maxLength) {
        if (currentChunk) {
          chunks.push(currentChunk);
        }
        currentChunk = line;
      } else {
        currentChunk = nextChunk;
      }
    }

    if (currentChunk) {
      chunks.push(currentChunk);
    }

    for (const chunk of chunks) {
      await sendAdminResponse(message, chunk);
    }
    return;
  }

  await message.channel.send({
    content: 'Session check finished. Full report attached.',
    files: [{
      attachment: Buffer.from(content, 'utf8'),
      name: fallbackFileName,
    }],
  });
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, async () => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;

      if (currentIndex >= items.length) {
        return;
      }

      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  });

  await Promise.all(runners);
  return results;
}

function normalizeSessionCheckStage(stage) {
  const normalized = String(stage || '').trim();
  if (!normalized) {
    return 'directRedeem';
  }

  if (normalized === 'role_lookup') {
    return 'roleLookup';
  }

  if (normalized === 'redeem') {
    return 'directRedeem';
  }

  return normalized;
}

function parseIsoTimeMs(value) {
  const parsed = Date.parse(String(value || '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickLatestCodeRow(rows) {
  return [...rows]
    .filter((row) => row?.code)
    .sort((left, right) => {
      const leftTime = Math.max(
        parseIsoTimeMs(left.checkedAt),
        parseIsoTimeMs(left.sentAt),
        parseIsoTimeMs(left.addedAt),
      );
      const rightTime = Math.max(
        parseIsoTimeMs(right.checkedAt),
        parseIsoTimeMs(right.sentAt),
        parseIsoTimeMs(right.addedAt),
      );
      return rightTime - leftTime;
    })[0] || null;
}

async function selectSessionCheckCode(gameKey, logToFile) {
  const fetchers = {
    genshin: {
      pending: GetPendingCodeInfosGI,
      active: GetCurrentActiveCodesGI,
    },
    hsr: {
      pending: GetPendingCodeInfosHSR,
      active: GetCurrentActiveCodesHSR,
    },
    zzz: {
      pending: GetPendingCodeInfosZZZ,
      active: GetCurrentActiveCodesZZZ,
    },
  };
  const config = fetchers[gameKey];
  if (!config) {
    return null;
  }

  const [pendingRows, activeRows] = await Promise.all([
    config.pending().catch(() => []),
    config.active().catch(() => []),
  ]);
  const candidateMap = new Map();

  for (const row of [...pendingRows, ...activeRows]) {
    if (row?.code) {
      candidateMap.set(row.code, row);
    }
  }

  const selected = pickLatestCodeRow([...candidateMap.values()]);
  if (selected?.code) {
    logToFile(`Session check code selected for ${gameKey}: code=${selected.code} source=${selected.source || 'unknown'} addedAt=${selected.addedAt || ''}`);
  } else {
    logToFile(`Session check code was not found for ${gameKey}.`, 'ERROR');
  }

  return selected;
}

function summarizeSessionRedeemOutcome({ account, gameKey, code, redeemResult, error = null }) {
  const accountLabel = account.label || account.id;

  if (error) {
    const message = String(error.message || error || '').trim();
    const lowered = message.toLowerCase();
    const category = /timed out|timeout|network|fetch failed|econn|enotfound|eai_again/iu.test(lowered)
      ? 'api_error'
      : 'unknown_error';
    return {
      accountId: account.id,
      accountLabel,
      gameKey,
      code,
      category,
      status: category,
      details: `game=${gameKey} stage=directRedeem error=${message || 'unknown error'}`,
      reportLine: `- ${accountLabel} / ${gameKey} / ${category} / retcode=n/a / ${message || 'unknown error'}`,
      reconnectRequired: false,
      retcode: null,
      message,
      stage: 'directRedeem',
    };
  }

  const text = String(redeemResult?.result?.text || '').trim();
  const retcode = redeemResult?.retcode ?? null;
  const classification = String(redeemResult?.classification || '').trim().toLowerCase();
  const stage = normalizeSessionCheckStage(redeemResult?.failureStage || 'directRedeem');

  if (classification === 'not_authenticated' || retcode === -100) {
    return {
      accountId: account.id,
      accountLabel,
      gameKey,
      code,
      category: 'reconnect_required',
      status: 'reconnect_required',
      details: `game=${gameKey} stage=${stage} retcode=${retcode ?? 'n/a'} error=${text || 'reconnect required'}`,
      reportLine: `- ${accountLabel} / ${gameKey} / reconnect_required / retcode=${retcode ?? 'n/a'} / ${text || 'reconnect required'}`,
      reconnectRequired: true,
      retcode,
      message: text,
      stage,
    };
  }

  if (classification === 'character_required') {
    return {
      accountId: account.id,
      accountLabel,
      gameKey,
      code,
      category: 'no_role',
      status: 'no_role',
      details: `game=${gameKey} stage=roleLookup retcode=${retcode ?? 'n/a'} error=${text || 'no matching role found'}`,
      reportLine: `- ${accountLabel} / ${gameKey} / no_role / retcode=${retcode ?? 'n/a'} / ${text || 'no matching role found'}`,
      reconnectRequired: false,
      retcode,
      message: text,
      stage: 'roleLookup',
    };
  }

  if (classification === 'success' || classification === 'already_redeemed') {
    return {
      accountId: account.id,
      accountLabel,
      gameKey,
      code,
      category: 'working',
      status: 'working',
      details: `game=${gameKey} stage=directRedeem retcode=${retcode ?? 0} error=${text || classification}`,
      reportLine: `- ${accountLabel} / ${gameKey} / working / retcode=${retcode ?? 0} / ${text || classification}`,
      reconnectRequired: false,
      retcode,
      message: text,
      stage: 'directRedeem',
    };
  }

  if (['invalid', 'expired', 'max_usage_reached', 'unusable', 'cooldown'].includes(classification)) {
    return {
      accountId: account.id,
      accountLabel,
      gameKey,
      code,
      category: 'code_invalid_or_expired',
      status: 'code_invalid_or_expired',
      details: `game=${gameKey} stage=directRedeem retcode=${retcode ?? 'n/a'} error=${text || classification}`,
      reportLine: `- ${accountLabel} / ${gameKey} / code_invalid_or_expired / retcode=${retcode ?? 'n/a'} / ${text || classification}`,
      reconnectRequired: false,
      retcode,
      message: text,
      stage: 'directRedeem',
    };
  }

  return {
    accountId: account.id,
    accountLabel,
    gameKey,
    code,
    category: 'unknown_error',
    status: 'unknown_error',
    details: `game=${gameKey} stage=${stage} retcode=${retcode ?? 'n/a'} error=${text || 'unknown error'}`,
    reportLine: `- ${accountLabel} / ${gameKey} / unknown_error / retcode=${retcode ?? 'n/a'} / ${text || 'unknown error'}`,
    reconnectRequired: false,
    retcode,
    message: text,
    stage,
  };
}

function pickAccountLevelStatus(results) {
  const orderedCategories = [
    'reconnect_required',
    'api_error',
    'unknown_error',
    'no_role',
    'code_invalid_or_expired',
    'working',
  ];

  for (const category of orderedCategories) {
    const match = results.find((entry) => entry.category === category);
    if (match) {
      return match;
    }
  }

  return {
    category: 'unknown_error',
    status: 'unknown_error',
    details: 'no session checks were executed',
  };
}

async function persistAccountSessionCheckResult(account, accountResults, logToFile) {
  const checkedAt = new Date().toISOString();
  const overall = pickAccountLevelStatus(accountResults);
  await markRedeemerAccountLastSessionCheck(account.id, checkedAt);

  if (overall.category === 'working') {
    await updateRedeemerAccountStatus(account.id, {
      status: 'working',
      details: overall.details,
    });
    return;
  }

  const reconnectMatch = accountResults.find((entry) => entry.reconnectRequired);
  if (reconnectMatch) {
    await markRedeemerAccountIssue({
      account,
      gameKey: reconnectMatch.gameKey,
      kind: 'not_authenticated',
      stage: reconnectMatch.stage || 'verifyCookieToken',
      retcode: reconnectMatch.retcode ?? -100,
      message: reconnectMatch.message || 'reconnect required',
      notifyOwner: false,
      notifyAdmin: false,
      logToFile,
    });
    await updateRedeemerAccountStatus(account.id, {
      status: 'reconnect_required',
      details: reconnectMatch.details,
    });
    return;
  }

  const statusPayload = {
    status: overall.status || 'unknown_error',
    details: overall.details || 'session check failed',
  };

  await updateRedeemerAccountStatus(account.id, statusPayload);
}

async function checkSingleAccountSessions(account, codeByGame, logToFile) {
  const hydratedAccount = await loadRedeemerAccount(account.id);
  const accountForChecks = hydratedAccount || account;
  const games = Array.isArray(account.games) ? account.games : [];
  const results = [];

  for (const gameKey of games) {
    logToFile(`Session check started: account=${account.id} game=${gameKey}`);
    const selectedCode = codeByGame.get(gameKey) || null;

    if (!accountForChecks?.storageState) {
      const result = {
        accountId: account.id,
        accountLabel: account.label || account.id,
        gameKey,
        category: 'reconnect_required',
        status: 'reconnect_required',
        details: `game=${gameKey} stage=cookies error=stored session is missing`,
        reportLine: `- ${account.label || account.id} / ${gameKey} - stored session is missing`,
        reconnectRequired: true,
        retcode: -100,
        message: 'Stored session is missing.',
        stage: 'cookies',
      };
      results.push(result);
      await delay(SESSION_CHECK_DELAY_MS);
      continue;
    }

    if (!selectedCode?.code) {
      results.push({
        accountId: account.id,
        accountLabel: account.label || account.id,
        gameKey,
        code: '',
        category: 'unknown_error',
        status: 'unknown_error',
        details: `game=${gameKey} stage=codeLookup error=no active code available`,
        reportLine: `- ${account.label || account.id} / ${gameKey} / unknown_error / retcode=n/a / no active code available`,
        reconnectRequired: false,
        retcode: null,
        message: 'No active code available for session check.',
        stage: 'codeLookup',
      });
      await delay(SESSION_CHECK_DELAY_MS);
      continue;
    }

    try {
      const redeemResult = await redeemCodeDirectByGame({
        accountId: account.id,
        gameKey,
        code: selectedCode.code,
        server: account.server || '',
        onStep: (stepMessage) => {
          logToFile(`Session check step: account=${account.id} game=${gameKey} | ${stepMessage}`);
        },
      });
      results.push(summarizeSessionRedeemOutcome({
        account: accountForChecks,
        gameKey,
        code: selectedCode.code,
        redeemResult,
      }));
    } catch (error) {
      results.push(summarizeSessionRedeemOutcome({
        account: accountForChecks,
        gameKey,
        code: selectedCode.code,
        error,
      }));
    }

    await delay(SESSION_CHECK_DELAY_MS);
  }

  await persistAccountSessionCheckResult(accountForChecks, results, logToFile);
  return results;
}

function buildSessionCheckReport(allResults, totalAccounts) {
  const byCategory = {
    working: [],
    reconnect_required: [],
    no_role: [],
    code_invalid_or_expired: [],
    api_error: [],
    unknown_error: [],
  };

  for (const result of allResults) {
    if (byCategory[result.category]) {
      byCategory[result.category].push(result.reportLine);
    }
  }

  const lines = [
    'Cookie/session check finished.',
    '',
    `Total accounts: ${totalAccounts}`,
    `Checked game sessions: ${allResults.length}`,
    '',
    'OK:',
    ...(byCategory.working.length > 0 ? byCategory.working : ['- none']),
    '',
    'Reconnect required:',
    ...(byCategory.reconnect_required.length > 0 ? byCategory.reconnect_required : ['- none']),
    '',
    'Code invalid or expired:',
    ...(byCategory.code_invalid_or_expired.length > 0 ? byCategory.code_invalid_or_expired : ['- none']),
    '',
    'No role:',
    ...(byCategory.no_role.length > 0 ? byCategory.no_role : ['- none']),
    '',
    'Errors:',
    ...(
      [...byCategory.api_error, ...byCategory.unknown_error].length > 0
        ? [...byCategory.api_error, ...byCategory.unknown_error]
        : ['- none']
    ),
  ];

  return lines;
}

function buildSessionErrorOwnerDm(games) {
  const lines = [
    'Привет! Ayaka не смогла активировать промокоды на твоём HoYoverse-аккаунте.',
    '',
    'Похоже, сохранённая сессия входа устарела, поэтому авто-активация промокодов больше не работает.',
    '',
    'Затронутые игры:',
    ...games.map((gameLabel) => `• ${gameLabel} — нужно переподключить`),
    '',
    'Что сделать:',
    '1. Открой Discord-сервер с Ayaka.',
    '2. Выполни команду /redeem-connect.',
    '3. Войди в HoYoverse заново.',
    '4. После переподключения авто-активация снова заработает.',
    '',
    'Это не бан и не ошибка аккаунта. Просто истекла сохранённая сессия входа.',
    '',
    'Если не хочешь получать такие уведомления, отключи их через /subscribe → Session error DM.',
  ];
  return lines.join('\n');
}

async function sendSessionCheckOwnerNotifications(accountsToCheck, allResults, subscriberRows, logToFile) {
  const accountMap = new Map(accountsToCheck.map((account) => [account.id, account]));
  const subscriberMap = new Map(subscriberRows.map((row) => [String(row.userId || '').trim(), row]));
  const gamesByOwner = new Map();

  for (const result of allResults) {
    if (!result.reconnectRequired) {
      continue;
    }

    const account = accountMap.get(result.accountId);
    const ownerUserId = String(account?.ownerUserId || '').trim();
    if (!ownerUserId) {
      continue;
    }

    const subscriberRow = subscriberMap.get(ownerUserId);
    if (subscriberRow?.sessionErrorDm === false) {
      continue;
    }

    const gameLabel = getRedeemGame(result.gameKey).label;
    if (!gamesByOwner.has(ownerUserId)) {
      gamesByOwner.set(ownerUserId, new Set());
    }
    gamesByOwner.get(ownerUserId).add(gameLabel);
  }

  for (const [ownerUserId, games] of gamesByOwner.entries()) {
    const content = buildSessionErrorOwnerDm([...games]);
    try {
      await sendDirectMessage(ownerUserId, content);
    } catch (error) {
      logToFile(`Failed to DM session error owner ${ownerUserId}: ${error.message}`, 'ERROR');
      await sendErrorReport(
        `Failed to DM session error owner ${ownerUserId}: ${error.message}`,
        { title: 'Session check DM failure', fileName: 'session-check-dm-failure.txt' },
      ).catch(() => {});
    }
  }
}

async function executeRedeemerSessionCheck({
  requester = 'system',
  logToFile,
  onStarted = null,
  onFinished = null,
} = {}) {
  logToFile(`Session check requested by ${requester}.`);
  const subscriberRows = await listSubscriberRows().catch(() => []);
  if (typeof onStarted === 'function') {
    await onStarted();
  }

  const accounts = await listRedeemerAccounts();
  const accountsToCheck = accounts.filter((account) => (
    Array.isArray(account.games)
    && account.games.length > 0
  ));
  const uniqueGames = [...new Set(accountsToCheck.flatMap((account) => account.games || []))];
  const codeByGame = new Map();

  for (const gameKey of uniqueGames) {
    codeByGame.set(gameKey, await selectSessionCheckCode(gameKey, logToFile));
  }

  logToFile(`Session check started: accounts=${accountsToCheck.length} concurrency=${SESSION_CHECK_CONCURRENCY}.`);

  const nestedResults = await mapWithConcurrency(accountsToCheck, SESSION_CHECK_CONCURRENCY, async (account, index) => {
    logToFile(`Session check progress: ${index + 1}/${accountsToCheck.length} account=${account.id}`);
    try {
      return await checkSingleAccountSessions(account, codeByGame, logToFile);
    } catch (error) {
      logToFile(`Session check account failed: account=${account.id} error=${error.message}`, 'ERROR');
      const fallbackResult = summarizeSessionRedeemOutcome({
        account,
        gameKey: 'all',
        code: '',
        error,
      });
      await markRedeemerAccountLastSessionCheck(account.id, new Date().toISOString()).catch((statusError) => {
        logToFile(`Session check timestamp update failed: account=${account.id} error=${statusError.message}`, 'ERROR');
      });
      await updateRedeemerAccountStatus(account.id, {
        status: fallbackResult.status,
        details: fallbackResult.details,
      }).catch((statusError) => {
        logToFile(`Session check status update failed: account=${account.id} error=${statusError.message}`, 'ERROR');
      });
      return [fallbackResult];
    }
  });

  const allResults = nestedResults.flat();
  const reportLines = buildSessionCheckReport(allResults, accountsToCheck.length);
  await sendSessionCheckOwnerNotifications(accountsToCheck, allResults, subscriberRows, logToFile);
  logToFile(`Session check finished: accounts=${accountsToCheck.length} checkedPairs=${allResults.length}.`);
  logToFile(`Session check summary:\n${reportLines.join('\n')}`);
  await sendErrorReport(reportLines.join('\n'), {
    title: 'Cookie/session check finished',
    fileName: 'session-check-report.txt',
  });
  if (typeof onFinished === 'function') {
    await onFinished(reportLines);
  }
}

async function runRedeemerSessionCheck(message, logToFile) {
  const requester = `${message.author.tag} (${message.author.id})`;
  await executeRedeemerSessionCheck({
    requester,
    logToFile,
    onFinished: async () => {
      await sendAdminResponse(message, 'Session check finished. Full report was sent to the error report channel.');
    },
  });
}

export async function runScheduledRedeemerSessionCheck(logToFile) {
  await executeRedeemerSessionCheck({
    requester: 'scheduled 03:00 MSK session check',
    logToFile,
  });
}

async function handleSheetAccountsCommand(message, logToFile) {
  try {
    const accounts = await listRedeemerAccounts();
    const accountIds = accounts
      .map((account) => String(account.id || '').trim())
      .filter(Boolean);

    if (accountIds.length === 0) {
      await sendAdminResponse(message, 'Loaded redeemer accounts list is empty.');
      return;
    }

    const lines = [
      `loaded redeemer_accounts: ${accountIds.length} account(s)`,
      ...accountIds.map((accountId) => `- ${accountId}`),
    ];

    const chunks = [];
    let currentChunk = '';
    for (const line of lines) {
      const nextChunk = currentChunk ? `${currentChunk}\n${line}` : line;
      if (nextChunk.length > 1800) {
        chunks.push(currentChunk);
        currentChunk = line;
      } else {
        currentChunk = nextChunk;
      }
    }

    if (currentChunk) {
      chunks.push(currentChunk);
    }

    for (const chunk of chunks) {
      await sendAdminResponse(message, chunk);
    }
  } catch (error) {
    logToFile(`Sheet accounts command failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, `Sheet accounts check failed: ${error.message}`);
  }
}

function normalizeRevalidationTargets(rawArgs) {
  const allowedTargets = new Set(['genshin', 'hsr', 'zzz']);
  const providedArgs = rawArgs
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

  if (providedArgs.length === 0 || providedArgs.includes('all')) {
    return {
      ok: true,
      targets: ['genshin', 'hsr', 'zzz'],
    };
  }

  const uniqueTargets = [...new Set(providedArgs)];
  const invalidTargets = uniqueTargets.filter((value) => !allowedTargets.has(value));

  if (invalidTargets.length > 0) {
    return {
      ok: false,
      invalidTargets,
      targets: [],
    };
  }

  return {
    ok: true,
    targets: uniqueTargets,
  };
}

function getCurrentActiveCodesFn(gameArg) {
  switch (gameArg) {
    case 'genshin':
      return {
        label: 'genshin',
        game: CONSTS.Games.Genshin_Impact,
        getter: GetCurrentActiveCodesGI,
      };
    case 'hsr':
      return {
        label: 'hsr',
        game: CONSTS.Games.HSR,
        getter: GetCurrentActiveCodesHSR,
      };
    case 'zzz':
      return {
        label: 'zzz',
        game: CONSTS.Games.ZZZ,
        getter: GetCurrentActiveCodesZZZ,
      };
    default:
      return null;
  }
}

async function handleNotifyActiveCodesCommand(message, args, client, logToFile) {
  const normalized = normalizeRevalidationTargets(args.slice(1));
  if (!normalized.ok) {
    await sendAdminResponse(
      message,
      `Usage: \`!notifycodes [all|genshin|hsr|zzz]\`\nUnknown target(s): ${normalized.invalidTargets.join(', ')}`,
    );
    return;
  }

  await sendAdminResponse(
    message,
    `Starting manual DM notification for active codes: ${normalized.targets.join(', ')}...`,
  );

  let totalCodes = 0;
  let totalEligible = 0;
  let totalDelivered = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  let notificationsEnabled = true;

  for (const gameArg of normalized.targets) {
    const config = getCurrentActiveCodesFn(gameArg);
    if (!config) {
      continue;
    }

    const rows = await config.getter();
    if (rows.length === 0) {
      logToFile(`Manual active-code DM skipped for ${config.label}: no active codes.`);
      continue;
    }

    const promoCodes = rows.map((row) => new CONSTS.PromoCodeInfo(row.code, row.description || ''));
    const promoCodeChunks = chunkArray(promoCodes, botConfig.maxCodesPerMessage);
    let gameDelivered = 0;
    let gameFailed = 0;
    let gameSkipped = 0;
    let gameEligible = 0;

    for (const promoCodeChunk of promoCodeChunks) {
      const messageData = await EmbedFromCodes(promoCodeChunk, config.game);
      const deliverySummary = await sendCodesToSubscribers(client, messageData, {
        gameType: config.game,
        logToFile,
      });

      notificationsEnabled = notificationsEnabled && deliverySummary.notificationsEnabled !== false;
      gameEligible = Math.max(gameEligible, deliverySummary.eligible || 0);
      gameSkipped = Math.max(gameSkipped, deliverySummary.skipped || 0);
      gameDelivered += deliverySummary.delivered || 0;
      gameFailed += deliverySummary.failed || 0;
    }

    totalCodes += rows.length;
    totalEligible += gameEligible;
    totalDelivered += gameDelivered;
    totalFailed += gameFailed;
    totalSkipped += gameSkipped;
    logToFile(
      `Manual active-code DM sent for ${config.label}: ${rows.length} active code(s) in ${promoCodeChunks.length} chunk(s), delivered=${gameDelivered}, failed=${gameFailed}, skipped=${gameSkipped}.`,
    );
  }

  await sendAdminResponse(
    message,
    [
      `Manual DM notification finished for: ${normalized.targets.join(', ')}.`,
      `Active codes processed: ${totalCodes}.`,
      `Eligible subscribers: ${totalEligible}.`,
      `Delivered: ${totalDelivered}.`,
      `Failed: ${totalFailed}.`,
      `Skipped: ${totalSkipped}.`,
      notificationsEnabled
        ? null
        : 'Global DM notifications are disabled in config, so no personal messages were sent.',
    ].filter(Boolean).join('\n'),
  );
}

async function handleHelpCommand(message) {
  const lines = [
    '**Ayaka Admin Commands**',
    '`!help` - show this help message',
    '`!status` - show pending codes and subscribers',
    '`!subs` - show subscriber count and a short subscriber preview',
    '`!sheetscheck` - verify Google Sheets connectivity',
    '`!sheet` - show `Account ID` values from Google Sheet `redeemer_accounts`',
    '`!dailylogin` - manually run the daily HoYoLab auto check-in job',
    '`!revalidatecodes [all|genshin|hsr|zzz]` - manually run promo code revalidation',
    '`!notifycodes [all|genshin|hsr|zzz]` - send all active codes to subscribers via DM',
    '`!postpending [all|genshin|hsr|zzz]` - post pending codes from Google Sheets to Discord',
    '`!summon <channelId> [genshin|hsr|zzz] [count]` - send the main promo card preview',
    '`!redditpreview <genshin|hsr|zzz> [index]` - send one of the latest Reddit posts into the current channel',
    '`!redeemprobe <accountId> <game> <code> [server]` - run a temporary redeem status probe',
    '`!check-cookies` / `!check-sessions` - verify all stored HoYoverse sessions for all redeemer accounts',
    '`!add_valid_account <alias> <server> <games...>` - create a connect link for a validation account without linking it to your Discord user',
  ];

  await sendAdminResponse(message, lines.join('\n'));
}

async function handleAddValidationAccountCommand(message, args, logToFile) {
  const alias = String(args[1] || '').trim();
  const serverKey = String(args[2] || '').trim().toLowerCase();
  const requestedGames = args.slice(3)
    .map((value) => String(value || '').trim().toLowerCase())
    .filter(Boolean);

  if (!alias || !serverKey || requestedGames.length === 0) {
    await sendAdminResponse(message, 'Usage: `!add_valid_account <alias> <europe|america|asia|tw_hk_mo> <genshin|hsr|zzz> [more games...]`');
    return;
  }

  let server;
  try {
    server = getRedeemServer(serverKey);
  } catch {
    await sendAdminResponse(message, 'Unknown server. Use `europe`, `america`, `asia`, or `tw_hk_mo`.');
    return;
  }

  const uniqueGames = [...new Set(requestedGames)];
  let gameLabels;
  try {
    gameLabels = uniqueGames.map((gameKey) => getRedeemGame(gameKey).label);
  } catch {
    await sendAdminResponse(message, 'Unknown game list. Use one or more of: `genshin`, `hsr`, `zzz`.');
    return;
  }

  const request = await createRedeemConnectRequest({
    userId: '',
    userTag: '',
    accountAlias: alias,
    game: uniqueGames[0],
    games: uniqueGames,
    server: server.label,
    validationAccount: true,
  });

  const connectUrl = buildRedeemConnectUrl(request.token);

  logToFile(`Validation redeem account connect link created: alias=${alias} games=${uniqueGames.join(',')} server=${server.label}`);
  await sendAdminResponse(
    message,
    [
      `\u0421\u0441\u044b\u043b\u043a\u0430 \u0434\u043b\u044f \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f validation account (${server.label}):`,
      connectUrl,
      '',
      `Alias: ${alias}`,
      `\u0418\u0433\u0440\u044b: ${gameLabels.join(', ')}`,
      '',
      '\u041e\u0442\u043a\u0440\u043e\u0439 \u0441\u0441\u044b\u043b\u043a\u0443 \u0432 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0435 \u0438 \u0432\u043e\u0439\u0434\u0438 \u0432 HoYoLab \u0447\u0435\u0440\u0435\u0437 \u0443\u0434\u0430\u043b\u0451\u043d\u043d\u044b\u0439 \u0431\u0440\u0430\u0443\u0437\u0435\u0440.',
      '\u0421\u0441\u044b\u043b\u043a\u0430 \u043e\u0434\u043d\u043e\u0440\u0430\u0437\u043e\u0432\u0430\u044f \u0438 \u0434\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 15 \u043c\u0438\u043d\u0443\u0442.',
      '\u042d\u0442\u043e\u0442 \u0430\u043a\u043a\u0430\u0443\u043d\u0442 \u0431\u0443\u0434\u0435\u0442 \u0441\u043e\u0445\u0440\u0430\u043d\u0451\u043d \u043a\u0430\u043a validation account \u0438 \u043d\u0435 \u043f\u0440\u0438\u0432\u044f\u0436\u0435\u0442\u0441\u044f \u043a \u0432\u0430\u0448\u0435\u043c\u0443 Discord-\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u0435\u043b\u044e.',
    ].join('\n'),
  );
}

async function handleRedeemProbeCommand(message, args, logToFile) {
  const accountId = args[1];
  const game = (args[2] || '').toLowerCase();
  const code = args[3];
  const server = args[4] || '';

  if (!accountId || !game || !code) {
    await sendAdminResponse(message, 'Usage: `!redeemprobe <accountId> <genshin|hsr|zzz> <code> [server]`');
    return;
  }

  logToFile(`Redeem probe requested: account=${accountId} game=${game} code=${code}${server ? ` server=${server}` : ''}`);
  await sendAdminResponse(message, `Running redeem probe for \`${accountId}\` / \`${game}\` / \`${code}\`${server ? ` / server=${server}` : ''}...`);

  try {
    const result = await Promise.race([
      probeRedeemCode({
        accountId,
        game,
        code,
        server,
        onStep: (stepMessage) => {
          logToFile(`Redeem probe step: account=${accountId} game=${game} code=${code} | ${stepMessage}`);
        },
      }),
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error('Probe timed out after 90 seconds.'));
        }, 90_000);
      }),
    ]);

    const responseLines = [
      `Classification: \`${result.classification}\``,
      `Result: ${result.result.text || '(empty)'}`,
      `Server: ${result.selectedServer || 'not set'} (${result.serverSelection.changed ? 'selected' : result.serverSelection.reason})`,
      `Login visible: ${result.loginVisible}`,
    ];

    const firstNetwork = result.observedResponses.find((entry) => entry.body);
    if (firstNetwork) {
      responseLines.push(`Network: [${firstNetwork.status}] ${firstNetwork.url}`);
      responseLines.push(`Body: ${firstNetwork.body.slice(0, 250)}`);
    }

    logToFile(`Redeem probe completed: account=${accountId} game=${game} code=${code} classification=${result.classification}`);
    await sendAdminResponse(message, responseLines.join('\n').slice(0, 1900));
  } catch (error) {
    logToFile(`Redeem probe command failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, 'Redeem probe failed. Check bot logs for details.');
  }
}

async function handleRedditPreviewCommand(message, args, client, logToFile) {
  const gameArg = (args[1] || '').toLowerCase();
  const index = Number.parseInt(args[2] || '0', 10);

  if (!gameArg) {
    await sendAdminResponse(message, 'Usage: `!redditpreview <genshin|hsr|zzz> [index]`');
    return;
  }

  if (Number.isNaN(index) || index < 0 || index > 9) {
    await sendAdminResponse(message, 'Index must be a number from 0 to 9.');
    return;
  }

  try {
    await previewRecentRedditPost(client, gameArg, message.channelId, index);
  } catch (error) {
    logToFile(`Reddit preview command failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, `Reddit preview failed: ${error.message}`);
  }
}

async function handleRevalidateCodesCommand(message, args, runCodeRevalidation, logToFile) {
  const normalized = normalizeRevalidationTargets(args.slice(1));
  if (!normalized.ok) {
    await sendAdminResponse(
      message,
      `Usage: \`!revalidatecodes [all|genshin|hsr|zzz]\`\nUnknown target(s): ${normalized.invalidTargets.join(', ')}`,
    );
    return;
  }

  await sendAdminResponse(
    message,
    `Starting manual promo code revalidation for: ${normalized.targets.join(', ')}...`,
  );

  try {
    await runCodeRevalidation(normalized.targets);
    await sendAdminResponse(
      message,
      `Manual promo code revalidation finished for: ${normalized.targets.join(', ')}.`,
    );
  } catch (error) {
    logToFile(`Manual promo code revalidation failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, `Manual promo code revalidation failed: ${error.message}`);
  }
}

async function handleDailyLoginCommand(message, runDailyLogin, logToFile) {
  await sendAdminResponse(message, 'Starting manual daily auto check-in...');

  try {
    await runDailyLogin();
    await sendAdminResponse(message, 'Manual daily auto check-in finished.');
  } catch (error) {
    logToFile(`Manual daily auto check-in failed: ${error.message}`, 'ERROR');
    await sendAdminResponse(message, `Manual daily auto check-in failed: ${error.message}`);
  }
}

async function handleCheckSessionsCommand(message, logToFile) {
  if (runningSessionCheckPromise) {
    await sendAdminResponse(message, 'Session check is already running.');
    return;
  }

  await sendAdminResponse(message, 'Starting cookie/session check for all redeemer accounts...');
  runningSessionCheckPromise = runRedeemerSessionCheck(message, logToFile)
    .catch(async (error) => {
      logToFile(`Session check failed: ${error.message}`, 'ERROR');
      await sendAdminResponse(message, `Session check failed: ${error.message}`);
    })
    .finally(() => {
      runningSessionCheckPromise = null;
    });

  await runningSessionCheckPromise;
}

export async function handleAdminMessageCommand({
  message,
  client,
  processGameCodes,
  runDailyLogin,
  runCodeRevalidation,
  logToFile,
}) {
  const args = message.content.trim().split(/\s+/u);
  const command = args[0].toLowerCase();

  if (command === '!postpending') {
    await handlePostPendingCommand(message, (args[1] || 'all').toLowerCase(), processGameCodes);
    return true;
  }

  if (command === '!status') {
    await handleStatusCommand(message, logToFile);
    return true;
  }

  if (command === '!subs') {
    await handleSubscribersCommand(message, logToFile);
    return true;
  }

  if (command === '!sheetscheck') {
    await handleSheetsCheckCommand(message, logToFile);
    return true;
  }

  if (command === '!sheet') {
    await handleSheetAccountsCommand(message, logToFile);
    return true;
  }

  if (command === '!help') {
    await handleHelpCommand(message);
    return true;
  }

  if (command === '!summon') {
    await handleSummonCommand(message, args, client);
    return true;
  }

  if (command === '!redeemprobe') {
    await handleRedeemProbeCommand(message, args, logToFile);
    return true;
  }

  if (command === '!redditpreview') {
    await handleRedditPreviewCommand(message, args, client, logToFile);
    return true;
  }

  if (command === '!revalidatecodes') {
    await handleRevalidateCodesCommand(message, args, runCodeRevalidation, logToFile);
    return true;
  }

  if (command === '!dailylogin') {
    await handleDailyLoginCommand(message, runDailyLogin, logToFile);
    return true;
  }

  if (command === '!check-cookies' || command === '!check-sessions') {
    await handleCheckSessionsCommand(message, logToFile);
    return true;
  }

  if (command === '!add_valid_account') {
    await handleAddValidationAccountCommand(message, args, logToFile);
    return true;
  }

  if (command === '!notifyactivecodes' || command === '!notifycodes') {
    await handleNotifyActiveCodesCommand(message, args, client, logToFile);
    return true;
  }

  return false;
}
