import { notificationConfig } from './config.js';
import { logToFile } from './logger.js';

let discordClient = null;
const DEFAULT_ERROR_REPORT_CHANNEL_ID = '1507762689173229608';

export function setDiscordClient(client) {
  discordClient = client || null;
}

export function getDiscordClient() {
  return discordClient;
}

function getErrorReportChannelId() {
  return String(notificationConfig.errorReportChannelId || DEFAULT_ERROR_REPORT_CHANNEL_ID).trim() || DEFAULT_ERROR_REPORT_CHANNEL_ID;
}

function chunkText(content, maxLength = 1800) {
  const lines = String(content || '').split('\n');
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

  return chunks.length > 0 ? chunks : [''];
}

export async function sendDirectMessage(userId, content) {
  const normalizedUserId = String(userId || '').trim();
  if (!normalizedUserId || !discordClient) {
    return false;
  }

  const user = await discordClient.users.fetch(normalizedUserId).catch(() => null);
  if (!user) {
    return false;
  }

  await user.send(content);
  return true;
}

export async function sendChannelMessage(channelId, content) {
  const normalizedChannelId = String(channelId || '').trim();
  if (!normalizedChannelId || !discordClient) {
    return false;
  }

  const channel = await discordClient.channels.fetch(normalizedChannelId).catch(() => null);
  if (!channel?.isTextBased?.()) {
    return false;
  }

  const chunks = chunkText(content);
  for (const chunk of chunks) {
    await channel.send(chunk);
  }
  return true;
}

export async function sendErrorReport(message, {
  title = '',
  fileName = 'error-report.txt',
} = {}) {
  const content = [
    title ? `**${title}**` : '',
    String(message || ''),
  ].filter(Boolean).join('\n\n');

  if (!discordClient) {
    return false;
  }

  try {
    const channelId = getErrorReportChannelId();
    const channel = await discordClient.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) {
      await logToFile(`Failed to send error report: channel ${channelId} is not available.`, 'ERROR').catch(() => {});
      return false;
    }

    if (content.length <= 12_000) {
      for (const chunk of chunkText(content)) {
        await channel.send(chunk);
      }
      return true;
    }

    await channel.send({
      content: title ? `**${title}**\n\nFull report attached.` : 'Full report attached.',
      files: [{
        attachment: Buffer.from(content, 'utf8'),
        name: fileName,
      }],
    });
    return true;
  } catch (error) {
    await logToFile(`Failed to send error report: ${error.message}`, 'ERROR').catch(() => {});
    return false;
  }
}
