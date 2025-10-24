import{ EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ThumbnailBuilder, ContainerBuilder, AttachmentBuilder, FileBuilder, TextDisplayBuilder, SectionBuilder, MediaGalleryBuilder, SeparatorBuilder} from 'discord.js';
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
        // code_links.push(`[${promo_code_info.Code}](<https://${gameInfo.ShortName}.hoyoverse.com/${gameInfo.Gift}?code=${promo_code_info.Code}>)`)
        code_links.push(`https://${gameInfo.ShortName}.hoyoverse.com/${gameInfo.Gift}?code=${promo_code_info.Code}`)
        // if (promo_code_info.Description !== '') {
        //     code_links.push(` - ${promo_code_info.Description}`);
        // }
    }
    const container = new ContainerBuilder();
    container.setAccentColor(0x0099FF)
    const text1 = new TextDisplayBuilder().setContent(`# ‎ ‎ ‎ ‎ ‎ ‎ ‎${gameInfo.Title} ‎ ‎ ‎ ‎ ‎\n  # ‎ ‎ ‎ ‎ ‎ ‎ ‎Promotional Code‎ ‎ ‎ ‎ ‎ `)
    const Thumbnail = new ThumbnailBuilder({
        media: {
            url: gameInfo.Thumbnail,
            // url: 'https://cdn.discordapp.com/attachments/1194202868824158248/1407484026855493753/3F3F3F3F3F.webp?ex=68a64525&is=68a4f3a5&hm=326305ec8db41a658e31524573ae5cdee6f363b4c547554203dd5ae971e96524&'
        }
    })
    const section1 = new SectionBuilder()
        .addTextDisplayComponents(text1)
        .setThumbnailAccessory(Thumbnail)
    container.addSectionComponents(section1)
    const separator = new SeparatorBuilder()
    container.addSeparatorComponents(separator)
    let i = -1
    for(let code of code_name){
        i++
        const text2 = new TextDisplayBuilder().setContent(`### ${"```"}${code}${"```"}`)
        const button = new ButtonBuilder().setLabel('Link').setURL(code_links[i]).setStyle(ButtonStyle.Link)
        const section2 = new SectionBuilder()
            .addTextDisplayComponents(text2)
            .setButtonAccessory(button)
        container.addSectionComponents(section2)
        // const section3 = new SectionBuilder()
        //     .setButtonAccessory(button)
        // container.addSectionComponents(section3)
    }
    console.log(container, 'embedcreater')
    return {
        components: [container.toJSON()]
    }

    // console.log(container, 'asdasdasdas')
    // interaction.reply({
    //     flags: MessageFlags.IsComponentsV2,
    //     components: [container]
    // })
    // return




    // const Embed = new EmbedBuilder( )
    //     .setColor(0x0099FF)
    //     .setTitle(`${gameInfo.Title} promotional code`)
    //     .setDescription(' ')
    //     .setThumbnail(gameInfo.Thumbnail)
    //     .addFields(
    //         { name: `Code`, value: code_name.join('\n'), inline: true },
    //         { name: `Link`, value: code_links.join('\n'), inline: true }
    //     )
    //     return Embed
} 