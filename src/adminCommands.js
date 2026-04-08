import * as CONSTS from './consts.js';
import { EmbedFromCodes } from './embedcreater.js';
import {
  GetPendingCodeInfosGI,
  GetPendingCodeInfosHSR,
  GetPendingCodeInfosZZZ,
  MarkCodesSentGI,
  MarkCodesSentHSR,
  MarkCodesSentZZZ,
  ensureDatabaseReady,
} from './database.js';
import { listSubscribers } from './subscribers.js';
import { sendComponentMessage } from './codePosting.js';
import { buildGameJobs, getAllGameDefinitions, getGameByAlias } from './gameCatalog.js';

function formatStatusLine(label, count) {
  return `${label}: ${count}`;
}

async function handleSummonCommand(message, args, client) {
  const summonCommand = args[0].toLowerCase();
  const channelId = args[1];
  const gameArg = (args[2] || 'genshin').toLowerCase();
  const countArg = Number.parseInt(args[3] || '1', 10);

  if (!channelId) {
    await message.reply('Usage: `!summon <channelId> [genshin|hsr|zzz] [count]`');
    return;
  }

  const game = getGameByAlias(gameArg);
  if (game === undefined) {
    await message.reply('Unknown game. Use `genshin`, `hsr`, or `zzz`.');
    return;
  }

  if (Number.isNaN(countArg) || countArg < 1 || countArg > 5) {
    await message.reply('Count must be a number from 1 to 5.');
    return;
  }

  const targetChannel = await client.channels.fetch(channelId).catch(() => null);
  if (!targetChannel?.isTextBased()) {
    await message.reply('Channel not found or not text-based.');
    return;
  }

  const variantMap = {
    '!summon': 'default',
    '!summon1': 'legacy',
    '!summon2': 'stacked',
    '!summon3': 'showcase',
  };

  const variant = variantMap[summonCommand] || 'default';
  const base = getAllGameDefinitions().find((definition) => definition.game === game)?.placeholder;
  const placeholders = Array.from({ length: countArg }, (_, index) => {
    return new CONSTS.PromoCodeInfo(
      `${base.Code}${index + 1}`,
      `${base.Description}${countArg > 1 ? `, Preview Bundle ${index + 1}` : ''}`,
    );
  });

  const messageData = await EmbedFromCodes(placeholders, game, variant);
  await sendComponentMessage(targetChannel, messageData);
  await message.reply(`Preview card sent to <#${channelId}> with ${countArg} placeholder code(s) using variant \`${variant}\`.`);
}

async function handlePostPendingCommand(message, gameArg, processGameCodes) {
  const gameJobs = buildGameJobs();
  const selectedJobs = gameArg === 'all'
    ? gameJobs
    : gameJobs.filter((job) => job.label === gameArg);

  if (selectedJobs.length === 0) {
    await message.reply('Usage: `!postpending [all|genshin|hsr|zzz]`');
    return;
  }

  for (const job of selectedJobs) {
    await processGameCodes(job);
  }

  await message.reply(`Pending Google Sheets codes posted for: ${selectedJobs.map((job) => job.label).join(', ')}.`);
}

async function handleStatusCommand(message, pendingModerationSize, logToFile) {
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
      formatStatusLine('Moderation queue', pendingModerationSize),
    ];

    await message.reply(lines.join('\n'));
  } catch (error) {
    logToFile(`Status command failed: ${error.message}`, 'ERROR');
    await message.reply(`Status check failed: ${error.message}`);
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

    await message.reply(lines.join('\n'));
  } catch (error) {
    logToFile(`Subscribers command failed: ${error.message}`, 'ERROR');
    await message.reply(`Subscribers check failed: ${error.message}`);
  }
}

async function handleSheetsCheckCommand(message, logToFile) {
  try {
    await ensureDatabaseReady();
    await message.reply('Google Sheets connection is healthy.');
  } catch (error) {
    logToFile(`Sheets health check failed: ${error.message}`, 'ERROR');
    await message.reply(`Google Sheets check failed: ${error.message}`);
  }
}

async function handleHelpCommand(message) {
  const lines = [
    '**Ayaka Admin Commands**',
    '`!help` - show this help message',
    '`!status` - show pending codes, subscribers, and moderation queue size',
    '`!subs` - show subscriber count and a short subscriber preview',
    '`!sheetscheck` - verify Google Sheets connectivity',
    '`!postpending [all|genshin|hsr|zzz]` - post pending codes from Google Sheets to Discord',
    '`!summon <channelId> [genshin|hsr|zzz] [count]` - send the main promo card preview',
    '`!summon1 <channelId> [genshin|hsr|zzz] [count]` - send legacy preview design',
    '`!summon2 <channelId> [genshin|hsr|zzz] [count]` - send stacked preview design',
    '`!summon3 <channelId> [genshin|hsr|zzz] [count]` - send showcase preview design',
  ];

  await message.reply(lines.join('\n'));
}

export async function handleAdminMessageCommand({
  message,
  client,
  pendingModerationSize,
  processGameCodes,
  logToFile,
}) {
  const args = message.content.trim().split(/\s+/u);
  const command = args[0].toLowerCase();

  if (command === '!postpending') {
    await handlePostPendingCommand(message, (args[1] || 'all').toLowerCase(), processGameCodes);
    return true;
  }

  if (command === '!status') {
    await handleStatusCommand(message, pendingModerationSize, logToFile);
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

  if (command === '!help') {
    await handleHelpCommand(message);
    return true;
  }

  if (command.startsWith('!summon')) {
    await handleSummonCommand(message, args, client);
    return true;
  }

  return false;
}
