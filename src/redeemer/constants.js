export const REDEEM_GAMES = {
  genshin: {
    key: 'genshin',
    label: 'Genshin Impact',
    redeemUrl: 'https://genshin.hoyoverse.com/en/gift',
  },
  hsr: {
    key: 'hsr',
    label: 'Honkai: Star Rail',
    redeemUrl: 'https://hsr.hoyoverse.com/gift',
  },
  zzz: {
    key: 'zzz',
    label: 'Zenless Zone Zero',
    redeemUrl: 'https://zenless.hoyoverse.com/redemption',
  },
};

export const REDEEM_GAME_KEYS = Object.keys(REDEEM_GAMES);

export function getRedeemGame(gameKey) {
  const normalizedKey = String(gameKey || '').trim().toLowerCase();
  const definition = REDEEM_GAMES[normalizedKey];

  if (!definition) {
    throw new Error(`Unknown redeem game: ${gameKey}`);
  }

  return definition;
}
