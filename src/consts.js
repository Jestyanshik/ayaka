// 30 min
export const interval = 30 * 60 * 1000;

export class Games {
    static HSR = 0;
    static Genshin_Impact = 1;
    static ZZZ = 2
}

export class PromoCodeInfo {
    Code = '';
    Description = '';

    constructor(code, description) {
        this.Code = code;
        this.Description = description;
    }
}
export const Genshin_Impact_CHANNEL_ID = '1085265161117519933';
export const HSR_CHANNEL_ID = '1103716492954046574';
export const ZZZ_CHANNEL_ID = '1257736804904337448';
export const DISCORD_CHANNEL_ID = '1162432615060611162';
export const CODE_MODERATION_CHANNEL_ID = '1491050452400345199';
export const EMBED_LIMIT = 10;
