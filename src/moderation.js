import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import * as CONSTS from './consts.js';
import { botConfig, files } from './config.js';
import { publishCodeSubmission } from './codePosting.js';

let moderationSequence = 0;
let moderationStoreWriteQueue = Promise.resolve();

async function ensureModerationStore() {
  await fs.mkdir(path.dirname(files.moderationQueue), { recursive: true });

  try {
    await fs.access(files.moderationQueue);
  } catch (error) {
    if (error.code === 'ENOENT') {
      await fs.writeFile(files.moderationQueue, '[]', 'utf8');
      return;
    }

    throw error;
  }
}

async function readModerationStore() {
  await ensureModerationStore();
  const raw = await fs.readFile(files.moderationQueue, 'utf8');
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

async function writeModerationStore(entries) {
  moderationStoreWriteQueue = moderationStoreWriteQueue.then(async () => {
    await ensureModerationStore();
    await fs.writeFile(files.moderationQueue, JSON.stringify(entries, null, 2), 'utf8');
  });

  return moderationStoreWriteQueue;
}

function nextModerationRequestId() {
  moderationSequence += 1;
  return `${Date.now()}-${moderationSequence}`;
}

export async function loadPendingModeration({ pendingModeration, logToFile }) {
  const entries = await readModerationStore();
  pendingModeration.clear();

  for (const entry of entries) {
    pendingModeration.set(entry.requestId, entry);
  }

  if (entries.length > 0) {
    logToFile(`Loaded ${entries.length} pending moderation request(s) from disk.`);
  }
}

export async function persistPendingModeration({ pendingModeration }) {
  await writeModerationStore([...pendingModeration.values()]);
}

export async function handleCodeModerationRequest({
  interaction,
  client,
  pendingModeration,
  parseCodesFromString,
  validatePromoCodes,
  getGameLabel,
  moderationCustomIdPrefix,
}) {
  const inputs = [
    {
      raw: interaction.options.getString('genshin-impact'),
      game: CONSTS.Games.Genshin_Impact,
    },
    {
      raw: interaction.options.getString('honkai-star-rail'),
      game: CONSTS.Games.HSR,
    },
    {
      raw: interaction.options.getString('zenless-zone-zero'),
      game: CONSTS.Games.ZZZ,
    },
  ];

  const hasAnyInput = inputs.some(({ raw }) => Boolean(raw));
  if (!hasAnyInput) {
    await interaction.reply({ content: 'Choose an option.', ephemeral: true });
    return;
  }

  const moderationRequests = [];

  for (const input of inputs) {
    if (!input.raw) {
      continue;
    }

    if (input.raw.length >= 200) {
      await interaction.reply({
        content: 'Input is too large. Keep each field under 200 characters.',
        ephemeral: true,
      });
      return;
    }

    const codes = parseCodesFromString(input.raw).map((promoCodeInfo) => (
      new CONSTS.PromoCodeInfo(promoCodeInfo.Code.trim(), '')
    ));

    if (codes.length === 0) {
      continue;
    }

    const validation = validatePromoCodes(codes);
    if (!validation.valid) {
      await interaction.reply({
        content: `РќРµРєРѕС‚РѕСЂС‹Рµ РєРѕРґС‹ РЅРµ РїСЂРѕС€Р»Рё Р°РІС‚РѕС„РёР»СЊС‚СЂ: ${validation.invalidCodes.join(', ')}`,
        ephemeral: true,
      });
      return;
    }

    moderationRequests.push({
      game: input.game,
      gameLabel: getGameLabel(input.game),
      submitterId: interaction.user.id,
      submitterUsername: interaction.user.username || interaction.user.tag,
      submitterTag: interaction.user.tag,
      source: `manual:${interaction.user.username || interaction.user.tag}`,
      codes,
    });
  }

  if (moderationRequests.length === 0) {
    await interaction.reply({
      content: 'Invalid value. Each code must be shorter than 25 characters.',
      ephemeral: true,
    });
    return;
  }

  const moderationChannel = await client.channels.fetch(CONSTS.CODE_MODERATION_CHANNEL_ID);
  if (!moderationChannel) {
    throw new Error(`Moderation channel not found: ${CONSTS.CODE_MODERATION_CHANNEL_ID}`);
  }

  for (const request of moderationRequests) {
    const requestId = nextModerationRequestId();
    const approveId = `${moderationCustomIdPrefix}:approve:${requestId}`;
    const rejectId = `${moderationCustomIdPrefix}:reject:${requestId}`;

    const moderationEmbed = new EmbedBuilder()
      .setColor(0xf1c40f)
      .setTitle('Code Moderation Request')
      .addFields(
        { name: 'Game', value: request.gameLabel, inline: true },
        { name: 'Submitter', value: `${request.submitterTag} (${request.submitterId})`, inline: true },
        { name: 'Codes', value: request.codes.map((code) => `\`${code.Code}\``).join('\n') },
      )
      .setFooter({ text: `Request ID: ${requestId}` })
      .setTimestamp();

    const moderationButtons = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(approveId)
        .setLabel('Approve')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(rejectId)
        .setLabel('Reject')
        .setStyle(ButtonStyle.Danger),
    );

    const moderationMessage = await moderationChannel.send({
      embeds: [moderationEmbed],
      components: [moderationButtons],
    });

    const submission = {
      ...request,
      requestId,
      moderationMessageId: moderationMessage.id,
      moderationMessageCreatedAt: Date.now(),
    };

    pendingModeration.set(requestId, submission);
    await persistPendingModeration({ pendingModeration });
  }

  await interaction.reply({
    content: 'РљРѕРґС‹ РѕС‚РїСЂР°РІР»РµРЅС‹ РЅР° РјРѕРґРµСЂР°С†РёСЋ.',
    ephemeral: true,
  });
}

