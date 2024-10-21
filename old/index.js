import createclient from './intents.js'
import pkg from 'imgur';
const { ImgurClient } = pkg;
import { EmbedCreator, Games, CASE } from './embedcreater.js'
import { EmbedBuilder } from 'discord.js';
import 'dotenv/config'
import {isuploadimage} from './functions.js';
import CodeParser from './code_parser.js';
import { GenshinImpact, LanguageEnum } from 'hoyoapi'

const client = createclient(); // message type class
const parser = new CodeParser();
const time = new Date();

parser.Run(30 * 60 * 1000);

client.on('ready', (bot) => {
    console.log("The bot is ready");
    console.log(("">=0))
}); 

client.on('messageCreate', async (msg) => {
    try {
        if((isuploadimage(msg)))
            UploadImage(msg);
    } catch (error) {
        console.log(time.toLocaleDateString(), time.toLocaleTimeString(), error)
    }
});

client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === 'code') {
        const gicode = interaction.options.get('genshin-impact');
        const hsrcode = interaction.options.get('honkai-star-rail');
        const reply_embeds = [];

        if(gicode != null){
            const result = await EmbedCreator(gicode, Games.Genshin_Impact, CASE.Command)
            reply_embeds.push(result);
        }
        if(hsrcode != null){
            const result = await EmbedCreator(hsrcode, Games.HSR, CASE.Command)
            reply_embeds.push(result)
        }
        if((gicode == null) && (hsrcode == null)){
            interaction.reply({ content: 'Choose an option', ephemeral: true })
            return
        }
        interaction.reply({embeds: reply_embeds})
    }
//     if(interaction.commandName === 'daily'){
//         // const genshin = new GenshinImpact({
//         //   cookie: 'v2_CAISDGM5b3FhcTNzM2d1OBokZGJmOTA2ODctZTBkMy00OGQ0LWE1YjItZDFjMGI1NzdhZWU5IKjDurEGKPStttUHMJDY7oIBQgtiYnNfb3ZlcnNlYQ' | '274443280' | 'v2_CAQSDGM5b3FhcTNzM2d1OBokZGJmOTA2ODctZTBkMy00OGQ0LWE1YjItZDFjMGI1NzdhZWU5IKjDurEGKKbUltEFMJDY7oIBQgtiYnNfb3ZlcnNlYQ', // Required. Cookie can be string or object, see the api refeence below
//         //   lang: LanguageEnum.ENGLISH, // optional
//         //   uid: 751421635, // Several modules will require UID, which if not filled in will throw an error.
//         // })
//         // const claim = await genshin.daily.claim()
//         // console.log(claim)
//         // interaction.reply(claim)
//         const token = "ltoken_v2=v2_CAISDGM5b3FhcTNzM2d1OBokZGJmOTA2ODctZTBkMy00OGQ0LWE1YjItZDFjMGI1NzdhZWU5IKjDurEGKPStttUHMJDY7oIBQgtiYnNfb3ZlcnNlYQ; ltuid_v2=274443280;"
//         const signurl_gs = "https://sg-hk4e-api.hoyolab.com/event/sol/sign?lang=en-us&act_id=e202102251931481"
//         // let response = "";
//         // let hoyolabResponse_gs = await fetch(signurl_gs,options);
//         // console.log(hoyolabResponse_gs.message)
//         // response += "\n" + JSON.parse(hoyolabResponse_gs).message;
        
//         const header = {
//             Cookie: token,
//             'Accept': 'application/json, text/plain, */*',
//             'Accept-Encoding': 'gzip, deflate, br',
//             'Connection': 'keep-alive',
//             'x-rpc-app_version': '2.34.1',
//             'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
//             'x-rpc-client_type': '4',
//             'Referer': 'https://act.hoyolab.com/',
//             'Origin': 'https://act.hoyolab.com'
//           };
//         const options = {
//         method: 'POST',
//         headers: header,
//         muteHttpExceptions: true,
//         };
//         const hoyolabresponse = await fetch(signurl_gs, { options})
//         console.log(hoyolabresponse)
//         let response = JSON.parse(hoyolabresponse)
//         interaction.reply(response)
//     }
  });
  
  client.login(process.env.DISCORD_TOKEN);


//     }); https://gamerant.com/genshin-impact-redeem-code-livestream-codes-free-primogem-redemption/

var apiURL = 'https://api.imgur.com/3/image';

// const iclient = new ImgurClient({
//     accessToken: process.env.IMGUR_ACCESS_TOKEN,
//     clientId: process.env.IMGUR_CLIENT_ID,  
//     clientSecret: process.env.IMGUR_CLIENT_SECRET,
//     refreshToken: process.env.IMGUR_REFRESH_TOKEN
// })

function UploadImage(msg) { // добавить ссылки
    if (msg.attachments.size > 0) {
        for(let attachment of msg.attachments) {
            console.log(attachment[1].proxyURL)
            iclient.upload({
                image: attachment[1].proxyURL,
                type: 'stream',
            }).then((response) => {
                if (response.status == 200) {
                    console.log(response.data.link)                    
                    msg.reply("<" + response.data.link + ">")  
                }
                else msg.reply('Imgur error: ' + response.data)
            });  
        }
    }
    else msg.reply('no pictures attached')
}

client.login(process.env.DISCORD_TOKEN);    