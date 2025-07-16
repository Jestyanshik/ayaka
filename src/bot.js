import { Client, IntentsBitField } from 'discord.js';
import { EmbedFromCodes } from './embedcreater.js';
import * as CONSTS from './consts.js';
import {parseGI, parseHSR, parseZZZ} from './code_parser.js'
import {execFile} from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'fs';



const logToFile = (message, level = 'INFO') => {
    const logEntry = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    appendFileSync('bot.log', logEntry);
    if (level === 'ERROR') console.error(logEntry.trim());
    else console.log(logEntry.trim());
};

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
        
        this.client.login(token).catch(error => {
            logToFile(`Login failed: ${error.message}`, 'ERROR');
        });

        this.client.on('ready', async () => {
            try {
                this.channel = await this.client.channels.fetch(CONSTS.DISCORD_CHANNEL_ID);
                logToFile('Bot is ready');
            } catch (error) {
                logToFile(`Channel fetch error: ${error.message}`, 'ERROR');
            }
        });

        this.client.on('interactionCreate', this.HandleInteractions);

        setInterval(async () => {
            try {
                logToFile('Starting code check...');
                
                // Проверка существования Python скрипта
                if (!existsSync('src/code_parser.pyw')) {
                    logToFile('Python script not found at: src/code_parser.pyw', 'ERROR');
                    return;
                }

                execFile('pythonw', ['src/code_parser.pyw'], (error, stdout, stderr) => {
                    if (error) {
                        logToFile(`Parser execution failed: ${error.message}\nstdout: ${stdout?.toString()}\nstderr: ${stderr?.toString()}`, 'ERROR');
                    } else {
                        logToFile('Parser executed successfully');
                    }
                });
        
                // Обработка подписчиков
                let subscribers = [];
                try {
                    subscribers = readFileSync('subscribers.txt', 'utf8')
                        .split('\n')
                        .filter(id => id.trim());
                    logToFile(`Loaded ${subscribers.length} subscribers`);
                } catch (error) {
                    if (error.code === 'ENOENT') {
                        writeFileSync('subscribers.txt', '', 'utf8');
                        logToFile('Created new subscribers file');
                    } else {
                        logToFile(`Error reading subscribers: ${error.message}`, 'ERROR');
                    }
                }
        
                // Функция отправки сообщений
                const sendMessage = async (channelOrUser, content) => {
                    try {
                        await channelOrUser.send(content);
                        return true;
                    } catch (error) {
                        logToFile(`Message send error: ${error.message}`, 'ERROR');
                        return false;
                    }
                };
        
        
                // Обработка кодов игры
                const processGameCodes = async (parseFunc, gameType, channelId) => {
                    try {
                        const codepost = await parseFunc();
                        if (codepost.length === 0) return;
        
                        const codes = codepost.map(code => new CONSTS.PromoCodeInfo(code, ''));
                        const embed = await EmbedFromCodes(codes, gameType);
                        
                        // Отправка в канал
                        const channel = this.client.channels.cache.get(channelId);
                        if (channel) {
                            await sendMessage(channel, { embeds: [embed] });
                        }
        
                        // Отправка подписчикам с задержкой
                        for (const userId of subscribers) {
                            try {
                                const user = await this.client.users.fetch(userId);
                                await sendMessage(user, { embeds: [embed] });
                                await new Promise(resolve => setTimeout(resolve, 1000));
                            } catch (error) {
                                logToFile(`Failed to send to user ${userId}: ${error.message}`, 'ERROR');
                            }
                        }
                    } catch (error) {
                        logToFile(`Game codes processing error (${gameType}): ${error.message}`, 'ERROR');
                    }
                };
        
                // Параллельная обработка всех игр
                await Promise.all([
                    processGameCodes(parseGI, CONSTS.Games.Genshin_Impact, '1085265161117519933'),
                    processGameCodes(parseHSR, CONSTS.Games.HSR, '1103716492954046574'),
                    processGameCodes(parseZZZ, CONSTS.Games.ZZZ, '1257736804904337448')
                ]);
        
            } catch (error) {
                logToFile(`Critical interval error: ${error.message}`, 'ERROR');
            }
        }, 1000000);
    }
    async HandleInteractions(interaction) {
        if (!interaction.isChatInputCommand()) return;
        
        if (interaction.commandName === 'daily') {
            logToFile(`Processing daily command for ${interaction.user.tag}`);
            interaction.reply('Вы успешно подписались на ежедневную рассылку!')
        }

        if (interaction.commandName === 'subscribe') {
            logToFile(`Processing subscribe command for ${interaction.user.tag}`);
            try {
                const userId = interaction.user.id;
                let subscribers = [];
                
                try {
                    subscribers = readFileSync('subscribers.txt', 'utf8')
                        .split('\n')
                        .filter(id => id.trim());
                } catch {
                    writeFileSync('subscribers.txt', '', 'utf8');
                }

                const isSubscribed = subscribers.includes(userId);
                
                if (isSubscribed) {
                    subscribers = subscribers.filter(id => id !== userId);
                    await interaction.reply({ 
                        content: '❌ Вы отписались от уведомлений о новых кодах', 
                        ephemeral: true 
                    });
                } else {
                    subscribers.push(userId);
                    await interaction.reply({ 
                        content: '✅ Вы подписались на уведомления о новых кодах!', 
                        ephemeral: true 
                    });
                }
                
                writeFileSync('subscribers.txt', subscribers.join('\n'), 'utf8');
                
            } catch (error) {
                console.error('Ошибка в команде subscribe:', error);
                await interaction.reply({ 
                    content: '⚠️ Произошла ошибка при обработке подписки', 
                    ephemeral: true 
                });
            }
        }

        if (interaction.commandName === 'code') {
            const user_id = '467396986279034881';
            console.log(interaction.member.id)
            if(user_id !== interaction.member.id){
                await interaction.reply({content: 'You are not allowed to use this command', ephemeral: true})
                return
            }
            logToFile(`Processing code command from ${interaction.user.tag}`);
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
            
            // Обработка кодов (ваш исходный код)
            if(gicode != null && gicode.value.length < 200) {
                const Codes = CodesFromString(gicode.value);
                if(Codes != ''){
                    const result = await EmbedFromCodes(Codes, CONSTS.Games.Genshin_Impact);
                    reply_embeds.push(result);
                }
            }
            if(hsrcode != null && hsrcode.value.length < 200) {
                const Codes = CodesFromString(hsrcode.value);
                if(Codes != ''){
                    const result = await EmbedFromCodes(Codes, CONSTS.Games.HSR);
                    reply_embeds.push(result);
                }
            }
            if(zzzcode != null && zzzcode.value.length < 200) {
                const Codes = CodesFromString(zzzcode.value);
                if(Codes != ''){
                    const result = await EmbedFromCodes(Codes, CONSTS.Games.ZZZ);
                    reply_embeds.push(result);
                }
            }
        
            if((gicode == null) && (hsrcode == null) && (zzzcode == null)) {
                await interaction.reply({ content: 'Choose an option', ephemeral: true });
                return;
            }
        
            if(reply_embeds.length > 0){
                // Отправка в чат
                await interaction.reply({embeds: reply_embeds});
                
                // Отправка подписчикам (исправленная версия)
                try {
                    // Получаем клиента из interaction
                    const client = interaction.client;
                    
                    // Читаем список подписчиков
                    const subscribers = readFileSync('subscribers.txt', 'utf8')
                        .split('\n')
                        .filter(id => id.trim());
                    
                    // Отправляем каждому подписчику
                    for (const userId of subscribers) {
                        try {
                            const user = await client.users.fetch(userId);
                            await user.send({ 
                                embeds: reply_embeds 
                            });
                            // Задержка 500мс между сообщениями
                            await new Promise(resolve => setTimeout(resolve, 500));
                        } catch (error) {
                            console.error(`Ошибка отправки пользователю ${userId}:`, error.message);
                        }
                    }
                } catch (error) {
                    console.error('Ошибка работы с подписчиками:', error.message);
                }
            }
            else {
                await interaction.reply({ content: 'Invalid value. Code must not exceed 25 characters', ephemeral: true });
                return;
            }
            logToFile(`Codes processed: Genshin ${gicode?.value?.length || 0}, HSR ${hsrcode?.value?.length || 0}, ZZZ ${zzzcode?.value?.length || 0}`);
        }
        
        if (interaction.commandName === 'urlconvert') {
            logToFile(`Processing urlconvert from ${interaction.user.tag}`);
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