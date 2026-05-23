let discordClient = null;

export function setDiscordClient(client) {
  discordClient = client || null;
}

export function getDiscordClient() {
  return discordClient;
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
