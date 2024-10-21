import { subscribeDB, unsubscribeDB, privateping, wishseries, wishseriescheck, likelistadd, wishserieslist } from './database.js';

export async function pings(msg){
    console.log(msg.embeds[0].author.name)
    
    if(!msg.embeds[0].description){
        return
    }
    if(!msg.embeds[0].image){
        return
    }
    if(!msg.embeds[0].description.split("\n")[1].includes('Claim')){
        var seriestemp = [msg.embeds[0].description.split("\n")[0], msg.embeds[0].description.split("\n")[1]]
        var series = seriestemp.toLocaleString().replace(",", " ")
    }
    else var series =  msg.embeds[0].description.split("\n")[0].toLocaleString()
    if(msg.embeds[0].description.split("\n").length < 2){
        return
    }
    if(msg.embeds[0].description.split("\n").toLocaleString().includes("Game & Animanga") || msg.embeds[0].description.split("\n").toLocaleString().includes("Animanga roulette") || msg.embeds[0].description.split("\n").toLocaleString().includes("Game roulette") ){
        console.log('err')
        return
    }  
    if(msg.embeds[0].data.footer !== undefined){
        if(msg.embeds[0].data.footer.text.includes('Belongs')){
            console.log('aboba')
            return
        }
    }
    var result = await wishseriescheck(msg)
    var tagping = []
    var user = -1
    if(result[0]){
        for (let wish of result[2]) {
            user++
            for (let internal_wish of wish.split('$')) { // let tempmessage = await msg.channel.messages.fetch('1170392942406537286')
                console.log("userid:", user, "series:", series.toLowerCase(), "--", internal_wish.toLowerCase())
                if (series.toLowerCase() == internal_wish.toLowerCase()) {
                    tagping.push("<@" + result[1][user] + ">")
                    break
                }
            }
        }
        if(tagping.length > 0){
            console.log(tagping.toLocaleString())
            msg.reply(series + '(SERIES) just appeared ' + tagping.toLocaleString())
        }
    }  
}