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
import { listSubscribers } from './subscribers.js';
import { sendCodesToSubscribers, sendComponentMessage } from './codePosting.js';
import { buildGameJobs, getAllGameDefinitions, getGameByAlias } from './gameCatalog.js';
import { probeRedeemCode } from './redeemer-probe.js';
import { previewRecentRedditPost } from './redditParser.js';
import {
  buildRedeemConnectUrl,
  createRedeemConnectRequest,
} from './redeemer/connectFlow.js';
import { listRedeemerAccounts } from './redeemer/accountStore.js';
import { getRedeemGame, getRedeemServer } from './redeemer/constants.js';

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