export async function handleModerationButton({
  interaction,
  client,
  pendingModeration,
  moderationCustomIdPrefix,
  moderatorUserId,
  logToFile,
}) {
  const [prefix, action, requestId] = interaction.customId.split(':');
  if (prefix !== moderationCustomIdPrefix || !action || !requestId) {
    return false;
  }

  if (interaction.user.id !== moderatorUserId) {
    await interaction.reply({
      content: 'РўРѕР»СЊРєРѕ РІР»Р°РґРµР»РµС† Р±РѕС‚Р° РјРѕР¶РµС‚ РјРѕРґРµСЂРёСЂРѕРІР°С‚СЊ СЌС‚Рё Р·Р°СЏРІРєРё.',
      ephemeral: true,
    });
    return true;
  }

  const submission = pendingModeration.get(requestId);
  if (!submission) {
    await interaction.reply({
      content: 'Р­С‚Р° Р·Р°СЏРІРєР° СѓР¶Рµ РѕР±СЂР°Р±РѕС‚Р°РЅР° РёР»Рё Р±С‹Р»Р° РїРѕС‚РµСЂСЏРЅР° РїРѕСЃР»Рµ РїРµСЂРµР·Р°РїСѓСЃРєР° Р±РѕС‚Р°.',
      ephemeral: true,
    });
    return true;
  }

  if (action === 'approve') {
    await publishCodeSubmission(client, submission, { logToFile });

    const approvedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
      .setColor(0x2ecc71)
      .setTitle('Code Moderation Request Approved')
      .addFields({ name: 'Approved by', value: `${interaction.user.tag} (${interaction.user.id})` });

    await interaction.update({
      embeds: [approvedEmbed],
      components: [],
    });
  } else if (action === 'reject') {
    const rejectedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
      .setColor(0xe74c3c)
      .setTitle('Code Moderation Request Rejected')
      .addFields({ name: 'Rejected by', value: `${interaction.user.tag} (${interaction.user.id})` });

    await interaction.update({
      embeds: [rejectedEmbed],
      components: [],
    });
  } else {
    await interaction.reply({
      content: 'РќРµРёР·РІРµСЃС‚РЅРѕРµ РґРµР№СЃС‚РІРёРµ РјРѕРґРµСЂР°С†РёРё.',
      ephemeral: true,
    });
    return true;
  }

  pendingModeration.delete(requestId);
  await persistPendingModeration({ pendingModeration });
  return true;
}

export async function cleanupModerationChannel({
  client,
  pendingModeration,
  logToFile,
}) {
  if (pendingModeration.size > 0) {
    logToFile('Skipping moderation cleanup because there are pending requests.');
    return;
  }

  try {
    const moderationChannel = await client.channels.fetch(CONSTS.CODE_MODERATION_CHANNEL_ID);
    if (!moderationChannel?.isTextBased()) {
      return;
    }

    const messages = await moderationChannel.messages.fetch({ limit: 100 });
    const hasUnprocessedRequestsInChannel = messages.some((message) => (
      message.author?.id === client.user?.id
      && message.components.some((row) => row.components.length > 0)
    ));

    if (hasUnprocessedRequestsInChannel) {
      logToFile('Skipping moderation cleanup because unprocessed requests are still present in the channel.');
      return;
    }

    const now = Date.now();
    const messagesToDelete = messages.filter((message) => {
      if (message.author?.id !== client.user?.id) {
        return false;
      }

      return now - message.createdTimestamp >= botConfig.moderationMessageTtlMs;
    });

    for (const message of messagesToDelete.values()) {
      try {
        await message.delete();
      } catch (error) {
        logToFile(`Failed to delete moderation message ${message.id}: ${error.message}`, 'ERROR');
      }
    }

    if (messagesToDelete.size > 0) {
      logToFile(`Deleted ${messagesToDelete.size} processed moderation messages.`);
    }
  } catch (error) {
    logToFile(`Moderation cleanup error: ${error.message}`, 'ERROR');
  }
}
