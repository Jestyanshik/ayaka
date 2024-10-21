

export function consoleinfo(msg){   
        const CurrentTime = new Date();
        const UserInfo = ": username: " + JSON.stringify(msg.author.username) + " (id: " + JSON.stringify(msg.author.id) + ") "
        const msgContent = JSON.stringify(msg.content) + " " + JSON.stringify(msg.embeds) + JSON.stringify(msg.attachments) 
        return CurrentTime.toLocaleString() + UserInfo + msgContent + "\n"
}

export function command(msg){
        const message = msg.content.split(' ')
        const wish = ['%wishseries', '%ws']
        const wishremove = ['%wishseriesremove', '%wsr']
        const wishlist = ['%wishlistseries', '%wls']
        const subscribe = ['%subscribe', '%sub']
        const unsubscribe = ['%unsubscribe', '%unsub']
        const privateping = ['%privateping', '%pp']
        const like = ['%like', '$like', '$l']
        if(wish.indexOf(message[0]) >= 0)
                return 'wishseries'
        if(wishremove.indexOf(message[0]) >= 0)
                return 'wishseriesremove'
        if(wishlist.indexOf(message[0]) >= 0)
                return 'wishlistseries'
        if(subscribe.indexOf(message[0]) >= 0)
                return 'subscribe'
        if(unsubscribe.indexOf(message[0]) >= 0)
                return 'unsubscribe'
        if(privateping.indexOf(message[0]) >= 0)
                return 'privateping'
        if(like.indexOf(message[0]) >= 0)
                return 'like' 
}

export function isuploadimage(msg){
        const uploadimagecommands = ['%uploadimage', "%ui", "%imgur", '%uploadtoimgur', '%markloh', '$ui']
        const condition = uploadimagecommands.some((value) => {return msg.content.toLowerCase().includes(value)})
        return condition
}

export function MudaeDetect(msg){
        const rollscommandslash = ['wa', 'wx', 'wg', 'ha', 'hx', 'hg']
        const rollscommand = ['$w', '$wa', '$wg', '$wx', '$h', '$ha', '$hg', '$hx']
        if(rollscommand.indexOf(msg.content) >= 0){
                return 'roll'
        }
        if(msg.interaction){
                if(rollscommandslash.indexOf(msg.interaction.commandName) >= 0)
                        return 'roll'
        }
        return false
}

// export function WishSeriesPermission(msg){
//         const embeds = msg.embeds[0]
//         if(!embeds.description){
//                 return
//             }
//             if(!embeds.image){
//                 return
//             }
//             if(!embeds.description.split("\n")[1].includes('Claim')){
//                 var seriestemp = [embeds.description.split("\n")[0], embeds.description.split("\n")[1]]
//                 var series = seriestemp.toLocaleString().replace(",", " ")
//             }
//             else var series =  embeds.description.split("\n")[0].toLocaleString()
//             if(embeds.description.split("\n").length < 2){
//                 return
//             }
//             if(embeds.description.split("\n").toLocaleString().includes("Game & Animanga") || msg.embeds[0].description.split("\n").toLocaleString().includes("Animanga roulette") || msg.embeds[0].description.split("\n").toLocaleString().includes("Game roulette") ){
//                 return
//             }  
//             if(msg.embeds[0].data.footer !== undefined){
//                 if(msg.embeds[0].data.footer.text.includes('Belongs')){
//                     return
//                 }
//             }
// } заменить msg.embeds[0] на embeds, и доделать проверку эмбеда для вишсириеса
// module.exports = {consoleinfo, isuploadimage}