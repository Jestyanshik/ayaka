import { MessageFlags } from 'discord.js';
import * as CONSTS from './consts.js';
import { EmbedFromCodes } from './embedcreater.js';
import { botConfig } from './config.js';
import { listSubscriberRows, updateSubscriberDeliveryStatuses } from './subscribers.js';
import { getGameDefinition, getGameLabel } from './gameCatalog.js';

function chunkArray(items, chunkSize) {
  const chunks = [];

  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }

  return chunks;
}

export function getGameChannelId(game) {
  return getGameDefinition(game).channelId;
}

export function getGameImportFn(game) {
  return getGameDefinition(game).importFn;
}

export function getPendingCodesFn(game) {
  return getGameDefinition(game).getPendingFn;
}

export function getMarkCodesSentFn(game) {
  return getGameDefinition(game).markSentFn;
}

export function buildCodesPayload(rawCodes) {
  return rawCodes.replace(/\s+/gu, '\n').trim();
}

export async function sendComponentMessage(target, messageData) {
  return target.send({
    flags: MessageFlags.IsComponentsV2,
    ...messageData,
  });
}

export async function sendCodesToSubscribers(
  client,
  messageData,
  {
    delayMs = botConfig.subscriberDmDelayMs,
    logToFile = () => {},
  } = {},
) {
  const subscribers = await listSubscriberRows();
  const deliveryResults = [];

  for (const subscriber of subscribers) {
    try {
      const user = await client.users.fetch(subscriber.userId);
      await sendComponentMessage(user, messageData);
      deliveryResults.push({ userId: subscriber.userId, success: true });

      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    } catch (error) {
      deliveryResults.push({ userId: subscriber.userId, success: false });
      logToFile(`Failed to send to user ${subscriber.userId}: ${error.message}`, 'ERROR');
    }
  }

  if (deliveryResults.length > 0) {
    await updateSubscriberDeliveryStatuses(deliveryResults);
  }
}

export async function publishCodeSubmission(
  client,
  submission,
  {
    logToFile = () => {},
  } = {},
) {
  const importFn = getGameImportFn(submission.game);
  const getPendingFn = getPendingCodesFn(submission.game);
  const markSentFn = getMarkCodesSentFn(submission.game);
  const channelId = getGameChannelId(submission.game);
  const payload = buildCodesPayload(submission.codes.map((code) => code.Code).join('\n'));

  await importFn(payload, {
    source: submission.source || `manual:${submission.submitterUsername || submission.submitterTag || submission.submitterId}`,
  });

  const pendingRows = await getPendingFn();
  const matchedRows = pendingRows.filter((row) => (
    submission.codes.some((code) => code.Code === row.code)
  ));

  if (matchedRows.length === 0) {
    return;
  }

  const codeChunks = chunkArray(
    matchedRows.map((row) => new CONSTS.PromoCodeInfo(row.code, row.description)),
    botConfig.maxCodesPerMessage,
  );
  const channel = await client.channels.fetch(channelId);

  for (const codeChunk of codeChunks) {
    const messageData = await EmbedFromCodes(codeChunk, submission.game);

    if (channel) {
      await sendComponentMessage(channel, messageData);
    }

    await sendCodesToSubscribers(client, messageData, {
      delayMs: botConfig.subscriberDmDelayMs,
      logToFile,
    });
  }

  await markSentFn(matchedRows.map((row) => row.rowNumber));
}

export async function processGameCodes(
  client,
  {
    parseFunc,
    gameType,
    channelId,
    getPendingFn,
    markSentFn,
  },
  {
    logToFile = () => {},
  } = {},
) {
  try {
    if (typeof parseFunc === 'function') {
      await parseFunc();
    }

    const pendingRows = await getPendingFn();
    if (pendingRows.length === 0) {
      return;
    }

    const codeChunks = chunkArray(
      pendingRows.map((row) => new CONSTS.PromoCodeInfo(row.code, row.description)),
      botConfig.maxCodesPerMessage,
    );
    const channel = await client.channels.fetch(channelId);

    for (const codeChunk of codeChunks) {
      const messageData = await EmbedFromCodes(codeChunk, gameType);

      if (channel) {
        await sendComponentMessage(channel, messageData);
      }

      await sendCodesToSubscribers(client, messageData, { logToFile });
    }

    await markSentFn(pendingRows.map((row) => row.rowNumber));
  } catch (error) {
    logToFile(`Game codes processing error (${gameType}): ${error.message}`, 'ERROR');
  }
}
