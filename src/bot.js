import { Client, IntentsBitField } from 'discord.js';
import { EmbedFromCodes } from './embedcreater.js';
import * as CONSTS from './consts.js';
import {parseGI, parseHSR, parseZZZ} from './code_parser.js'
import {execFile} from 'node:child_process'

export class DiscordBot {
    /** @param {string} token - bot token */
    constructor(token) {
        this.client = new Client({
            intents: [
                IntentsBitField.Flags.Guilds,
                IntentsBitField.Flags.GuildMembers,
                IntentsBitField.Flags.GuildMessages,
                IntentsBitField.Flags.MessageContent,
            ]
        });
        this.client.login(token);
        this.client.on('ready', async (_) => {
            this.channel = await this.client.channels.fetch(CONSTS.DISCORD_CHANNEL_ID);
            console.log('Bot is ready');
        });
        this.client.on('interactionCreate', this.HandleInteractions);

        setInterval(async () => {
            execFile('py', ['src/code_parser.py'], (error, stdout, stderr) => {
              })            
            let codepostGI = await parseGI()
            let codesGI = []
            for (let code of codepostGI){
                codesGI.push(new CONSTS.PromoCodeInfo(code, ''))
            }
            if(codepostGI.length > 0){
                let embed = await EmbedFromCodes(codesGI, CONSTS.Games.Genshin_Impact)
                console.log(embed)
                const channel = this.client.channels.cache.get('1085265161117519933');
                console.log(embed)
                channel.send({embeds: [embed]});
            }

            let codepostHSR = await parseHSR()
            let codesHSR = []
            for (let code of codepostHSR){
                codesHSR.push(new CONSTS.PromoCodeInfo(code, ''))
            }
            if(codepostHSR.length > 0){
                let embed = await EmbedFromCodes(codesHSR, CONSTS.Games.HSR)
                console.log(embed)
                const channel = this.client.channels.cache.get('1103716492954046574');
                console.log(embed)
                channel.send({embeds: [embed]});
            }      

            let codepostZZZ = await parseZZZ()
            let codesZZZ = []
            for (let code of codepostZZZ){
                codesZZZ.push(new CONSTS.PromoCodeInfo(code, ''))
            }
            if(codepostZZZ.length > 0){
                let embed = await EmbedFromCodes(codesZZZ, CONSTS.Games.ZZZ)
                console.log(embed)
                const channel = this.client.channels.cache.get('1257736804904337448');
                console.log(embed)
                channel.send({embeds: [embed]});
            }      
        }, 60*60*1000);
        //this.parser.Run(5000); 
    }
    async HandleInteractions(interaction) {
        if (!interaction.isChatInputCommand()) return;
        if (interaction.commandName === 'daily') {
            interaction.reply('Вы успешно подписались на ежедневную рассылку!')
        }

        if (interaction.commandName === 'code') {
            const gicode = interaction.options.get('genshin-impact');
            const hsrcode = interaction.options.get('honkai-star-rail');
            const zzzcode = interaction.options.get('zenless-zone-zero');
            const CodesFromString = (Codes) => {
                let res = [];
                for (let code of Codes.split(' ', CONSTS.EMBED_LIMIT)) {
                    if (code.length >= 25 || code == ''){
                        continue
                    }
                    res.push(new CONSTS.PromoCodeInfo(code, ''));
                }
                console.log(res)
                return res;
            };

            const reply_embeds = [];
            if(gicode != null && gicode.value.length < 200) {
                const Codes = CodesFromString(gicode.value);
                if(Codes != ''){
                    const result = await EmbedFromCodes(Codes, CONSTS.Games.Genshin_Impact)
                    reply_embeds.push(result);
                }
            }
            if(hsrcode != null && hsrcode.value.length < 200) {
                const Codes = CodesFromString(hsrcode.value);
                if(Codes != ''){
                    const result = await EmbedFromCodes(Codes, CONSTS.Games.HSR)
                    reply_embeds.push(result);
                }
            }
            if(zzzcode != null && zzzcode.value.length < 200) {
                const Codes = CodesFromString(zzzcode.value);
                if(Codes != ''){
                    const result = await EmbedFromCodes(Codes, CONSTS.Games.ZZZ)
                    reply_embeds.push(result);
                }
            }
            if((gicode == null) && (hsrcode == null) && (zzzcode == null)) {
                interaction.reply({ content: 'Choose an option', ephemeral: true })
                return
            }
            if(reply_embeds.length > 0){
                interaction.reply({embeds: reply_embeds})
            }
            else{
                interaction.reply({ content: 'Invalid value. Code must not exceed 25 characters', ephemeral: true })
                return
            }
        };

        if (interaction.commandName === 'urlconvert') {
            const gicode = interaction.options.get('genshin-impact');
            const hsrcode = interaction.options.get('honkai-star-rail');
            const zzzcode = interaction.options.get('zenless-zone-zero');
            const CodesToURL = (Codes, game) => {
                let res = []
                for (let code of Codes.split(' ')) {
                    if (code == ''){
                        continue
                    }
                    res.push("<" + game + code + ">");
                }
                return res;
            }
            let reply = []
            if(gicode != null) {
                const game = "https://genshin.hoyoverse.com/ru/gift?code="
                const Codes = CodesToURL(gicode.value, game);
                reply.push(Codes)
            }
            if(hsrcode != null) {
                const game = "https://hsr.hoyoverse.com/gift?code="
                const Codes = CodesToURL(hsrcode.value, game);
                reply.push(Codes)
            }
            if(zzzcode != null) {
                const game = "https://zenless.hoyoverse.com/redemption?code="
                const Codes = CodesToURL(zzzcode.value, game);
                reply.push(Codes)
            }
            const content = reply.toLocaleString().replaceAll(',', '\n')
            console.log(content.length)
            if(content.length > 1999){
                interaction.reply({ content: 'Large Text Size', ephemeral: true })
                return
            }
            if((gicode == null) && (hsrcode == null) && (zzzcode == null)) {
                interaction.reply({ content: 'Choose an option', ephemeral: true })
                return
            }
            interaction.reply({ content: content, ephemeral: true })
            
            
    //             const result = await EmbedFromCodes(Codes, CONSTS.Games.Genshin_Impact)
    //             reply_embeds.push(result);
    //         }
    //         if(hsrcode != null) {
    //             const Codes = CodesFromString(hsrcode.value);
    //             const result = await EmbedFromCodes(Codes, CONSTS.Games.HSR)
    //             reply_embeds.push(result)
    //         }
    //         if(zzzcode != null) {
    //             const Codes = CodesFromString(zzzcode.value);
    //             const result = await EmbedFromCodes(Codes, CONSTS.Games.ZZZ)
    //             reply_embeds.push(result)
    //         }
    //         if((gicode == null) && (hsrcode == null) && (zzzcode == null)) {
    //             interaction.reply({ content: 'Choose an option', ephemeral: true })
    //             return
    //         }

    }
        

    /** 
     * @param {Array<PromoCodeInfo>} Codes
     * @param {DiscordBot} self
    */
    }
    async HandleParsedCodes(Codes, self) {
        if (!self.channel) {
            return;
        }
        let embed = await EmbedFromCodes(Codes, CONSTS.Games.Genshin_Impact)
        self.channel.send({ embeds: [embed] });
    }

    /** @param {Channel} channel - channel to send parsed codes to */
    channel;
    client;
    /** @param {CodeParser} parser */
    parser;
}