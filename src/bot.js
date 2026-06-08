import 'dotenv/config';
import { Client, IntentsBitField, MessageFlags } from 'discord.js';
import * as CONSTS from './consts.js';
import { adminConfig, botConfig } from './config.js';
import { processGameCodes as processGameCodesJob } from './codePosting.js';
import { handleAdminMessageCommand, runScheduledRedeemerSessionCheck } from './adminCommands.js';
import { dispatchInteractionCommand } from './interactionCommands.js';
import { sendErrorReport } from './discordClient.js';
import { logPromoRedeem, logToFile, logUserAction } from './logger.js';
import { parseCodesFromString, validatePromoCodes } from './promoCodeValidation.js';
import { runParserScript } from './parserRunner.js';
import { startRedditPoster } from './redditParser.js';
import { buildGameJobs } from './gameCatalog.js';
import { setDiscordClient } from './discordClient.js';
import { cleanupExpiredReconnectRequiredAccounts } from './redeemer/accountStore.js';
import {
  revalidateActiveGenshinCodes,
  revalidateActiveHSRCodes,
  revalidateActiveZZZCodes,
} from './redeemer/autoRedeem.js';
import { runDailyAutoCheckIn } from './redeemer/autoCheckIn.js';

const DEFAULT_ADMIN_USER_IDS = ['467396986279034881'];
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAILY_MAINTENANCE_HOUR = 8;
const DAILY_MAINTENANCE_MINUTE = 0;
const DAILY_SESSION_CHECK_HOUR = 3;
const DAILY_SESSION_CHECK_MINUTE = 0;

function shorten(value, maxLength = 300) {
  if (!value) {
    return '';
  }

  return value.length > maxLength
    ? `${value.slice(0, maxLength - 3)}...`
    : value;
}

function getAllowedAdminUserIds() {
  const configured = Array.isArray(adminConfig.allowedUserIds)
    ? adminConfig.allowedUserIds
    : [];
  return configured.length > 0 ? configured : DEFAULT_ADMIN_USER_IDS;
}

