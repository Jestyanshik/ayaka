import {
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  SectionBuilder,
  SeparatorBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import { Games } from './consts.js';

const CONTENTS_MAX_LINES = 3;
const CONTENTS_MAX_LINE_LENGTH = 45;

function getGameInfo(game) {
  switch (game) {
    case Games.HSR:
      return {
        title: 'Honkai Star Rail',
        thumbnail: 'https://i.imgur.com/srrMV5d.png',
        shortName: 'hsr',
        giftPath: 'gift',
        accentColor: 0x6C5CE7,
        headerTopPad: 'ㅤㅤㅤ ',
        headerBottomPad: 'ㅤㅤㅤㅤ',
      };
    case Games.Genshin_Impact:
      return {
        title: 'Genshin Impact',
        thumbnail: 'https://i.imgur.com/TUpUb9U.png',
        shortName: 'genshin',
        giftPath: 'gift',
        accentColor: 0x2EC4B6,
        headerTopPad: 'ㅤㅤㅤ  ',
        headerBottomPad: 'ㅤㅤㅤㅤ',
      };
    case Games.ZZZ:
      return {
        title: 'Zenless Zone Zero',
        thumbnail: 'https://i.imgur.com/76pXfM8.png',
        shortName: 'zenless',
        giftPath: 'redemption',
        accentColor: 0xFF7A00,
        headerTopPad: 'ㅤㅤㅤ',
        headerBottomPad: 'ㅤㅤㅤㅤ',
      };
    default:
      throw new Error(`Unsupported game type: ${game}`);
  }
}

function getHeaderContent(gameInfo) {
  return `# ${gameInfo.headerTopPad}${gameInfo.title}${gameInfo.headerTopPad}\n## ${gameInfo.headerBottomPad}Promotional Codesㅤ`;
}

function getCodeUrl(gameInfo, promoCode) {
  return `https://${gameInfo.shortName}.hoyoverse.com/${gameInfo.giftPath}?code=${promoCode}`;
}

function buildHeaderSection(gameInfo) {
  return new SectionBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(getHeaderContent(gameInfo)),
    )
    .setThumbnailAccessory(
      new ThumbnailBuilder({
        media: {
          url: gameInfo.thumbnail,
        },
      }),
    );
}

function buildCodeBlock(promoCodeInfo) {
  return `### ${'```'}${promoCodeInfo.Code}${'```'}`;
}

function wrapContents(description) {
  const normalized = description?.replace(/\s+/gu, ' ').trim() || '';
  const segments = normalized
    .split(/,\s*/u)
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (segments.length === 0) {
    return [];
  }

  const lines = [];
  let currentLine = '';

  for (const segment of segments) {
    const candidate = currentLine ? `${currentLine}, ${segment}` : segment;
    if (candidate.length <= CONTENTS_MAX_LINE_LENGTH) {
      currentLine = candidate;
      continue;
    }

    if (currentLine) {
      lines.push(currentLine);
      if (lines.length >= CONTENTS_MAX_LINES) {
        return lines;
      }
    }

    currentLine = segment;
  }

  if (currentLine && lines.length < CONTENTS_MAX_LINES) {
    lines.push(currentLine);
  }

  return lines.slice(0, CONTENTS_MAX_LINES);
}

function formatContents(description) {
  const lines = wrapContents(description);
  if (lines.length === 0) {
    return '';
  }

  return lines
    .map((line) => `> ${line}`)
    .join('\n');
}

function buildDefaultVariant(promoCodeInfos, gameInfo) {
  return promoCodeInfos.map((promoCodeInfo, index) => {
    const container = new ContainerBuilder().setAccentColor(gameInfo.accentColor);
    const contents = formatContents(promoCodeInfo.Description);

    if (index === 0) {
      container.addSectionComponents(buildHeaderSection(gameInfo));
      container.addSeparatorComponents(new SeparatorBuilder());
    }

    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(buildCodeBlock(promoCodeInfo)),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setLabel('Open link')
            .setURL(getCodeUrl(gameInfo, promoCodeInfo.Code))
            .setStyle(ButtonStyle.Link),
        ),
    );

    if (contents) {
      container.addSeparatorComponents(new SeparatorBuilder());
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`**Contents**\n${contents}`),
      );
    }

    return container.toJSON();
  });
}

function buildStackedVariant(promoCodeInfos, gameInfo) {
  const container = new ContainerBuilder().setAccentColor(gameInfo.accentColor);
  container.addSectionComponents(buildHeaderSection(gameInfo));
  container.addSeparatorComponents(new SeparatorBuilder());

  promoCodeInfos.forEach((promoCodeInfo, index) => {
    const contents = formatContents(promoCodeInfo.Description);

    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(buildCodeBlock(promoCodeInfo)),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setLabel('Open link')
            .setURL(getCodeUrl(gameInfo, promoCodeInfo.Code))
            .setStyle(ButtonStyle.Link),
        ),
    );
    if (contents) {
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`**Contents**\n${contents}`),
      );
    }

    if (index < promoCodeInfos.length - 1) {
      container.addSeparatorComponents(new SeparatorBuilder());
    }
  });

  return [container.toJSON()];
}

function buildShowcaseVariant(promoCodeInfos, gameInfo) {
  return promoCodeInfos.map((promoCodeInfo, index) => {
    const container = new ContainerBuilder().setAccentColor(gameInfo.accentColor);
    const contents = formatContents(promoCodeInfo.Description);

    if (index === 0) {
      container.addSectionComponents(buildHeaderSection(gameInfo));
      container.addSeparatorComponents(new SeparatorBuilder());
    }

    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent('**Promotional Code**'),
    );
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(buildCodeBlock(promoCodeInfo)),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setLabel('Redeem')
            .setURL(getCodeUrl(gameInfo, promoCodeInfo.Code))
            .setStyle(ButtonStyle.Link),
        ),
    );
    container.addSeparatorComponents(new SeparatorBuilder());
    if (contents) {
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`**Contents**\n${contents}`),
      );
    }

    return container.toJSON();
  });
}

function buildCompactVariant(promoCodeInfos, gameInfo) {
  return promoCodeInfos.map((promoCodeInfo, index) => {
    const container = new ContainerBuilder().setAccentColor(gameInfo.accentColor);
    const contents = formatContents(promoCodeInfo.Description);

    if (index === 0) {
      container.addSectionComponents(buildHeaderSection(gameInfo));
      container.addSeparatorComponents(new SeparatorBuilder());
    }

    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(buildCodeBlock(promoCodeInfo)),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setLabel('Claim code')
            .setURL(getCodeUrl(gameInfo, promoCodeInfo.Code))
            .setStyle(ButtonStyle.Link),
        ),
    );
    if (contents) {
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(contents),
      );
    }

    return container.toJSON();
  });
}

export async function EmbedFromCodes(promoCodeInfos, game, variant = 'default') {
  const gameInfo = getGameInfo(game);

  switch (variant) {
    case 'default':
      return { components: buildCompactVariant(promoCodeInfos, gameInfo) };
    case 'legacy':
      return { components: buildDefaultVariant(promoCodeInfos, gameInfo) };
    case 'stacked':
      return { components: buildStackedVariant(promoCodeInfos, gameInfo) };
    case 'showcase':
      return { components: buildShowcaseVariant(promoCodeInfos, gameInfo) };
    case 'compact':
      return { components: buildCompactVariant(promoCodeInfos, gameInfo) };
    default:
      return { components: buildCompactVariant(promoCodeInfos, gameInfo) };
  }
}
