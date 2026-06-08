import { MessageFlags } from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import * as CONSTS from './consts.js';
import { EmbedFromCodes } from './embedcreater.js';
import { botConfig } from './config.js';
import { autoRedeemPendingCodes, prepareRowsForPublicationByGame, validateCodeWithPrimaryAccount } from './redeemer/autoRedeem.js';
import { listSubscriberRows, updateSubscriberDeliveryStatuses } from './subscribers.js';
import { getGameDefinition, getGameLabel } from './gameCatalog.js';
import { commitProcessedCode, releaseProcessedCodeReservation, reserveProcessedCode } from './dedupeStore.js';
import { DeleteCodeRowsGI, DeleteCodeRowsHSR, DeleteCodeRowsZZZ } from './database.js';
import { normalizeCodeValue } from './codeIdentity.js';

const RECENT_POST_TTL_MS = 24 * 60 * 60 * 1000;
const recentPostedCodesByGame = new Map();
const inFlightPostedCodesByGame = new Map();
const RECENT_POST_CACHE_PATH = path.join(process.cwd(), 'data', 'recent-posted-codes.json');

loadRecentPostedCodesFromDisk();

function chunkArray(items, chunkSize) {
  const chunks = [];

  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }

  return chunks;
}

function getRecentPostedCodes(gameType) {
  const now = Date.now();
  const recentPostedCodes = recentPostedCodesByGame.get(gameType) || new Map();

  for (const [code, expiresAt] of recentPostedCodes.entries()) {
    if (expiresAt <= now) {
      recentPostedCodes.delete(code);
    }
  }

  if (recentPostedCodes.size === 0) {
    recentPostedCodesByGame.delete(gameType);
    return recentPostedCodes;
  }

  recentPostedCodesByGame.set(gameType, recentPostedCodes);
  return recentPostedCodes;
}

function getInFlightPostedCodes(gameType) {
  const inFlightCodes = inFlightPostedCodesByGame.get(gameType) || new Set();
  inFlightPostedCodesByGame.set(gameType, inFlightCodes);
  return inFlightCodes;
}

