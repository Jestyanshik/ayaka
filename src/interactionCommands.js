import { EmbedBuilder, MessageFlags } from 'discord.js';
import { listSubscriberRows, upsertSubscriberPreferences } from './subscribers.js';
import { getGameLabel } from './gameCatalog.js';
import { buildUserSource, publishCodeSubmission, validateManualSubmissionCodes } from './codePosting.js';
import { EmbedFromCodes } from './embedcreater.js';
import { botConfig } from './config.js';
import { logUserAction } from './logger.js';
import * as CONSTS from './consts.js';
import {
  buildRedeemConnectUrl,
  buildRedeemRemoteConnectUrl,
  buildRedeemHelperDownloadUrl,
  createRedeemConnectRequest,
} from './redeemer/connectFlow.js';
import { listRedeemerAccounts } from './redeemer/accountStore.js';
import { getRedeemGame, getRedeemServer } from './redeemer/constants.js';
import {
  GetCurrentActiveCodesGI,
  GetCurrentActiveCodesHSR,
  GetCurrentActiveCodesZZZ,
} from './database.js';

function chunkArray(items, chunkSize) {
  const chunks = [];

  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }

  return chunks;
}

function chunkLines(lines, maxLength = 1000) {
  const chunks = [];
  let currentChunk = '';

  for (const line of lines) {
    const nextChunk = currentChunk ? `${currentChunk}\n${line}` : line;
    if (nextChunk.length <= maxLength) {
      currentChunk = nextChunk;
      continue;
    }

    if (currentChunk) {
      chunks.push(currentChunk);
    }
    currentChunk = line;
  }

  if (currentChunk) {
    chunks.push(currentChunk);
  }

  return chunks;
}

function buildCurrentCodesLink(gameKey, code) {
  return `${getRedeemGame(gameKey).redeemUrl}?code=${encodeURIComponent(code)}`;
}

function buildCurrentCodesCompactPayload(rows, config) {
  const codeLines = rows.map((row) => `[${row.code}](${buildCurrentCodesLink(config.gameKey, row.code)})`);
  const codeChunks = chunkLines(codeLines, 1000).slice(0, 25);
  const embed = new EmbedBuilder()
    .setColor(config.color)
    .setTitle(`${config.label}: Current Active Codes`)
    .setFooter({ text: `Active codes: ${rows.length}` })
    .setTimestamp(new Date());

  codeChunks.forEach((chunk, index) => {
    embed.addFields({
      name: index === 0 ? 'Codes' : `Codes ${index + 1}`,
      value: chunk,
      inline: false,
    });
  });

  return {
    embeds: [embed],
    allowedMentions: { parse: [] },
  };
}

function getCurrentCodesConfig(gameKey) {
  switch (String(gameKey || '').trim().toLowerCase()) {
    case 'genshin':
      return {
        label: 'Genshin Impact',
        fetcher: GetCurrentActiveCodesGI,
        game: CONSTS.Games.Genshin_Impact,
        gameKey: 'genshin',
        color: 0x2EC4B6,
      };
    case 'hsr':
      return {
        label: 'Honkai: Star Rail',
        fetcher: GetCurrentActiveCodesHSR,
        game: CONSTS.Games.HSR,
        gameKey: 'hsr',
        color: 0x6C5CE7,
      };
    case 'zzz':
      return {
        label: 'Zenless Zone Zero',
        fetcher: GetCurrentActiveCodesZZZ,
        game: CONSTS.Games.ZZZ,
        gameKey: 'zzz',
        color: 0xFF7A00,
      };
    default:
      return null;
  }
}

