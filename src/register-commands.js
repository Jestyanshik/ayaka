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
    description: 'Подписаться или отписаться от уведомлений о новых промокодах.',
  },
  {
    name: 'redeem-connect',
    description: 'Connect your HoYoverse account for auto-redeem.',
    options: [
      {
        name: 'account-id',
        description: 'Short alias for this redeem account.',
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: 'game',
        description: 'Choose the game for this redeem session.',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Genshin Impact', value: 'genshin' },
          { name: 'Honkai: Star Rail', value: 'hsr' },
          { name: 'Zenless Zone Zero', value: 'zzz' },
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
  {
    name: 'qwen3tts',
    description: 'Генерация озвучки через Qwen3 TTS.',
    options: [
      {
        name: 'language',
        description: 'Выберите язык озвучки.',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Русский', value: 'ru' },
          { name: 'English', value: 'en' },
          { name: 'Français', value: 'fr' },
        ],
      },
      {
        name: 'voice',
        description: 'Выберите голос для озвучки.',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Cherry / иЉЉж‚¦', value: 'Cherry / иЉЉж‚¦' },
          { name: 'Ethan / ж™Ёз…¦', value: 'Ethan / ж™Ёз…¦' },
          { name: 'Jennifer / и©№е¦®еј—', value: 'Jennifer / и©№е¦®еј—' },
          { name: 'Ryan / з”њиЊ¶', value: 'Ryan / з”њиЊ¶' },
          { name: 'Katerina / еЌЎжЌ·зђіеЁњ', value: 'Katerina / еЌЎжЌ·зђіеЁњ' },
          { name: 'Nofish / дёЌеђѓй±ј', value: 'Nofish / дёЌеђѓй±ј' },
          { name: 'Elias / еўЁи®Іеё€', value: 'Elias / еўЁи®Іеё€' },
          { name: 'Li / еЌ—дє¬-иЂЃжќЋ', value: 'Li / еЌ—дє¬-иЂЃжќЋ' },
          { name: 'Marcus / й™•иҐї-з§¦е·ќ', value: 'Marcus / й™•иҐї-з§¦е·ќ' },
          { name: 'Roy / й—ЅеЌ—-йїжќ°', value: 'Roy / й—ЅеЌ—-йїжќ°' },
          { name: 'Peter / е¤©жґҐ-жќЋеЅјеѕ—', value: 'Peter / е¤©жґҐ-жќЋеЅјеѕ—' },
          { name: 'Eric / е››е·ќ-зЁ‹е·ќ', value: 'Eric / е››е·ќ-зЁ‹е·ќ' },
          { name: 'Rocky / зІ¤иЇ­-йїејє', value: 'Rocky / зІ¤иЇ­-йїејє' },
          { name: 'Kiki / зІ¤иЇ­-йїжё…', value: 'Kiki / зІ¤иЇ­-йїжё…' },
          { name: 'Sunny / е››е·ќ-ж™ґе„ї', value: 'Sunny / е››е·ќ-ж™ґе„ї' },
          { name: 'Jada / дёЉжµ·-йїзЏЌ', value: 'Jada / дёЉжµ·-йїзЏЌ' },
          { name: 'Dylan / еЊ—дє¬-ж™“дёњ', value: 'Dylan / еЊ—дє¬-ж™“дёњ' },
        ],
      },
      {
        name: 'text',
        description: 'Введите текст для озвучки.',
        type: ApplicationCommandOptionType.String,
        required: true,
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
