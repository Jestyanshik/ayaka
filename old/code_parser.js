import axios from 'axios';
import { PromoCodeInfo } from '../src/consts.js'
import  cheerio  from 'cheerio';
// import { ajax, ajaxSetup } from 'jquery'

class Site {
    constructor() {}
    url = '';

    //return string[]
    async GetCodes() {}
}

class EuroGamer extends Site {
    constructor() {
        super();
    }
    url = "https://www.eurogamer.net/genshin-impact-codes-livestream-active-working-how-to-redeem-9026";

    async GetCodes() {
        let res = new Array();
        await axios({
            method: 'GET',
            url: this.url,
            data: []
        }).then((response) => {
            let document = response.data.split('\n')
            for(let l of document){
                if(l.includes('<li><strong>')){
                    for(let split of l.split('\n')){
                        let ls = split.split(/(?:<|>)+/) //splits by < or >
                        console.log(ls[5].replace(/^[^a-z|0-9]*/, ''));
                        let code = new PromoCodeInfo(ls[3], ls[5].replace(/^[^a-z|0-9]*/, ''));
                        res.push(code);
                    }
                }
            }
        });
        return res;
    }
}

class GenshinFandom extends Site {
    constructor() {
        super();
    }
    url = "https://genshin-impact.fandom.com/wiki/Promotional_Code"
    async GetCodes() {
        let res = new Array();
        await axios({
            method: 'GET',
            url: this.url,
            data: []
        }).then((response) => {
            let document = cheerio.load(response.data);
            // console.log(document("#mw-content-text > div > table").html());
            // let table = cheerio.load(document("#mw-content-text > div > table > tbody")).html();
            // let tbody = document("#mw-content-text > div > table").find('tr').html();
            // console.log(document("#mw-content-text > div > table > tbody").html())
            // tbody.childNodes.find('td').each((i, elem) => {

            // })


            // })
            // for (let child of table.getElementsByTagName('li')) {
            //     res.push(child.getElementsByTagName('a')[0].innerText + '\n');
            //     console.log(res)
            // }
            // let document = response.data.split('\n')
            // console.log(document)
            // for(let l of document){
            //     if(l.includes('::marker')){
            //         for(let split of l.split('\n')){
            //             let ls = split.split(/(?:<|>)+/)
            //             let code = ls[3] + ls[5]
            //             console.log(code)
            //         }
            //     }
            // }
        });

        return res;
    }
}

export default class CodeParser {
    constructor() {
        // this.Sites.push(new EuroGamer());
        this.Sites.push(new GenshinFandom())
    };
    Sites = new Array();
    Bot;
    OnParse; 

    async Run(timeout) {
        setInterval(async () => {
            let all_codes = [];
            for (let site of this.Sites) {
                let codes = await site.GetCodes();
                all_codes.push(...codes); 
            }
            if (this.OnParse !== null && all_codes.length > 0) {
                this.OnParse(all_codes, this.Bot);
            }
        }, timeout);
    }
} 