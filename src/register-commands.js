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