export async function handleSubscribeInteraction({ interaction, logToFile }) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const username = interaction.user.username || interaction.user.tag;
  const codeNotificationsGI = interaction.options.getBoolean('code_notifications_gi');
  const codeNotificationsHSR = interaction.options.getBoolean('code_notifications_hsr');
  const codeNotificationsZZZ = interaction.options.getBoolean('code_notifications_zzz');
  const autoCheckIn = interaction.options.getBoolean('auto_check_in');
  const autoCodeRedemption = interaction.options.getBoolean('auto_code_redemption');
  const currentRow = (await listSubscriberRows()).find((row) => row.userId === interaction.user.id) || null;
  const hasExplicitOptions = [codeNotificationsGI, codeNotificationsHSR, codeNotificationsZZZ, autoCheckIn, autoCodeRedemption]
    .some((value) => value !== null);

  if (!hasExplicitOptions && !currentRow) {
    await interaction.editReply({
      content: '������ �� ��������. �������� ���� �� ���� ����� � /subscribe.',
    });
    return;
  }

  const nextCodeNotificationsGI = codeNotificationsGI !== null
    ? codeNotificationsGI
    : (currentRow?.codeNotificationsGI ?? false);
  const nextCodeNotificationsHSR = codeNotificationsHSR !== null
    ? codeNotificationsHSR
    : (currentRow?.codeNotificationsHSR ?? false);
  const nextCodeNotificationsZZZ = codeNotificationsZZZ !== null
    ? codeNotificationsZZZ
    : (currentRow?.codeNotificationsZZZ ?? false);
  const nextAutoCheckIn = autoCheckIn !== null
    ? autoCheckIn
    : (currentRow?.autoCheckIn ?? false);
  const nextAutoCodeRedemption = autoCodeRedemption !== null
    ? autoCodeRedemption
    : (currentRow?.autoCodeRedemption ?? false);

  await upsertSubscriberPreferences(interaction.user.id, username, {
    codeNotificationsGI: nextCodeNotificationsGI ? 'TRUE' : 'FALSE',
    codeNotificationsHSR: nextCodeNotificationsHSR ? 'TRUE' : 'FALSE',
    codeNotificationsZZZ: nextCodeNotificationsZZZ ? 'TRUE' : 'FALSE',
    autoCheckIn: nextAutoCheckIn ? 'TRUE' : 'FALSE',
    autoCodeRedemption: nextAutoCodeRedemption ? 'TRUE' : 'FALSE',
  });

  const needsRedeemerAccount = nextAutoCheckIn || nextAutoCodeRedemption;
  let connectHint = '';
  if (needsRedeemerAccount) {
    const linkedAccounts = await listRedeemerAccounts();
    const hasLinkedRedeemerAccount = linkedAccounts.some(
      (account) => String(account.ownerUserId || '').trim() === interaction.user.id,
    );

    if (!hasLinkedRedeemerAccount) {
      connectHint = [
        '',
        `<@${interaction.user.id}>, ��� Auto_Check_In / Auto_Code_Redemption ������� ����� ��������� HoYoverse ������� ����� \`/redeem-connect\`.`,
      ].join('\n');
    }
  }

  await interaction.editReply({
    content: [
      '��������� �������� ���������.',
      `Code_Notifications_GI: ${nextCodeNotificationsGI}`,
      `Code_Notifications_HSR: ${nextCodeNotificationsHSR}`,
      `Code_Notifications_ZZZ: ${nextCodeNotificationsZZZ}`,
      `Auto_Check_In: ${nextAutoCheckIn}`,
      `Auto_Code_Redemption: ${nextAutoCodeRedemption}`,
    ].join('\n') + connectHint,
  });

  logUserAction({
    userId: interaction.user.id,
    userTag: interaction.user.tag,
    source: 'slash',
    action: 'subscribe',
    target: interaction.channelId,
    details: `code_notifications_gi=${nextCodeNotificationsGI} | code_notifications_hsr=${nextCodeNotificationsHSR} | code_notifications_zzz=${nextCodeNotificationsZZZ} | auto_check_in=${nextAutoCheckIn} | auto_code_redemption=${nextAutoCodeRedemption}`,
  }).catch(() => {});

  logToFile(`Subscriber settings updated for ${interaction.user.tag}.`);
}

