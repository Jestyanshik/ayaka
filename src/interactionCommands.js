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
      content: 'Íè÷åãî íå èçìåíåíî. Âûáåðèòå õîòÿ áû îäèí ïóíêò â /subscribe.',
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
        `<@${interaction.user.id}>, äëÿ Auto_Check_In / Auto_Code_Redemption ñíà÷àëà íóæíî ïðèâÿçàòü HoYoverse àêêàóíò ÷åðåç \`/redeem-connect\`.`,
      ].join('\n');
    }
  }

  await interaction.editReply({
    content: [
      'Íàñòðîéêè ïîäïèñêè îáíîâëåíû.',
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
    await interaction.editReply('Ð’Ñ‹Ð±ÐµÑ€Ð¸Ñ‚Ðµ Ñ…Ð¾Ñ‚Ñ Ð±Ñ‹ Ð¾Ð´Ð½Ð¾ Ð¿Ð¾Ð»Ðµ.');
    return;
  }

  const publishedSummaries = [];
  const rejectedSummaries = [];

  for (const input of inputs) {
    if (!input.raw) {
      continue;
    }

    if (input.raw.length >= 200) {
      await interaction.editReply('Ð¡Ð»Ð¸ÑˆÐºÐ¾Ð¼ Ð±Ð¾Ð»ÑŒÑˆÐ¾Ð¹ Ð²Ð²Ð¾Ð´. Ð”ÐµÑ€Ð¶Ð¸Ñ‚Ðµ ÐºÐ°Ð¶Ð´Ð¾Ðµ Ð¿Ð¾Ð»Ðµ ÐºÐ¾Ñ€Ð¾Ñ‡Ðµ 200 ÑÐ¸Ð¼Ð²Ð¾Ð»Ð¾Ð².');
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
      await interaction.editReply(`ÐÐµÐºÐ¾Ñ‚Ð¾Ñ€Ñ‹Ðµ ÐºÐ¾Ð´Ñ‹ Ð½Ðµ Ð¿Ñ€Ð¾ÑˆÐ»Ð¸ Ð²Ð°Ð»Ð¸Ð´Ð°Ñ†Ð¸ÑŽ: ${validation.invalidCodes.join(', ')}`);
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
    await interaction.editReply('ÐšÐ¾Ð´Ñ‹ Ð½Ðµ Ð½Ð°Ð¹Ð´ÐµÐ½Ñ‹.');
    return;
  }

  const lines = [];
  if (publishedSummaries.length > 0) {
    lines.push('ÐžÐ¿ÑƒÐ±Ð»Ð¸ÐºÐ¾Ð²Ð°Ð½Ñ‹:');
    lines.push(...publishedSummaries);
  }

  if (rejectedSummaries.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('ÐžÑ‚ÐºÐ»Ð¾Ð½ÐµÐ½Ñ‹ Ð¿Ð¾ÑÐ»Ðµ Ð¿Ñ€Ð¾Ð²ÐµÑ€ÐºÐ¸:');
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
      `Ð¡ÑÑ‹Ð»ÐºÐ° Ð´Ð»Ñ Ð¿Ð¾Ð´ÐºÐ»ÑŽÑ‡ÐµÐ½Ð¸Ñ Ð°ÐºÐºÐ°ÑƒÐ½Ñ‚Ð° (${server.label}):`,
      connectUrl,
      '',
      `Ð˜Ð³Ñ€Ñ‹: ${gameLabels.join(', ')}`,
      '',
      'Ð¡ÐºÐ°Ñ‡Ð°Ñ‚ÑŒ helper:',
      helperDownloadUrl,
      '',
      'ÐšÑ€Ð°Ñ‚ÐºÐ°Ñ Ð¸Ð½ÑÑ‚Ñ€ÑƒÐºÑ†Ð¸Ñ:',
      '1. Ð¡ÐºÐ°Ñ‡Ð°Ð¹Ñ‚Ðµ Ð¸ Ñ€Ð°ÑÐ¿Ð°ÐºÑƒÐ¹Ñ‚Ðµ `redeem-helper-windows.zip`.',
      '2. Ð—Ð°Ð¿ÑƒÑÑ‚Ð¸Ñ‚Ðµ `Start-RedeemHelper.cmd` Ð´Ð²Ð¾Ð¹Ð½Ñ‹Ð¼ ÐºÐ»Ð¸ÐºÐ¾Ð¼.',
      '3. Ð’ÑÑ‚Ð°Ð²ÑŒÑ‚Ðµ ÑÑÑ‹Ð»ÐºÑƒ Ð¿Ð¾Ð´ÐºÐ»ÑŽÑ‡ÐµÐ½Ð¸Ñ, ÐºÐ¾Ð³Ð´Ð° helper ÐµÑ‘ Ð¿Ð¾Ð¿Ñ€Ð¾ÑÐ¸Ñ‚.',
      '4. ÐžÑ‚ÐºÑ€Ð¾ÐµÑ‚ÑÑ Ð±Ñ€Ð°ÑƒÐ·ÐµÑ€. Ð’Ð¾Ð¹Ð´Ð¸Ñ‚Ðµ Ð½Ð° Ð¾Ñ„Ð¸Ñ†Ð¸Ð°Ð»ÑŒÐ½Ð¾Ð¹ ÑÑ‚Ñ€Ð°Ð½Ð¸Ñ†Ðµ HoYoverse Ð¸ Ð¿Ñ€Ð¾Ð¹Ð´Ð¸Ñ‚Ðµ ÐºÐ°Ð¿Ñ‡Ñƒ, ÐµÑÐ»Ð¸ Ð¾Ð½Ð° Ð¿Ð¾ÑÐ²Ð¸Ñ‚ÑÑ.',
      '5. Ð”Ð¾Ð¶Ð´Ð¸Ñ‚ÐµÑÑŒ, Ð¿Ð¾ÐºÐ° helper ÑÐ°Ð¼ Ð·Ð°ÑˆÐ¸Ñ„Ñ€ÑƒÐµÑ‚ Ð¸ Ð¾Ñ‚Ð¿Ñ€Ð°Ð²Ð¸Ñ‚ ÑÐµÑÑÐ¸ÑŽ.',
      '',
      'ÐšÐ¾Ð¼Ð°Ð½Ð´Ð° Ð´Ð»Ñ Ð¿Ñ€Ð¾Ð´Ð²Ð¸Ð½ÑƒÑ‚Ð¾Ð³Ð¾ Ð·Ð°Ð¿ÑƒÑÐºÐ°:',
      `\`${helperCommand}\``,
      'Ð¡ÑÑ‹Ð»ÐºÐ° Ð¾Ð´Ð½Ð¾Ñ€Ð°Ð·Ð¾Ð²Ð°Ñ Ð¸ Ð´ÐµÐ¹ÑÑ‚Ð²ÑƒÐµÑ‚ 15 Ð¼Ð¸Ð½ÑƒÑ‚.',
      'Ð‘Ð¾Ñ‚ ÑÐ¾Ñ…Ñ€Ð°Ð½ÑÐµÑ‚ Ñ‚Ð¾Ð»ÑŒÐºÐ¾ Ð·Ð°ÑˆÐ¸Ñ„Ñ€Ð¾Ð²Ð°Ð½Ð½Ñ‹Ðµ cookies ÑÐµÑÑÐ¸Ð¸.',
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
      `Ññûëêà äëÿ remote-browser ïîäêëþ÷åíèÿ àêêàóíòà (${server.label}):`,
      remoteConnectUrl,
      '',
      `Èãðû: ${gameLabels.join(', ')}`,
      '',
      'Êàê ýòî ðàáîòàåò:',
      '1. Îòêðîéòå ññûëêó â áðàóçåðå.',
      '2. Íàæìèòå Start remote browser session.',
      '3. Âîéäèòå íà îôèöèàëüíîé ñòðàíèöå HoYoLab è âðó÷íóþ ïðîéäèòå êàï÷ó.',
      '4. Êîãäà àâòîðèçàöèÿ çàâåðøèòñÿ, íàæìèòå Save session.',
      '',
      'Âàæíî: ïàðîëü íå ñîõðàíÿåòñÿ, áîò õðàíèò òîëüêî çàøèôðîâàííûå cookies ñåññèè.',
      'Ññûëêà îäíîðàçîâàÿ è äåéñòâóåò 15 ìèíóò.',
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
      content: `Ð”Ð»Ñ ${config.label} ÑÐµÐ¹Ñ‡Ð°Ñ Ð½ÐµÑ‚ ÐºÐ¾Ð´Ð¾Ð² ÑÐ¾ ÑÑ‚Ð°Ñ‚ÑƒÑÐ¾Ð¼ Active = TRUE.`,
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


