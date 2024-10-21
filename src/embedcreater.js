import{ EmbedBuilder } from 'discord.js';
import { Games, PromoCodeInfo } from './consts.js'

/** @param {Games} game */
function getGameInfo(game) {
    switch (game) {
        case Games.HSR:
            return {Title: 'Honkai Star Rail', Thumbnail: 'https://i.imgur.com/srrMV5d.png', ShortName: 'hsr', Gift: 'gift'};
        case Games.Genshin_Impact:
            return {Title: 'Genshin Impact', Thumbnail: 'https://i.imgur.com/TUpUb9U.png', ShortName: 'genshin', Gift: 'gift'};
        case Games.ZZZ:
            return {Title: 'Zenless Zone Zero', Thumbnail: 'https://i.imgur.com/76pXfM8.png', ShortName: 'zenless', Gift: 'redemption'}
    }
}

/** 
 * @param {Array<PromoCodeInfo>} promoCodeInfos
 * @param {Games} game
 */
export async function EmbedFromCodes(promoCodeInfos, game){
    let code_links = [];
    let code_name = [];
    const gameInfo = getGameInfo(game);

    for(let promo_code_info of promoCodeInfos) {
        code_name.push(promo_code_info.Code);
        code_links.push(`[${promo_code_info.Code}](<https://${gameInfo.ShortName}.hoyoverse.com/${gameInfo.Gift}?code=${promo_code_info.Code}>)`)
        // if (promo_code_info.Description !== '') {
        //     code_links.push(` - ${promo_code_info.Description}`);
        // }
    }
    // console.log(code_links)
    // console.log(code_name)
    const Embed = new EmbedBuilder()
        .setColor(0x0099FF)
        .setTitle(`${gameInfo.Title} promotional code`)
        // .setDescription(code_links.join('\r\n'))
        .setThumbnail(gameInfo.Thumbnail)
        .addFields(
            { name: `Code`, value: code_name.join('\n'), inline: true },
            { name: `Link`, value: code_links.join('\n'), inline: true }, 
            // { name: `Description`, value: "Mora, Experience, Ore, Primogems", inline: true }
            
        )
    return Embed;
} 