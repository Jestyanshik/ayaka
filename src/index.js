import 'dotenv/config'
import { DiscordBot } from './bot.js';
// import {hideConsole} from 'node-hide-console-window'

new DiscordBot(process.env.DISCORD_TOKEN);
// hideConsole();

// const parser = new CodeParser();
// // parser.Run(5000);

