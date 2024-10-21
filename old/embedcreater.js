import{ EmbedBuilder } from 'discord.js';

export class Games {
    static HSR = 0;
    static Genshin_Impact = 1;
}

export class CASE {
    static Command = 0
    static Parse = 1
}

function getGameInfo(game) {
    switch (game) {
        case Games.HSR:
            return {Title: 'Honkai Star Rail', Thumbnail: 'https://i.imgur.com/srrMV5d.png', ShortName: 'hsr'};
        case Games.Genshin_Impact:
            return {Title: 'Genshin Impact', Thumbnail: 'https://i.imgur.com/TUpUb9U.png', ShortName: 'genshin'};
    }
}

const EMBED_LIMIT = 23;

// inside a command, event listener, etc.
export async function EmbedCreator(_codes, game, post){
    var code_links = []
    var code_description = []
    const fields = [];
    const gameInfo = getGameInfo(game);

    if(post === CASE.Command){
        for(let code of _codes.value.split(' ', EMBED_LIMIT)){
            code_links.push(`[${code}](<https://${gameInfo.ShortName}.hoyoverse.com/gift?code=${code}>)` )
            fields.push({ name: code, value: ' '});
        }
    }
    if(post === CASE.Parse){
        let i = -1;
        for(let code of _codes.join('$').split('$', EMBED_LIMIT)){
            i++;
            if(i % 2 === 0) {
                code_links.push(`[${code}](<https://${gameInfo.ShortName}.hoyoverse.com/gift?code=${code}>)`)
                fields.push({ name: code, value: ' '});
            }
            else 
                code_links.push(` - ${code}`)
        }
    }

    const Embed = new EmbedBuilder()
        .setColor(0x0099FF)
        .setTitle(`${gameInfo.Title} code links`)
        .setDescription(code_links.join('\r\n'))
        .setThumbnail(gameInfo.Thumbnail)
        .addFields(
            { name: `${gameInfo.Title} codes`, value: ' '},
            ...fields
        )
    return Embed;
} 