function loadRecentPostedCodesFromDisk() {
  try {
    if (!fs.existsSync(RECENT_POST_CACHE_PATH)) {
      return;
    }

    const raw = fs.readFileSync(RECENT_POST_CACHE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const now = Date.now();

    for (const [gameType, entries] of Object.entries(parsed || {})) {
      const recentCodes = new Map();
      for (const [code, expiresAt] of Object.entries(entries || {})) {
        if (Number.isFinite(expiresAt) && expiresAt > now) {
          recentCodes.set(code, expiresAt);
        }
      }

      if (recentCodes.size > 0) {
        recentPostedCodesByGame.set(gameType, recentCodes);
      }
    }
  } catch (error) {
    console.error(`Failed to load recent posted codes cache: ${error.message}`);
  }
}

function saveRecentPostedCodesToDisk() {
  try {
    const serialized = {};

    for (const [gameType, codes] of recentPostedCodesByGame.entries()) {
      if (codes.size === 0) {
        continue;
      }

      serialized[gameType] = Object.fromEntries(codes.entries());
    }

    fs.mkdirSync(path.dirname(RECENT_POST_CACHE_PATH), { recursive: true });
    fs.writeFileSync(RECENT_POST_CACHE_PATH, JSON.stringify(serialized, null, 2));
  } catch (error) {
    console.error(`Failed to save recent posted codes cache: ${error.message}`);
  }
}

function filterRecentlyPostedRows(rows, gameType, logToFile = () => {}) {
  if (!rows.length) {
    return rows;
  }

  const recentPostedCodes = getRecentPostedCodes(gameType);
  const filteredRows = rows.filter((row) => !recentPostedCodes.has(row.code));

  if (filteredRows.length !== rows.length) {
    const skippedCodes = rows
      .filter((row) => recentPostedCodes.has(row.code))
      .map((row) => row.code);
    logToFile(
      `Skipped ${getGameLabel(gameType)} code(s) that were already posted recently: ${skippedCodes.join(', ')}`,
    );
  }

  return filteredRows;
}

function claimRowsForPosting(rows, gameType, logToFile = () => {}) {
  if (!rows.length) {
    return rows;
  }

  const inFlightCodes = getInFlightPostedCodes(gameType);
  const claimedRows = rows.filter((row) => !inFlightCodes.has(row.code));

  if (claimedRows.length !== rows.length) {
    const skippedCodes = rows
      .filter((row) => inFlightCodes.has(row.code))
      .map((row) => row.code);
    logToFile(
      `Skipped ${getGameLabel(gameType)} code(s) that are already being posted right now: ${skippedCodes.join(', ')}`,
    );
  }

  for (const row of claimedRows) {
    inFlightCodes.add(row.code);
  }

  return claimedRows;
}

function releaseRowsForPosting(rows, gameType) {
  if (!rows.length) {
    return;
  }

  const inFlightCodes = inFlightPostedCodesByGame.get(gameType);
  if (!inFlightCodes) {
    return;
  }

  for (const row of rows) {
    inFlightCodes.delete(row.code);
  }

  if (inFlightCodes.size === 0) {
    inFlightPostedCodesByGame.delete(gameType);
  }
}

function rememberRecentlyPostedRows(rows, gameType) {
  if (!rows.length) {
    return;
  }

  const recentPostedCodes = getRecentPostedCodes(gameType);
  const expiresAt = Date.now() + RECENT_POST_TTL_MS;

  for (const row of rows) {
    recentPostedCodes.set(row.code, expiresAt);
  }

  recentPostedCodesByGame.set(gameType, recentPostedCodes);
  saveRecentPostedCodesToDisk();
}

async function reserveRowsForPublishing(rows, gameType, logToFile = () => {}) {
  const reservedRows = [];

  for (const row of rows) {
    const reservation = await reserveProcessedCode({
      code: row.code,
      game: gameType,
      originalCode: row.code,
      sourceMessageId: row.source || '',
    });

    if (reservation.duplicate) {
      const entry = reservation.entry || {};
      logToFile(
        `Skipped duplicate code: code=${row.code} normalizedCode=${reservation.normalizedCode} game=${gameType} reason=duplicate firstSeenAt=${entry.firstSeenAt || 'unknown'} sourceMessageId=${entry.sourceMessageId || ''}`,
      );
      continue;
    }

    reservedRows.push({
      ...row,
      normalizedCode: reservation.normalizedCode,
      dedupeReservationId: reservation.reservationId,
    });
  }

  return reservedRows;
}

async function prepareRowsForPublishAttempt(rows, gameType, logToFile = () => {}) {
  return reserveRowsForPublishing(claimRowsForPosting(
    filterRecentlyPostedRows(rows, gameType, logToFile),
    gameType,
    logToFile,
  ), gameType, logToFile);
}

async function releaseRowsReservedForPublishing(rows, gameType) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return;
  }

  await Promise.all(rows.map((row) => releaseProcessedCodeReservation({
    game: gameType,
    normalizedCode: row.normalizedCode || row.code,
    reservationId: row.dedupeReservationId,
  }).catch(() => false)));
  releaseRowsForPosting(rows, gameType);
}