function getNextMoscowRun(hour, minute, now = new Date()) {
  const moscowNow = new Date(now.getTime() + MSK_OFFSET_MS);
  const nextRunMoscow = new Date(moscowNow);
  nextRunMoscow.setHours(hour, minute, 0, 0);

  if (nextRunMoscow <= moscowNow) {
    nextRunMoscow.setDate(nextRunMoscow.getDate() + 1);
  }

  return new Date(nextRunMoscow.getTime() - MSK_OFFSET_MS);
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
    this.runDailyLogin = this.runDailyLogin.bind(this);
    this.runDailyCodeRevalidation = this.runDailyCodeRevalidation.bind(this);
    this.runDailyMaintenance = this.runDailyMaintenance.bind(this);
    this.runDailySessionCheck = this.runDailySessionCheck.bind(this);
    this.runReconnectCleanup = this.runReconnectCleanup.bind(this);
    this.scheduleDailyCodeRevalidation = this.scheduleDailyCodeRevalidation.bind(this);
    this.scheduleDailySessionCheck = this.scheduleDailySessionCheck.bind(this);
    this.codeCheckInProgress = false;

    this.client.on('clientReady', async () => {
      try {
        setDiscordClient(this.client);
        this.channel = await this.client.channels.fetch(CONSTS.DISCORD_CHANNEL_ID);
        logToFile('Bot is ready');
      } catch (error) {
        logToFile(`Channel fetch error: ${error.message}`, 'ERROR');
      }

      await this.runReconnectCleanup('startup');
    });

    this.client.on('interactionCreate', this.handleInteractions);
    this.client.on('messageCreate', this.handleMessageCreate);

    startRedditPoster(this.client);
    logToFile('Reddit poster is enabled and will use Reddit OAuth with public fallbacks.').catch(() => {});

    this.client.login(token).catch((error) => {
      logToFile(`Login failed: ${error.message}`, 'ERROR');
    });

    setInterval(this.runCodeCheck, botConfig.codeCheckIntervalMs);
    this.scheduleDailyCodeRevalidation();
    this.scheduleDailySessionCheck();
  }

  async runCodeCheck() {
    if (this.codeCheckInProgress) {
      logToFile('Code check skipped because the previous cycle is still running.');
      return;
    }

    this.codeCheckInProgress = true;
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
      sendErrorReport(`Critical interval error: ${error.stack || error.message}`, {
        title: 'Critical interval error',
        fileName: 'critical-interval-error.txt',
      }).catch(() => {});
    } finally {
      this.codeCheckInProgress = false;
    }
  }

  async processGameCodes({ parseFunc, gameType, channelId, getPendingFn, materializeLiveRowsFn, markSentFn }) {
    return processGameCodesJob(
      this.client,
      {
        parseFunc,
        gameType,
        channelId,
        getPendingFn,
        materializeLiveRowsFn,
        markSentFn,
      },
      {
        logToFile,
        promoLogToFile: logPromoRedeem,
      },
    );
  }

  scheduleDailyCodeRevalidation() {
    const nextRun = getNextMoscowRun(DAILY_MAINTENANCE_HOUR, DAILY_MAINTENANCE_MINUTE);
    const delayMs = Math.max(1_000, nextRun.getTime() - Date.now());
    logToFile(`Scheduled daily maintenance for ${nextRun.toISOString()} (08:00 MSK).`).catch(() => {});

    setTimeout(async () => {
      try {
        await this.runDailyMaintenance();
      } finally {
        this.scheduleDailyCodeRevalidation();
      }
    }, delayMs);
  }

  async runDailyLogin() {
    await runDailyAutoCheckIn(logPromoRedeem);
  }

  async runDailyMaintenance() {
    try {
      logToFile('Starting daily maintenance: auto check-in + promo code revalidation...').catch(() => {});
      await this.runDailyLogin();
    } catch (error) {
      logToFile(`Daily auto check-in failed: ${error.message}`, 'ERROR').catch(() => {});
    }

    await this.runDailyCodeRevalidation();
  }

  scheduleDailySessionCheck() {
    const nextRun = getNextMoscowRun(DAILY_SESSION_CHECK_HOUR, DAILY_SESSION_CHECK_MINUTE);
    const delayMs = Math.max(1_000, nextRun.getTime() - Date.now());
    logToFile(`Scheduled daily session check for ${nextRun.toISOString()} (03:00 MSK).`).catch(() => {});

    setTimeout(async () => {
      try {
        await this.runDailySessionCheck();
      } finally {
        this.scheduleDailySessionCheck();
      }
    }, delayMs);
  }

  async runDailySessionCheck() {
    try {
      logToFile('Starting daily 03:00 MSK cookie/session check...').catch(() => {});
      await runScheduledRedeemerSessionCheck(logToFile);
      await this.runReconnectCleanup('daily-session-check');
      logToFile('Daily 03:00 MSK cookie/session check finished.').catch(() => {});
    } catch (error) {
      logToFile(`Daily 03:00 MSK cookie/session check failed: ${error.message}`, 'ERROR').catch(() => {});
      sendErrorReport(`Daily 03:00 MSK cookie/session check failed: ${error.stack || error.message}`, {
        title: 'Daily session check failure',
        fileName: 'daily-session-check-failure.txt',
      }).catch(() => {});
    }
  }

  async runReconnectCleanup(trigger = 'manual') {
    try {
      const cleanup = await cleanupExpiredReconnectRequiredAccounts({ logToFile });
      logToFile(
        `Reconnect cleanup finished: trigger=${trigger} removed=${cleanup.removedCount} skipped=${cleanup.skippedCount}.`,
      ).catch(() => {});
    } catch (error) {
      logToFile(`Reconnect cleanup failed: trigger=${trigger} error=${error.message}`, 'ERROR').catch(() => {});
    }
  }

  async runDailyCodeRevalidation(targets = ['genshin', 'hsr', 'zzz']) {
    const normalizedTargets = [...new Set(
      (targets || ['genshin', 'hsr', 'zzz'])
        .map((value) => String(value).toLowerCase())
        .filter((value) => ['genshin', 'hsr', 'zzz'].includes(value)),
    )];

    if (normalizedTargets.length === 0) {
      logToFile('Daily promo code revalidation skipped: no valid targets were provided.', 'ERROR');
      return;
    }

    try {
      logToFile(`Starting daily promo code revalidation (12:01 MSK) for: ${normalizedTargets.join(', ')}...`);

      if (normalizedTargets.includes('genshin')) {
        logToFile('Daily Genshin revalidation started. Detailed progress is written to the Promo Redeem log.');
        await revalidateActiveGenshinCodes(logPromoRedeem);
        logToFile('Daily Genshin revalidation finished.');
      }

      if (normalizedTargets.includes('hsr')) {
        logToFile('Daily HSR revalidation started. Detailed progress is written to the Promo Redeem log.');
        await revalidateActiveHSRCodes(logPromoRedeem);
        logToFile('Daily HSR revalidation finished.');
      }

      if (normalizedTargets.includes('zzz')) {
        logToFile('Daily ZZZ revalidation started. Detailed progress is written to the Promo Redeem log.');
        await revalidateActiveZZZCodes(logPromoRedeem);
        logToFile('Daily ZZZ revalidation finished.');
      }

      logToFile(`Daily promo code revalidation finished for: ${normalizedTargets.join(', ')}.`);
    } catch (error) {
      logToFile(`Daily promo code revalidation failed: ${error.message}`, 'ERROR');
      sendErrorReport(`Daily promo code revalidation failed: ${error.stack || error.message}`, {
        title: 'Daily promo code revalidation failure',
        fileName: 'daily-revalidation-failure.txt',
      }).catch(() => {});
    }
  }

  async handleInteractions(interaction) {
    try {
      if (interaction.isButton()) {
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
            flags: MessageFlags.Ephemeral,
          });
          return;
        case 'subscribe':
        case 'code':
        case 'current_codes':
        case 'urlconvert':
        case 'redeem-connect':
          if (await dispatchInteractionCommand({
            interaction,
            client: this.client,
            parseCodesFromString,
            validatePromoCodes,
            logToFile,
            promoLogToFile: logPromoRedeem,
          })) {
            return;
          }
          break;
        default:
          await interaction.reply({
            content: 'Команда распознана, но пока не поддерживается.',
            flags: MessageFlags.Ephemeral,
          });
      }
    } catch (error) {
      const interactionLabel = interaction.commandName || interaction.customId || 'unknown';
      logToFile(`Interaction error in ${interactionLabel}: ${error.message}`, 'ERROR');

      if (interaction.isButton()) {
        return;
      }

      const replyPayload = {
        content: 'Произошла ошибка при обработке команды.',
        flags: MessageFlags.Ephemeral,
      };

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(replyPayload).catch(() => {});
      } else {
        await interaction.reply(replyPayload).catch(() => {});
      }
    }
  }

  async handleMessageCreate(message) {
    if (message.author.bot || !getAllowedAdminUserIds().includes(String(message.author.id || '').trim())) {
      return;
    }

    const lowerContent = message.content.toLowerCase();
    const isAllowedCommand = [
      '!summon',
      '!postpending',
      '!status',
      '!subs',
      '!sheetscheck',
      '!sheet',
      '!dailylogin',
      '!revalidatecodes',
      '!help',
      '!redeemprobe',
      '!redditpreview',
      '!add_valid_account',
      '!notifycodes',
      '!notifyactivecodes',
      '!check-cookies',
      '!check-sessions',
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
      processGameCodes: (job) => this.processGameCodes(job),
      runDailyLogin: () => this.runDailyLogin(),
      runCodeRevalidation: (targets) => this.runDailyCodeRevalidation(targets),
      logToFile,
    });
  }
}
