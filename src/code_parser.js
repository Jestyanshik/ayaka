import fs from 'node:fs'
import {ImportCodeGI, ImportCodeHSR, ImportCodeZZZ} from './database.js'

export async function parseGI(){
    let codepostGI = []
    let dataGI = fs.readFileSync('./codeGI0.txt', 'utf8',)
    dataGI += fs.readFileSync('./codeGI1.txt', 'utf8')
    codepostGI = await ImportCodeGI(dataGI)
    return codepostGI
}
export async function parseHSR(){
    let codepostHSR = []
    let dataHSR = fs.readFileSync('./codeHSR0.txt', 'utf8')
    codepostHSR = await ImportCodeHSR(dataHSR)
    return codepostHSR
}
export async function parseZZZ(){
    let codepostZZZ = []
    let dataZZZ = fs.readFileSync('./codeZZZ0.txt', 'utf8')
    codepostZZZ = await ImportCodeZZZ(dataZZZ)
    return codepostZZZ
}

