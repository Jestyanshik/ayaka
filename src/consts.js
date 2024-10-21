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

export const DISCORD_CHANNEL_ID = '1162432615060611162';
export const EMBED_LIMIT = 10;