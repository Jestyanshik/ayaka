import {Client, IntentsBitField} from 'discord.js';


export default function createclient(){
    const client = new Client({
        intents: [
              IntentsBitField.Flags.Guilds,
              IntentsBitField.Flags.GuildMembers,
              IntentsBitField.Flags.GuildMessages,
              IntentsBitField.Flags.MessageContent,
         ]
     })
     return client
}