import 'dotenv/config';
import { REST, Routes, ApplicationCommandOptionType } from 'discord.js';

const commands = [
  {
    name: 'code',
    description: 'Converts code into a URL link.',
    options: [
      {
        name: 'genshin-impact',
        description: 'Converts Genshin Impact code into a URL link.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'honkai-star-rail',
        description: 'Converts Honkai Star Rail code into a URL link.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'zenless-zone-zero',
        description: 'Converts Zenless Zone Zero code into a URL link.',
        type: ApplicationCommandOptionType.String,
      },
    ],
  },
  {
    name: 'subscribe',
    description: 'Подписаться/отписаться от рассылки промо-кодов',
  }, 
  
  {
    name: 'urlconvert',
    description: 'Converts code into a URL link.',
    options: [
      {
        name: 'genshin-impact',
        description: 'Converts Genshin Impact code into a URL link.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'honkai-star-rail',
        description: 'Converts Honkai Star Rail code into a URL link.',
        type: ApplicationCommandOptionType.String,
      },
      {
        name: 'zenless-zone-zero',
        description: 'Converts Zenless Zone Zero code into a URL link.',
        type: ApplicationCommandOptionType.String,
      },
    ],
  },
  {
    name: 'qwen3tts',
    description: 'Генерация озвучки через Qwen3 TTS',
    options: [
      {
        name: 'language',
        description: 'Выберите язык озвучки',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Русский', value: 'Russian / 俄语' },
          { name: 'English', value: 'English / 英语' },
          { name: 'Français', value: 'French / 法语' },
        ],
      },
      {
        name: 'voice',
        description: 'Выберите голос для озвучки',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Cherry / 芊悦', value: 'Cherry / 芊悦' },
          { name: 'Ethan / 晨煦', value: 'Ethan / 晨煦' },
          { name: 'Jennifer / 詹妮弗', value: 'Jennifer / 詹妮弗' },
          { name: 'Ryan / 甜茶', value: 'Ryan / 甜茶' },
          { name: 'Katerina / 卡捷琳娜', value: 'Katerina / 卡捷琳娜' },
          { name: 'Nofish / 不吃鱼', value: 'Nofish / 不吃鱼' },
          { name: 'Elias / 墨讲师', value: 'Elias / 墨讲师' },
          { name: 'Li / 南京-老李', value: 'Li / 南京-老李' },
          { name: 'Marcus / 陕西-秦川', value: 'Marcus / 陕西-秦川' },
          { name: 'Roy / 闽南-阿杰', value: 'Roy / 闽南-阿杰' },
          { name: 'Peter / 天津-李彼得', value: 'Peter / 天津-李彼得' },
          { name: 'Eric / 四川-程川', value: 'Eric / 四川-程川' },
          { name: 'Rocky / 粤语-阿强', value: 'Rocky / 粤语-阿强' },
          { name: 'Kiki / 粤语-阿清', value: 'Kiki / 粤语-阿清' },
          { name: 'Sunny / 四川-晴儿', value: 'Sunny / 四川-晴儿' },
          { name: 'Jada / 上海-阿珍', value: 'Jada / 上海-阿珍' },
          { name: 'Dylan / 北京-晓东', value: 'Dylan / 北京-晓东' },
        ],
      },
      {
        name: 'text',
        description: 'Введите текст для озвучки',
        type: ApplicationCommandOptionType.String,
        required: true,
      },
    ],
  }
];

const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

(async () => {
  try {
    console.log('Registering slash commands...');

    await rest.put(
      Routes.applicationGuildCommands(
        process.env.DISCORD_CLIENT_ID,
        process.env.DISCORD_GUILD_ID
      ),
      { body: commands }
    );

    console.log('Slash commands were registered successfully!');
  } catch (error) {
    console.log(`There was an error: ${error}`);
  }
})();