export async function handleCodeInteraction({
  interaction,
  client,
  parseCodesFromString,
  validatePromoCodes,
  logToFile,
  promoLogToFile = logToFile,
}) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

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
    await interaction.editReply('Выберите хотя бы одно поле.');
    return;
  }

  const publishedSummaries = [];
  const rejectedSummaries = [];

  for (const input of inputs) {
    if (!input.raw) {
      continue;
    }

    if (input.raw.length >= 200) {
      await interaction.editReply('Слишком большой ввод. Держите каждое поле короче 200 символов.');
      return;
    }

    const codes = parseCodesFromString(input.raw).map((promoCodeInfo) => (
      new CONSTS.PromoCodeInfo(promoCodeInfo.Code.trim().toUpperCase(), '')
    ));

    if (codes.length === 0) {
      continue;
    }

    const validation = validatePromoCodes(codes);
    if (!validation.valid) {
      await interaction.editReply(`Некоторые коды не прошли валидацию: ${validation.invalidCodes.join(', ')}`);
      return;
    }

    const { acceptedCodes, rejectedCodes } = await validateManualSubmissionCodes(input.game, codes, promoLogToFile);

    if (acceptedCodes.length > 0) {
      await publishCodeSubmission(client, {
        game: input.game,
        submitterId: interaction.user.id,
        submitterUsername: interaction.user.username || interaction.user.tag,
        submitterTag: interaction.user.tag,
        source: buildUserSource(interaction.user.username || interaction.user.tag || interaction.user.id),
        codes: acceptedCodes,
      }, { logToFile, promoLogToFile });

      publishedSummaries.push(`${getGameLabel(input.game)}: ${acceptedCodes.map((code) => code.Code).join(', ')}`);
    }

    for (const rejected of rejectedCodes) {
      rejectedSummaries.push(`${getGameLabel(input.game)}: ${rejected.code} -> ${rejected.classification}${rejected.text ? ` (${rejected.text})` : ''}`);
    }
  }

  if (publishedSummaries.length === 0 && rejectedSummaries.length === 0) {
    await interaction.editReply('Коды не найдены.');
    return;
  }

  const lines = [];
  if (publishedSummaries.length > 0) {
    lines.push('Опубликованы:');
    lines.push(...publishedSummaries);
  }

  if (rejectedSummaries.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('Отклонены после проверки:');
    lines.push(...rejectedSummaries);
  }

  await interaction.editReply(lines.join('\n').slice(0, 1900));
}

export async function handleUrlConvertInteraction({ interaction }) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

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
    await interaction.editReply({ content: 'Choose an option.' });
    return;
  }

  const content = links.join('\n');
  if (content.length > 1_999) {
    await interaction.editReply({ content: 'Large text size.' });
    return;
  }

  await interaction.editReply({ content });
}

export async function handleRedeemConnectInteraction({ interaction }) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const serverKey = interaction.options.getString('server', true).trim().toLowerCase();
  const requestedGames = [
    interaction.options.getBoolean('genshin') ? 'genshin' : '',
    interaction.options.getBoolean('hsr') ? 'hsr' : '',
    interaction.options.getBoolean('zzz') ? 'zzz' : '',
  ].filter(Boolean);
  const server = getRedeemServer(serverKey);
  const games = requestedGames.length > 0 ? requestedGames : ['genshin'];
  const loginGame = games[0];
  const gameLabels = games.map((gameKey) => getRedeemGame(gameKey).label);

  const request = await createRedeemConnectRequest({
    userId: interaction.user.id,
    userTag: interaction.user.username || interaction.user.tag,
    game: loginGame,
    games,
    server: server.label,
  });

  const connectUrl = buildRedeemConnectUrl(request.token);
  const helperDownloadUrl = buildRedeemHelperDownloadUrl();
  const helperCommand = `Start-RedeemHelper.cmd "${connectUrl}"`;

  await interaction.editReply({
    content: [
      `Ссылка для подключения аккаунта (${server.label}):`,
      connectUrl,
      '',
      `Игры: ${gameLabels.join(', ')}`,
      '',
      'Скачать helper:',
      helperDownloadUrl,
      '',
      'Краткая инструкция:',
      '1. Скачайте и распакуйте `redeem-helper-windows.zip`.',
      '2. Запустите `Start-RedeemHelper.cmd` двойным кликом.',
      '3. Вставьте ссылку подключения, когда helper её попросит.',
      '4. Откроется браузер. Войдите на официальной странице HoYoverse и пройдите капчу, если она появится.',
      '5. Дождитесь, пока helper сам зашифрует и отправит сессию.',
      '',
      'Команда для продвинутого запуска:',
      `\`${helperCommand}\``,
      'Ссылка одноразовая и действует 15 минут.',
      'Бот сохраняет только зашифрованные cookies сессии.',
    ].join('\n'),
  });
}