function buildPublicationRowKey(row) {
  return `${row?.rowNumber || ''}:${normalizeCodeValue(row?.code || '')}`;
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

export function getMaterializeLiveRowsFn(game) {
  return getGameDefinition(game).materializeLiveRowsFn;
}

export function getMarkCodesSentFn(game) {
  return getGameDefinition(game).markSentFn;
}

export function buildUserSource(usernameOrTagOrId) {
  const raw = String(usernameOrTagOrId || '').trim();
  const safe = raw.replace(/"/gu, '\'') || 'unknown';
  return `user-"${safe}"`;
}

export function getDeleteCodesFn(game) {
  switch (game) {
    case CONSTS.Games.Genshin_Impact:
      return DeleteCodeRowsGI;
    case CONSTS.Games.HSR:
      return DeleteCodeRowsHSR;
    case CONSTS.Games.ZZZ:
      return DeleteCodeRowsZZZ;
    default:
      throw new Error(`Unknown game type: ${game}`);
  }
}

export function buildCodesPayload(rawCodes) {
  return rawCodes.replace(/\s+/gu, '\n').trim();
}

function getSubscriberNotificationFlag(subscriber, gameType) {
  switch (gameType) {
    case CONSTS.Games.Genshin_Impact:
      return subscriber.codeNotificationsGI;
    case CONSTS.Games.HSR:
      return subscriber.codeNotificationsHSR;
    case CONSTS.Games.ZZZ:
      return subscriber.codeNotificationsZZZ;
    default:
      return subscriber.codeNotifications;
  }
}

async function publishRowsToTargets(
  client,
  rows,
  gameType,
  channelId,
  {
    logToFile = () => {},
    markSentFn = null,
    rowsAlreadyReserved = false,
  } = {},
) {
  const rowsToPublish = rowsAlreadyReserved
    ? rows
    : await prepareRowsForPublishAttempt(rows, gameType, logToFile);
  const rowChunks = chunkArray(rowsToPublish, botConfig.maxCodesPerMessage);
  const postedRows = [];

  try {
    const channel = await client.channels.fetch(channelId);
    logToFile(
      `Resolved ${getGameLabel(gameType)} target channel ${channelId} for ${rowsToPublish.length} code(s).`,
    );

    for (const rowChunk of rowChunks) {
      const codeChunk = rowChunk.map((row) => new CONSTS.PromoCodeInfo(row.code, row.description));
      const messageData = await EmbedFromCodes(codeChunk, gameType);

      if (channel) {
        const chunkCodes = rowChunk.map((row) => row.code).join(', ');
        logToFile(
          `Sending ${getGameLabel(gameType)} code chunk to channel ${channelId}: ${chunkCodes}`,
        );

        try {
          await sendComponentMessage(channel, messageData);
          await Promise.all(rowChunk.map((row) => commitProcessedCode({
            game: gameType,
            normalizedCode: row.normalizedCode || row.code,
            reservationId: row.dedupeReservationId,
          })));
          rememberRecentlyPostedRows(rowChunk, gameType);
          logToFile(
            `Posted ${getGameLabel(gameType)} code chunk to channel ${channelId}: ${chunkCodes}`,
          );
        } catch (error) {
          await Promise.all(rowChunk.map((row) => releaseProcessedCodeReservation({
            game: gameType,
            normalizedCode: row.normalizedCode || row.code,
            reservationId: row.dedupeReservationId,
          }).catch(() => false)));
          logToFile(
            `Failed to post ${getGameLabel(gameType)} code chunk to channel ${channelId}: ${chunkCodes} | ${error.message}`,
            'ERROR',
          );
          throw error;
        }
      }

      if (typeof markSentFn === 'function') {
        try {
          await markSentFn(rowChunk.map((row) => row.rowNumber));
          logToFile(
            `Marked ${getGameLabel(gameType)} code chunk as sent: ${rowChunk.map((row) => row.code).join(', ')}`,
          );
        } catch (error) {
          logToFile(
            `[sheet-sync] Failed to mark ${getGameLabel(gameType)} code chunk as sent after Discord post: ${rowChunk.map((row) => row.code).join(', ')} | ${error.message}`,
            'ERROR',
          );
        }
      }

      postedRows.push(...rowChunk);

      try {
        await sendCodesToSubscribers(client, messageData, { gameType, logToFile });
      } catch (error) {
        logToFile(`Subscriber DM delivery failed after channel post (${getGameLabel(gameType)}): ${error.message}`, 'ERROR');
      }
    }
  } finally {
    const unpostedRows = rowsToPublish.filter((row) => !postedRows.some((postedRow) => postedRow.rowNumber === row.rowNumber && postedRow.code === row.code));
    await releaseRowsReservedForPublishing(unpostedRows, gameType);
    releaseRowsForPosting(postedRows, gameType);
  }

  return postedRows;
}

async function prepareRowsForPublication(gameType, rows, logToFile = () => {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      rowsToPost: [],
      rowNumbersToDelete: [],
      rowNumbersToFinalize: [],
    };
  }

  return prepareRowsForPublicationByGame(gameType, rows, logToFile);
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
    gameType = null,
    delayMs = botConfig.subscriberDmDelayMs,
    logToFile = () => {},
  } = {},
) {
  const subscribers = await listSubscriberRows();
  const deliveryResults = [];
  let eligibleCount = 0;

  for (const subscriber of subscribers) {
    if (!getSubscriberNotificationFlag(subscriber, gameType)) {
      continue;
    }

    eligibleCount += 1;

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

  const delivered = deliveryResults.filter((result) => result.success).length;
  const failed = deliveryResults.length - delivered;

  return {
    notificationsEnabled: true,
    subscribersTotal: subscribers.length,
    eligible: eligibleCount,
    delivered,
    failed,
    skipped: subscribers.length - eligibleCount,
  };
}

export async function publishCodeSubmission(
  client,
  submission,
  {
    logToFile = () => {},
    promoLogToFile = logToFile,
  } = {},
) {
  const importFn = getGameImportFn(submission.game);
  const getPendingFn = getPendingCodesFn(submission.game);
  const materializeLiveRowsFn = getMaterializeLiveRowsFn(submission.game);
  const markSentFn = getMarkCodesSentFn(submission.game);
  const deleteCodesFn = getDeleteCodesFn(submission.game);
  const channelId = getGameChannelId(submission.game);
  const payload = buildCodesPayload(submission.codes.map((code) => code.Code).join('\n'));

  const importedCodes = await importFn(payload, {
    source: submission.source || buildUserSource(submission.submitterUsername || submission.submitterTag || submission.submitterId),
  });
  const submittedCodes = new Set(
    submission.codes
      .map((code) => normalizeCodeValue(code.Code))
      .filter(Boolean),
  );

  const pendingRows = await getPendingFn();
  const matchedRows = pendingRows.filter((row) => (
    submittedCodes.has(normalizeCodeValue(row.code))
  ));

  if (matchedRows.length === 0) {
    return {
      importedCodes,
      matchedRows: [],
      postedRows: [],
    };
  }

  const publishAttemptRows = await prepareRowsForPublishAttempt(matchedRows, submission.game, promoLogToFile);
  let preparedRows;
  try {
    preparedRows = await prepareRowsForPublication(submission.game, publishAttemptRows, promoLogToFile);
  } catch (error) {
    await releaseRowsReservedForPublishing(publishAttemptRows, submission.game);
    throw error;
  }

  const {
    rowsToPost,
    rowNumbersToDelete,
  } = preparedRows;
  const rowsToPostKeys = new Set(rowsToPost.map(buildPublicationRowKey));
  const rowsNotPosted = publishAttemptRows.filter((row) => !rowsToPostKeys.has(buildPublicationRowKey(row)));

  if (rowNumbersToDelete.length > 0) {
    try {
      await deleteCodesFn(rowNumbersToDelete);
    } catch (error) {
      promoLogToFile(`[sheet-sync] Failed to delete invalid ${getGameLabel(submission.game)} code rows: ${error.message}`, 'ERROR');
    }
  }

  await releaseRowsReservedForPublishing(rowsNotPosted, submission.game);

  let postedRows = [];
  if (rowsToPost.length > 0) {
    let materializedRowsToPost;
    try {
      materializedRowsToPost = await materializeLiveRowsFn(rowsToPost);
    } catch (error) {
      await releaseRowsReservedForPublishing(rowsToPost, submission.game);
      throw error;
    }

    postedRows = await publishRowsToTargets(client, materializedRowsToPost, submission.game, channelId, {
      logToFile,
      markSentFn,
      rowsAlreadyReserved: true,
    });
    await autoRedeemPendingCodes({
      gameType: submission.game,
      rows: postedRows,
      logToFile: promoLogToFile,
    });
  }

  return {
    importedCodes,
    matchedRows,
    postedRows,
  };
}

export async function processGameCodes(
  client,
  {
    parseFunc,
    gameType,
    channelId,
    getPendingFn,
    materializeLiveRowsFn,
    markSentFn,
  },
  {
    logToFile = () => {},
    promoLogToFile = logToFile,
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

    const deleteCodesFn = getDeleteCodesFn(gameType);
    const publishAttemptRows = await prepareRowsForPublishAttempt(pendingRows, gameType, promoLogToFile);
    let preparedRows;
    try {
      preparedRows = await prepareRowsForPublication(gameType, publishAttemptRows, promoLogToFile);
    } catch (error) {
      await releaseRowsReservedForPublishing(publishAttemptRows, gameType);
      throw error;
    }

    const {
      rowsToPost,
      rowNumbersToDelete,
      rowNumbersToFinalize,
    } = preparedRows;
    const rowsToPostKeys = new Set(rowsToPost.map(buildPublicationRowKey));
    const rowsNotPosted = publishAttemptRows.filter((row) => !rowsToPostKeys.has(buildPublicationRowKey(row)));

    logToFile(
      `Prepared ${getGameLabel(gameType)} pending rows: total=${pendingRows.length}, candidates=${publishAttemptRows.length}, toPost=${rowsToPost.length}, toDelete=${rowNumbersToDelete.length}, toFinalize=${rowNumbersToFinalize?.length || 0}.`,
    );

    if (rowNumbersToDelete.length > 0) {
      try {
        await deleteCodesFn(rowNumbersToDelete);
      } catch (error) {
        promoLogToFile(`[sheet-sync] Failed to delete invalid ${getGameLabel(gameType)} code rows: ${error.message}`, 'ERROR');
      }
    }

    await releaseRowsReservedForPublishing(rowsNotPosted, gameType);

    if (rowsToPost.length > 0) {
      let materializedRowsToPost;
      try {
        materializedRowsToPost = await materializeLiveRowsFn(rowsToPost);
      } catch (error) {
        await releaseRowsReservedForPublishing(rowsToPost, gameType);
        throw error;
      }

      const postedRows = await publishRowsToTargets(client, materializedRowsToPost, gameType, channelId, {
        logToFile,
        markSentFn,
        rowsAlreadyReserved: true,
      });
      await autoRedeemPendingCodes({
        gameType,
        rows: postedRows,
        logToFile: promoLogToFile,
      });
    }
  } catch (error) {
    logToFile(`Game codes processing error (${gameType}): ${error.message}`, 'ERROR');
  }
}

export async function validateManualSubmissionCodes(game, codes, logToFile = () => {}) {
  const acceptedCodes = [];
  const rejectedCodes = [];

  for (const code of codes) {
    const normalizedCode = normalizeCodeValue(code.Code);
    if (!normalizedCode) {
      rejectedCodes.push({
        code: code.Code,
        classification: 'invalid',
        text: 'Code is empty after normalization.',
      });
      continue;
    }

    try {
      const validation = await validateCodeWithPrimaryAccount(game, normalizedCode, logToFile);
      if (validation.isLive) {
        acceptedCodes.push({
          ...code,
          Code: normalizedCode,
        });
      } else {
        rejectedCodes.push({
          code: normalizedCode,
          classification: validation.classification,
          text: validation.text,
        });
      }
    } catch (error) {
      rejectedCodes.push({
        code: normalizedCode,
        classification: 'error',
        text: error.message,
      });
    }
  }

  return {
    acceptedCodes,
    rejectedCodes,
  };
}
