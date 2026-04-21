import 'dotenv/config';
import { ApplicationCommandOptionType, REST, Routes } from 'discord.js';

const commands = [
  {
    name: 'code',
    description: 'Publish promo codes and notify subscribers.',
    options: [
      {
        name: 'genshin-impact',
        description: 'Genshin Impact promo codes separated by spaces.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'honkai-star-rail',
        description: 'Honkai: Star Rail promo codes separated by spaces.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'zenless-zone-zero',
        description: 'Zenless Zone Zero promo codes separated by spaces.',
        type: ApplicationCommandOptionType.String,
      },
    ],
  },
  {
    name: 'subscribe',
    description: 'Configure your promo code subscription settings.',
    options: [
      {
        name: 'code_notifications_gi',
        description: 'Enable Genshin Impact promo code notifications.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'code_notifications_hsr',
        description: 'Enable Honkai: Star Rail promo code notifications.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'code_notifications_zzz',
        description: 'Enable Zenless Zone Zero promo code notifications.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'auto_check_in',
        description: 'Enable auto check-in.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'auto_code_redemption',
        description: 'Enable automatic code redemption.',
        type: ApplicationCommandOptionType.Boolean,
      },
    ],
  },
  {
    name: 'redeem-connect',
    description: 'Connect your HoYoverse account for auto-redeem.',
    options: [
      {
        name: 'server',
        description: 'Choose the account server/region.',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Europe', value: 'europe' },
          { name: 'America', value: 'america' },
          { name: 'Asia', value: 'asia' },
          { name: 'TW, HK, MO', value: 'tw_hk_mo' },
        ],
      },
      {
        name: 'genshin',
        description: 'Enable Genshin Impact for this account.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'hsr',
        description: 'Enable Honkai: Star Rail for this account.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'zzz',
        description: 'Enable Zenless Zone Zero for this account.',
        type: ApplicationCommandOptionType.Boolean,
      },
    ],
  },
  {
    name: 'redeem-connect-remote',
    description: 'Connect your HoYoverse account via a remote browser session.',
    options: [
      {
        name: 'server',
        description: 'Choose the account server/region.',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Europe', value: 'europe' },
          { name: 'America', value: 'america' },
          { name: 'Asia', value: 'asia' },
          { name: 'TW, HK, MO', value: 'tw_hk_mo' },
        ],
      },
      {
        name: 'genshin',
        description: 'Enable Genshin Impact for this account.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'hsr',
        description: 'Enable Honkai: Star Rail for this account.',
        type: ApplicationCommandOptionType.Boolean,
      },
      {
        name: 'zzz',
        description: 'Enable Zenless Zone Zero for this account.',
        type: ApplicationCommandOptionType.Boolean,
      },
    ],
  },
  {
    name: 'current_codes',
    description: 'Show currently active promo codes for the selected game.',
    options: [
      {
        name: 'game',
        description: 'Choose the game.',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Genshin Impact', value: 'genshin' },
          { name: 'Honkai: Star Rail', value: 'hsr' },
          { name: 'Zenless Zone Zero', value: 'zzz' },
        ],
      },
      {
        name: 'style',
        description: 'Choose how the codes are displayed.',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'Compact', value: 'compact' },
          { name: 'Cards', value: 'cards' },
        ],
      },
    ],
  },
  {
    name: 'urlconvert',
    description: 'Convert promo codes into direct redemption links.',
    options: [
      {
        name: 'genshin-impact',
        description: 'Genshin Impact promo codes separated by spaces.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'honkai-star-rail',
        description: 'Honkai: Star Rail promo codes separated by spaces.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'zenless-zone-zero',
        description: 'Zenless Zone Zero promo codes separated by spaces.',
        type: ApplicationCommandOptionType.String,
      },
    ],
  },
];

const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

(async () => {
  try {
    console.log('Registering slash commands...');

    await rest.put(
      Routes.applicationGuildCommands(
        process.env.DISCORD_CLIENT_ID,
        process.env.DISCORD_GUILD_ID,
      ),
      { body: commands },
    );

    console.log('Slash commands were registered successfully!');
  } catch (error) {
    console.log(`There was an error: ${error}`);
  }
})();

