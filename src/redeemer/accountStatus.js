import { sendDirectMessage, sendErrorReport } from '../discordClient.js';
import { listSubscriberRows } from '../subscribers.js';
import { getRedeemGame } from './constants.js';
import { updateRedeemerAccountStatus } from './accountStore.js';

function normalizeText(value) {
  return String(value || '').replace(/\s+/gu, ' ').trim();
}

function truncateStatus(value, maxLength = 500) {
  const normalized = normalizeText(value);
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 3)}...`
    : normalized;
}

function truncateDetails(value, maxLength = 180) {
  const normalized = normalizeText(value);
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 3)}...`
    : normalized;
}

function getGameLabel(gameKey) {
  try {
    return getRedeemGame(gameKey).label;
  } catch {
    return String(gameKey || '').trim() || 'unknown';
  }
}

function isReconnectRequiredStatus(status) {
  const normalized = normalizeText(status).toLowerCase();
  return normalized === 'not_authenticated'
    || normalized === 'reconnect_required'
    || normalized === 'session_invalid';
}

function getNormalizedStatus(status) {
  return normalizeText(status).toLowerCase();
}

async function isSessionErrorDmEnabled(ownerUserId) {
  const normalizedUserId = String(ownerUserId || '').trim();
  if (!normalizedUserId) {
    return false;
  }

  try {
    const row = (await listSubscriberRows()).find((entry) => String(entry.userId || '').trim() === normalizedUserId);
    return row ? row.sessionErrorDm !== false : true;
  } catch {
    return true;
  }
}

export function buildAccountStatus({
  kind = 'working',
  stage = '',
  retcode = null,
  message = '',
}) {
  if (kind === 'working') {
    return {
      status: 'working',
      details: '',
    };
  }

  const parts = [];
  if (stage) {
    parts.push(`stage=${stage}`);
  }
  if (retcode !== null && retcode !== undefined && retcode !== '') {
    parts.push(`retcode=${retcode}`);
  }
  if (message) {
    parts.push(`error=${truncateDetails(message, 120)}`);
  }

  let status = String(kind || '').trim().toLowerCase() || 'verify_failed';
  if (status === 'not_authenticated') {
    status = 'reconnect_required';
  }

  const details = truncateStatus(parts.join(' '), 200);
  return {
    status,
    details,
  };
}

export async function markRedeemerAccountWorking(accountId, { force = false, currentStatus = '' } = {}) {
  if (!force && isReconnectRequiredStatus(currentStatus)) {
    return false;
  }

  await updateRedeemerAccountStatus(accountId, {
    status: 'working',
    details: '',
  });
  return true;
}

export async function markRedeemerAccountIssue({
  account,
  gameKey,
  kind,
  stage,
  retcode = null,
  message = '',
  notifyOwner = true,
  notifyAdmin = true,
  logToFile = () => {},
}) {
  if (!account?.id) {
    return false;
  }

  const statusPayload = buildAccountStatus({
    kind,
    stage,
    retcode,
    message,
  });
  const previousStatusCode = getNormalizedStatus(account.accountStatus);
  const previousStatus = `${normalizeText(account.accountStatus)}|${normalizeText(account.accountStatusDetails)}`;
  const nextStatus = `${normalizeText(statusPayload.status)}|${normalizeText(statusPayload.details)}`;
  const changed = previousStatus !== nextStatus;

  await updateRedeemerAccountStatus(account.id, statusPayload);
  account.accountStatus = statusPayload.status;
  account.accountStatusDetails = statusPayload.details;

  if (!changed) {
    return false;
  }

  const shouldNotifyReconnect = !isReconnectRequiredStatus(previousStatusCode)
    && isReconnectRequiredStatus(statusPayload.status);

  const ownerUserId = String(account.ownerUserId || '').trim();
  const ownerLines = [
    `Auto-redeem needs reconnect for ${getGameLabel(gameKey)}.`,
    `Account: ${account.id}`,
    `Stage: ${stage || 'unknown'}`,
    `Retcode: ${retcode ?? 'n/a'}`,
    `Error: ${normalizeText(message) || 'unknown error'}`,
    'Please run `/redeem-connect` again to refresh your HoYoverse session.',
  ];

  if (shouldNotifyReconnect && notifyOwner && ownerUserId && await isSessionErrorDmEnabled(ownerUserId)) {
    sendDirectMessage(ownerUserId, ownerLines.join('\n')).catch((error) => {
      logToFile(`Failed to DM redeemer owner ${ownerUserId} for account ${account.id}: ${error.message}`, 'ERROR');
    });
  }

  const adminLines = [
    'Auto-redeem account requires reconnect.',
    `Discord user ID: ${ownerUserId || '(unlinked)'}`,
    `Account key: ${account.id}`,
    `Game: ${getGameLabel(gameKey)}`,
    `Retcode: ${retcode ?? 'n/a'}`,
    `Stage: ${stage || 'unknown'}`,
    `Error: ${normalizeText(message) || 'unknown error'}`,
  ];

  if (shouldNotifyReconnect && notifyAdmin) {
    sendErrorReport(adminLines.join('\n'), {
      title: 'Auto-redeem reconnect required',
      fileName: 'auto-redeem-reconnect.txt',
    }).catch((error) => {
      logToFile(`Failed to send reconnect report for account ${account.id}: ${error.message}`, 'ERROR');
    });
  }

  return true;
}
