import * as CONSTS from './consts.js';
import {
  GetPendingCodeInfosGI,
  GetPendingCodeInfosHSR,
  GetPendingCodeInfosZZZ,
  ImportCodeGI,
  ImportCodeHSR,
  ImportCodeZZZ,
  MarkCodesSentGI,
  MarkCodesSentHSR,
  MarkCodesSentZZZ,
  MaterializeLiveCodeRowsGI,
  MaterializeLiveCodeRowsHSR,
  MaterializeLiveCodeRowsZZZ,
} from './database.js';

const GAME_DEFINITIONS = [
  {
    game: CONSTS.Games.Genshin_Impact,
    label: 'Genshin Impact',
    channelId: CONSTS.Genshin_Impact_CHANNEL_ID,
    importFn: ImportCodeGI,
    getPendingFn: GetPendingCodeInfosGI,
    materializeLiveRowsFn: MaterializeLiveCodeRowsGI,
    markSentFn: MarkCodesSentGI,
    commandAliases: ['genshin', 'gi'],
    placeholder: new CONSTS.PromoCodeInfo(
      'PLACEHOLDERGI',
      '60 Primogems, 5 Adventurer\'s Experience, 10 Mystic Enhancement Ore',
    ),
  },
  {
    game: CONSTS.Games.HSR,
    label: 'Honkai: Star Rail',
    channelId: CONSTS.HSR_CHANNEL_ID,
    importFn: ImportCodeHSR,
    getPendingFn: GetPendingCodeInfosHSR,
    materializeLiveRowsFn: MaterializeLiveCodeRowsHSR,
    markSentFn: MarkCodesSentHSR,
    commandAliases: ['hsr', 'starrail'],
    placeholder: new CONSTS.PromoCodeInfo(
      'PLACEHOLDERHSR',
      '100 Stellar Jade, 2 Traveler\'s Guide, 1 Fuel, 10000 Credit',
    ),
  },
  {
    game: CONSTS.Games.ZZZ,
    label: 'Zenless Zone Zero',
    channelId: CONSTS.ZZZ_CHANNEL_ID,
    importFn: ImportCodeZZZ,
    getPendingFn: GetPendingCodeInfosZZZ,
    materializeLiveRowsFn: MaterializeLiveCodeRowsZZZ,
    markSentFn: MarkCodesSentZZZ,
    commandAliases: ['zzz', 'zenless'],
    placeholder: new CONSTS.PromoCodeInfo(
      'PLACEHOLDERZZZ',
      '50 Polychrome, 2 Official Investigator Log, 3 W-Engine Power Supply',
    ),
  },
];

export function getAllGameDefinitions() {
  return GAME_DEFINITIONS;
}

export function getGameDefinition(game) {
  const definition = GAME_DEFINITIONS.find((item) => item.game === game);
  if (!definition) {
    throw new Error(`Unknown game type: ${game}`);
  }

  return definition;
}

export function getGameLabel(game) {
  return getGameDefinition(game).label;
}

export function getGameByAlias(alias) {
  const normalizedAlias = alias.trim().toLowerCase();
  return GAME_DEFINITIONS.find((item) => item.commandAliases.includes(normalizedAlias))?.game;
}

export function buildGameJobs(parserPayloadsByGame = new Map()) {
  return GAME_DEFINITIONS.map((definition) => ({
    label: definition.commandAliases[0],
    parseFunc: parserPayloadsByGame.has(definition.game)
      ? () => definition.importFn(parserPayloadsByGame.get(definition.game), { source: 'parser' })
      : null,
    gameType: definition.game,
    channelId: definition.channelId,
    getPendingFn: definition.getPendingFn,
    materializeLiveRowsFn: definition.materializeLiveRowsFn,
    markSentFn: definition.markSentFn,
  }));
}
