import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { AttachmentBuilder } from 'discord.js';
import { pythonBin, files } from './config.js';
import { toggleSubscriber } from './subscribers.js';
import { getGameLabel } from './gameCatalog.js';
import { handleCodeModerationRequest } from './moderation.js';
import { logUserAction } from './logger.js';
import { buildRedeemConnectUrl, createRedeemConnectRequest } from './redeemer/connectFlow.js';

const COOLDOWN_MS = 20_000;
let lastTtsUsed = 0;

function normalizeTtsLanguage(languageInput) {
  const languageMap = {
    ru: 'Russian / Русский',
    en: 'English / English',
    fr: 'French / Français',
    'Russian / Русский': 'Russian / Русский',
    'English / English': 'English / English',
    'French / Français': 'French / Français',
  };

  return languageMap[languageInput];
}

export async function handleSubscribeInteraction({ interaction, logToFile }) {
  const username = interaction.user.username || interaction.user.tag;
  const { subscribed } = await toggleSubscriber(interaction.user.id, username);

  await interaction.reply({
    content: subscribed
      ? 'Вы подписались на уведомления о новых кодах.'
      : 'Вы отписались от уведомлений о новых кодах.',
    ephemeral: true,
  });

  logUserAction({
    userId: interaction.user.id,
    userTag: interaction.user.tag,
    source: 'slash',
    action: 'subscribe',
    target: interaction.channelId,
    details: subscribed ? 'subscribed=true' : 'subscribed=false',
  }).catch(() => {});

  logToFile(`Subscribe state updated for ${interaction.user.tag}: ${subscribed}`);
}

export async function handleCodeInteraction({
  interaction,
  client,
  pendingModeration,
  parseCodesFromString,
  validatePromoCodes,
  moderationCustomIdPrefix,
}) {
  return handleCodeModerationRequest({
    interaction,
    client,
    pendingModeration,
    parseCodesFromString,
    validatePromoCodes,
    getGameLabel,
    moderationCustomIdPrefix,
  });
}

export async function handleQwenTtsInteraction({ interaction, logToFile }) {
  const now = Date.now();
  if (now - lastTtsUsed < COOLDOWN_MS) {
    const remaining = Math.ceil((COOLDOWN_MS - (now - lastTtsUsed)) / 1000);
    await interaction.reply({
      content: `Команда занята. Попробуйте через ${remaining} сек.`,
      ephemeral: true,
    });
    return;
  }

  lastTtsUsed = now;
  await interaction.deferReply();

  const languageInput = interaction.options.getString('language', true);
  const voice = interaction.options.getString('voice', true);
  const text = interaction.options.getString('text', true);
  const ttsLanguage = normalizeTtsLanguage(languageInput);

  logUserAction({
    userId: interaction.user.id,
    userTag: interaction.user.tag,
    source: 'slash',
    action: 'qwen3tts',
    target: interaction.channelId,
    details: `voice=${voice} | language=${languageInput} | textLength=${text.length}`,
  }).catch(() => {});

  if (!ttsLanguage) {
    await interaction.editReply(`Язык '${languageInput}' не поддерживается.`);
    return;
  }

  const tempPrefix = `${interaction.user.id}_${Date.now()}`;
  const tmpTextFile = path.join(tmpdir(), `tts_text_${tempPrefix}.txt`);
  const tmpAudioFile = path.join(tmpdir(), `tts_${tempPrefix}.wav`);

  try {
    await fs.writeFile(tmpTextFile, text, 'utf8');

    const pyProcess = spawn(
      pythonBin,
      [files.ttsScript, ttsLanguage, voice, tmpTextFile, tmpAudioFile],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    pyProcess.stdout.on('data', (data) => {
      logToFile(`[PYTHON STDOUT] ${data.toString().trim()}`);
    });

    pyProcess.stderr.on('data', (data) => {
      logToFile(`[PYTHON STDERR] ${data.toString().trim()}`, 'ERROR');
    });

    const exitCode = await new Promise((resolve, reject) => {
      pyProcess.on('error', reject);
      pyProcess.on('close', resolve);
    });

    if (exitCode === 0 && existsSync(tmpAudioFile)) {
      await interaction.editReply({ files: [new AttachmentBuilder(tmpAudioFile)] });
    } else {
      await interaction.editReply('Не удалось сгенерировать аудио.');
    }
  } finally {
    await Promise.allSettled([
      fs.unlink(tmpTextFile),
      fs.unlink(tmpAudioFile),
    ]);
  }
}

export async function handleUrlConvertInteraction({ interaction }) {
  const inputMap = [
    {
      raw: interaction.options.getString('genshin-impact'),
      baseUrl: 'https://genshin.hoyoverse.com/ru/gift?code=',
    },
    {
      raw: interaction.options.getString('honkai-star-rail'),
      baseUrl: 'https://hsr.hoyoverse.com/gift?code=',
    },
    {
      raw: interaction.options.getString('zenless-zone-zero'),
      baseUrl: 'https://zenless.hoyoverse.com/redemption?code=',
    },
  ];

  const links = inputMap.flatMap(({ raw, baseUrl }) => {
    if (!raw) {
      return [];
    }

    return raw
      .split(/\s+/u)
      .map((code) => code.trim())
      .filter(Boolean)
      .map((code) => `<${baseUrl}${code}>`);
  });

  logUserAction({
    userId: interaction.user.id,
    userTag: interaction.user.tag,
    source: 'slash',
    action: 'urlconvert',
    target: interaction.channelId,
    details: `links=${links.length}`,
  }).catch(() => {});

  if (links.length === 0) {
    await interaction.reply({ content: 'Choose an option.', ephemeral: true });
    return;
  }

  const content = links.join('\n');
  if (content.length > 1_999) {
    await interaction.reply({ content: 'Large text size.', ephemeral: true });
    return;
  }

  await interaction.reply({ content, ephemeral: true });
}

export async function handleRedeemConnectInteraction({ interaction }) {
  const accountAlias = interaction.options.getString('account-id', true).trim();
  const game = interaction.options.getString('game', true).trim().toLowerCase();

  const request = createRedeemConnectRequest({
    userId: interaction.user.id,
    userTag: interaction.user.tag,
    accountAlias,
    game,
  });

  const connectUrl = buildRedeemConnectUrl(request.token);

  await interaction.reply({
    content: [
      `Connect link for \`${accountAlias}\` (${game}):`,
      connectUrl,
      '',
      'The link is one-time and expires in 15 minutes.',
      'Use it to sign in on the web page. The bot will store only encrypted session cookies.',
    ].join('\n'),
    ephemeral: true,
  });
}

export async function dispatchInteractionCommand({
  interaction,
  client,
  pendingModeration,
  parseCodesFromString,
  validatePromoCodes,
  moderationCustomIdPrefix,
  logToFile,
}) {
  switch (interaction.commandName) {
    case 'subscribe':
      await handleSubscribeInteraction({ interaction, logToFile });
      return true;
    case 'code':
      await handleCodeInteraction({
        interaction,
        client,
        pendingModeration,
        parseCodesFromString,
        validatePromoCodes,
        moderationCustomIdPrefix,
      });
      return true;
    case 'qwen3tts':
      await handleQwenTtsInteraction({ interaction, logToFile });
      return true;
    case 'urlconvert':
      await handleUrlConvertInteraction({ interaction });
      return true;
    case 'redeem-connect':
      await handleRedeemConnectInteraction({ interaction });
      return true;
    default:
      return false;
  }
}
