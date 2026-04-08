import 'dotenv/config';
import { Client, IntentsBitField } from 'discord.js';
import * as CONSTS from './consts.js';
import { botConfig } from './config.js';
import { processGameCodes as processGameCodesJob } from './codePosting.js';
import {
  cleanupModerationChannel as cleanupModerationChannelJob,
  handleModerationButton as handleModerationButtonJob,
  loadPendingModeration as loadPendingModerationStore,
  persistPendingModeration as persistPendingModerationStore,
} from './moderation.js';
import { handleAdminMessageCommand } from './adminCommands.js';
import { dispatchInteractionCommand } from './interactionCommands.js';
import { logToFile, logUserAction } from './logger.js';
import { parseCodesFromString, validatePromoCodes } from './promoCodeValidation.js';
import { runParserScript } from './parserRunner.js';
import { buildGameJobs } from './gameCatalog.js';

const MODERATOR_USER_ID = '467396986279034881';
const MODERATION_CUSTOM_ID_PREFIX = 'codemod';

function shorten(value, maxLength = 300) {
  if (!value) {
    return '';
  }

  return value.length > maxLength
    ? `${value.slice(0, maxLength - 3)}...`
    : value;
}

export class DiscordBot {
  constructor(token) {
    this.client = new Client({
      intents: [
        IntentsBitField.Flags.Guilds,
        IntentsBitField.Flags.GuildMembers,
        IntentsBitField.Flags.GuildMessages,
        IntentsBitField.Flags.MessageContent,
      ],
    });

    this.handleInteractions = this.handleInteractions.bind(this);
    this.handleMessageCreate = this.handleMessageCreate.bind(this);
    this.runCodeCheck = this.runCodeCheck.bind(this);
    this.cleanupModerationChannel = this.cleanupModerationChannel.bind(this);
    this.pendingModeration = new Map();

    this.client.on('ready', async () => {
      try {
        await this.loadPendingModeration();
        this.channel = await this.client.channels.fetch(CONSTS.DISCORD_CHANNEL_ID);
        logToFile('Bot is ready');
      } catch (error) {
        logToFile(`Channel fetch error: ${error.message}`, 'ERROR');
      }
    });

    this.client.on('interactionCreate', this.handleInteractions);
    this.client.on('messageCreate', this.handleMessageCreate);
    this.client.login(token).catch((error) => {
      logToFile(`Login failed: ${error.message}`, 'ERROR');
    });

    setInterval(this.runCodeCheck, botConfig.codeCheckIntervalMs);
    setInterval(this.cleanupModerationChannel, botConfig.moderationCleanupIntervalMs);
  }

  async runCodeCheck() {
    try {
      logToFile('Starting code check...');
      const parserPayload = await runParserScript();
      logToFile(`Parser executed successfully via ${parserPayload.runner}`);

      const gameJobs = buildGameJobs(new Map([
        [CONSTS.Games.Genshin_Impact, parserPayload.genshin],
        [CONSTS.Games.HSR, parserPayload.hsr],
        [CONSTS.Games.ZZZ, parserPayload.zzz],
      ]));

      await Promise.all(gameJobs.map((job) => this.processGameCodes(job)));
    } catch (error) {
      logToFile(`Critical interval error: ${error.message}`, 'ERROR');
    }
  }

  async processGameCodes({ parseFunc, gameType, channelId, getPendingFn, markSentFn }) {
    return processGameCodesJob(
      this.client,
      {
        parseFunc,
        gameType,
        channelId,
        getPendingFn,
        markSentFn,
      },
      { logToFile },
    );
  }

  async handleInteractions(interaction) {
    try {
      if (interaction.isButton()) {
        await this.handleModerationButton(interaction);
        return;
      }

      if (!interaction.isChatInputCommand()) {
        return;
      }

      logUserAction({
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        source: 'slash',
        action: interaction.commandName,
        target: interaction.channelId,
      }).catch(() => {});

      switch (interaction.commandName) {
        case 'daily':
          await interaction.reply({
            content: 'Ежедневная рассылка сейчас объединена с подпиской на новые коды.',
            ephemeral: true,
          });
          return;
        case 'subscribe':
        case 'code':
        case 'qwen3tts':
        case 'urlconvert':
          if (await dispatchInteractionCommand({
            interaction,
            client: this.client,
            pendingModeration: this.pendingModeration,
            parseCodesFromString,
            validatePromoCodes,
            moderationCustomIdPrefix: MODERATION_CUSTOM_ID_PREFIX,
            logToFile,
          })) {
            return;
          }
          break;
        default:
          await interaction.reply({
            content: 'Команда распознана, но пока не поддерживается.',
            ephemeral: true,
          });
      }
    } catch (error) {
      logToFile(`Interaction error in ${interaction.commandName}: ${error.message}`, 'ERROR');

      const replyPayload = {
        content: 'Произошла ошибка при обработке команды.',
        ephemeral: true,
      };

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(replyPayload).catch(() => {});
      } else {
        await interaction.reply(replyPayload).catch(() => {});
      }
    }
  }

  async handleMessageCreate(message) {
    if (message.author.bot || message.author.id !== MODERATOR_USER_ID) {
      return;
    }

    const lowerContent = message.content.toLowerCase();
    const isAllowedCommand = [
      '!summon',
      '!summon1',
      '!summon2',
      '!summon3',
      '!postpending',
      '!status',
      '!subs',
      '!sheetscheck',
      '!help',
    ].some((command) => lowerContent.startsWith(command));

    if (!isAllowedCommand) {
      return;
    }

    logUserAction({
      userId: message.author.id,
      userTag: message.author.tag,
      source: 'text',
      action: lowerContent.split(/\s+/u)[0],
      target: message.channelId,
      details: shorten(message.content),
    }).catch(() => {});

    await handleAdminMessageCommand({
      message,
      client: this.client,
      pendingModerationSize: this.pendingModeration.size,
      processGameCodes: (job) => this.processGameCodes(job),
      logToFile,
    });
  }

  async handleModerationButton(interaction) {
    logUserAction({
      userId: interaction.user.id,
      userTag: interaction.user.tag,
      source: 'button',
      action: interaction.customId,
      target: interaction.channelId,
    }).catch(() => {});

    return handleModerationButtonJob({
      interaction,
      client: this.client,
      pendingModeration: this.pendingModeration,
      moderationCustomIdPrefix: MODERATION_CUSTOM_ID_PREFIX,
      moderatorUserId: MODERATOR_USER_ID,
      logToFile,
    });
  }

  async cleanupModerationChannel() {
    return cleanupModerationChannelJob({
      client: this.client,
      pendingModeration: this.pendingModeration,
      logToFile,
    });
  }

  async loadPendingModeration() {
    return loadPendingModerationStore({
      pendingModeration: this.pendingModeration,
      logToFile,
    });
  }

  async persistPendingModeration() {
    return persistPendingModerationStore({
      pendingModeration: this.pendingModeration,
    });
  }
}
