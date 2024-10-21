import fs from 'node:fs'
import {ImportCode} from './database.js'

export async function parse(){
    let codepost = []
    let data = fs.readFileSync('./code.txt', 'utf8',)
    codepost = await ImportCode(data)
    return codepost
}
