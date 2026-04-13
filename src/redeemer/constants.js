export const REDEEM_GAMES = {
  genshin: {
    key: 'genshin',
    label: 'Genshin Impact',
    loginUrl: 'https://act.hoyolab.com/ys/event/signin-sea-v3/index.html?act_id=e202102251931481',
    redeemUrl: 'https://genshin.hoyoverse.com/en/gift',
  },
  hsr: {
    key: 'hsr',
    label: 'Honkai: Star Rail',
    loginUrl: 'https://act.hoyolab.com/bbs/event/signin/hkrpg/index.html?act_id=e202303301540311',
    redeemUrl: 'https://hsr.hoyoverse.com/gift',
  },
  zzz: {
    key: 'zzz',
    label: 'Zenless Zone Zero',
    loginUrl: 'https://act.hoyolab.com/bbs/event/signin/zzz/index.html?act_id=e202406031448091',
    redeemUrl: 'https://zenless.hoyoverse.com/redemption',
  },
};

export const REDEEM_GAME_KEYS = Object.keys(REDEEM_GAMES);
export const REDEEM_SERVERS = {
  europe: {
    key: 'europe',
    label: 'Europe',
  },
  america: {
    key: 'america',
    label: 'America',
  },
  asia: {
    key: 'asia',
    label: 'Asia',
  },
  tw_hk_mo: {
    key: 'tw_hk_mo',
    label: 'TW, HK, MO',
  },
};

export function getRedeemGame(gameKey) {
  const normalizedKey = String(gameKey || '').trim().toLowerCase();
  const definition = REDEEM_GAMES[normalizedKey];

  if (!definition) {
    throw new Error(`Unknown redeem game: ${gameKey}`);
  }

  return definition;
}

export function getRedeemServer(serverKey) {
  const normalizedKey = String(serverKey || '').trim().toLowerCase();
  const definition = REDEEM_SERVERS[normalizedKey];

  if (!definition) {
    throw new Error(`Unknown redeem server: ${serverKey}`);
  }

  return definition;
}