export async function handleRedeemConnectRemoteInteraction({ interaction }) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const serverKey = interaction.options.getString('server', true).trim().toLowerCase();
  const requestedGames = [
    interaction.options.getBoolean('genshin') ? 'genshin' : '',
    interaction.options.getBoolean('hsr') ? 'hsr' : '',
    interaction.options.getBoolean('zzz') ? 'zzz' : '',
  ].filter(Boolean);
  const server = getRedeemServer(serverKey);
  const games = requestedGames.length > 0 ? requestedGames : ['genshin'];
  const loginGame = games[0];
  const gameLabels = games.map((gameKey) => getRedeemGame(gameKey).label);

  const request = await createRedeemConnectRequest({
    userId: interaction.user.id,
    userTag: interaction.user.username || interaction.user.tag,
    game: loginGame,
    games,
    server: server.label,
  });

  const remoteConnectUrl = buildRedeemRemoteConnectUrl(request.token);

  await interaction.editReply({
    content: [
      `\u0421\u0441\u044b\u043b\u043a\u0430 \u043d\u0430 \u0443\u0434\u0430\u043b\u0451\u043d\u043d\u043e\u0435 \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u0435 \u0430\u043a\u043a\u0430\u0443\u043d\u0442\u0430 (${server.label}):`,
      remoteConnectUrl,
      '',
      `\u0418\u0433\u0440\u044b: ${gameLabels.join(', ')}`,
      '',
      '\u041a\u0430\u043a \u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u044c\u0441\u044f:',
      '1. \u041e\u0442\u043a\u0440\u043e\u0439 \u0441\u0441\u044b\u043b\u043a\u0443 \u0432 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0435.',
      '2. \u041d\u0430\u0436\u043c\u0438 "\u0417\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c \u0443\u0434\u0430\u043b\u0451\u043d\u043d\u044b\u0439 \u0431\u0440\u0430\u0443\u0437\u0435\u0440".',
      '3. \u0415\u0441\u043b\u0438 \u043e\u0442\u043a\u0440\u043e\u0435\u0442\u0441\u044f \u044d\u043a\u0440\u0430\u043d \u043d\u0430\u0433\u0440\u0430\u0434, \u043d\u0430\u0436\u043c\u0438 \u043d\u0430 \u043e\u0431\u043b\u0430\u0441\u0442\u044c \u0432\u0440\u043e\u0434\u0435 "Day 1" \u0438\u043b\u0438 \u043d\u0430 \u043a\u043d\u043e\u043f\u043a\u0443 \u0432\u0445\u043e\u0434\u0430, \u0447\u0442\u043e\u0431\u044b \u043f\u043e\u044f\u0432\u0438\u043b\u043e\u0441\u044c \u043e\u043a\u043d\u043e \u0430\u0432\u0442\u043e\u0440\u0438\u0437\u0430\u0446\u0438\u0438.',
      '4. \u041d\u0430\u0436\u043c\u0438 \u043d\u0430 \u043f\u043e\u043b\u0435 \u043b\u043e\u0433\u0438\u043d\u0430 \u0438\u043b\u0438 \u043f\u0430\u0440\u043e\u043b\u044f \u043f\u0440\u044f\u043c\u043e \u043d\u0430 \u0441\u043a\u0440\u0438\u043d\u0448\u043e\u0442\u0435 \u0438 \u0432\u0432\u0435\u0434\u0438 \u0434\u0430\u043d\u043d\u044b\u0435 \u0432\u043e \u0432\u0441\u043f\u043b\u044b\u0432\u0430\u044e\u0449\u0435\u043c \u043e\u043a\u043d\u0435.',
      '5. \u041f\u0440\u043e\u0439\u0434\u0438 \u043a\u0430\u043f\u0447\u0443 \u0432\u0440\u0443\u0447\u043d\u0443\u044e. \u0427\u0442\u043e\u0431\u044b \u0434\u0432\u0438\u043d\u0443\u0442\u044c \u0441\u043b\u0430\u0439\u0434\u0435\u0440, \u043d\u0430\u0436\u043c\u0438 \u041f\u041a\u041c \u043f\u043e \u0441\u043b\u0430\u0439\u0434\u0435\u0440\u0443 \u0438 \u0437\u0430\u0442\u0435\u043c \u041b\u041a\u041c \u043f\u043e \u043c\u0435\u0441\u0442\u0443, \u043a\u0443\u0434\u0430 \u0445\u043e\u0447\u0435\u0448\u044c \u043f\u043e\u0434\u0432\u0438\u043d\u0443\u0442\u044c \u0441\u043b\u0430\u0439\u0434\u0435\u0440.',
      '6. \u041a\u043e\u0433\u0434\u0430 \u0432\u0445\u043e\u0434 \u0437\u0430\u0432\u0435\u0440\u0448\u0451\u043d, \u043d\u0430\u0436\u043c\u0438 "\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c \u0441\u0435\u0441\u0441\u0438\u044e".',
      '',
      '\u0412\u0430\u0436\u043d\u043e: \u043f\u0430\u0440\u043e\u043b\u044c \u043d\u0435 \u0441\u043e\u0445\u0440\u0430\u043d\u044f\u0435\u0442\u0441\u044f. \u0411\u043e\u0442 \u0445\u0440\u0430\u043d\u0438\u0442 \u0442\u043e\u043b\u044c\u043a\u043e \u0437\u0430\u0448\u0438\u0444\u0440\u043e\u0432\u0430\u043d\u043d\u044b\u0435 cookies \u0441\u0435\u0441\u0441\u0438\u0438.',
      '\u0421\u0441\u044b\u043b\u043a\u0430 \u043e\u0434\u043d\u043e\u0440\u0430\u0437\u043e\u0432\u0430\u044f \u0438 \u0434\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 15 \u043c\u0438\u043d\u0443\u0442.',
    ].join('\n'),
  });
}
export async function handleCurrentCodesInteraction({ interaction }) {
  await interaction.deferReply();

  const gameKey = interaction.options.getString('game', true);
  const style = String(interaction.options.getString('style') || 'compact').trim().toLowerCase();
  const config = getCurrentCodesConfig(gameKey);

  if (!config) {
    await interaction.editReply({ content: 'Unknown game.' });
    return;
  }

  const rows = await config.fetcher();
  if (rows.length === 0) {
    await interaction.editReply({
      content: `Для ${config.label} сейчас нет кодов со статусом Active = TRUE.`,
    });
    return;
  }

  if (style === 'cards') {
    const promoCodes = rows.map((row) => new CONSTS.PromoCodeInfo(row.code, row.description || ''));
    const promoCodeChunks = chunkArray(promoCodes, botConfig.maxCodesPerMessage);

    for (const [index, promoCodeChunk] of promoCodeChunks.entries()) {
      const messageData = await EmbedFromCodes(promoCodeChunk, config.game, 'compact');
      const payload = {
        flags: MessageFlags.IsComponentsV2,
        ...messageData,
        allowedMentions: { parse: [] },
      };

      if (index === 0) {
        await interaction.editReply(payload);
        continue;
      }

      await interaction.followUp(payload);
    }

    return;
  }

  await interaction.editReply(buildCurrentCodesCompactPayload(rows, config));
}

export async function dispatchInteractionCommand({
  interaction,
  client,
  parseCodesFromString,
  validatePromoCodes,
  logToFile,
  promoLogToFile = logToFile,
}) {
  switch (interaction.commandName) {
    case 'subscribe':
      await handleSubscribeInteraction({ interaction, logToFile });
      return true;
    case 'code':
      await handleCodeInteraction({
        interaction,
        client,
        parseCodesFromString,
        validatePromoCodes,
        logToFile,
        promoLogToFile,
      });
      return true;
    case 'urlconvert':
      await handleUrlConvertInteraction({ interaction });
      return true;
    case 'redeem-connect':
      await handleRedeemConnectInteraction({ interaction });
      return true;
    case 'redeem-connect-remote':
      await handleRedeemConnectRemoteInteraction({ interaction });
      return true;
    case 'current_codes':
      await handleCurrentCodesInteraction({ interaction });
      return true;
    default:
      return false;
  }
}


