import pkg from 'pg';
const {Client} = pkg;
import {Sequelize, DataTypes, Model} from 'sequelize'
import { EMBED_LIMIT } from './consts.js';

const DBclient = new Client({
    host: "localhost",
    user: "postgres",
    port: 5432,
    password: "resehu60",
    database: "DiscordBotDataBase"
})

const sequelize = new Sequelize('DiscordBotDataBase', 'postgres', 'resehu60', {
  host: 'localhost',
  dialect: "postgres"
});


  class Genshin_Impact_Codes extends Model {}

Genshin_Impact_Codes.init({
  ID: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
    allowNull: false,
  },
  Code: {
    type: DataTypes.STRING,
      allowNull: true,
      primaryKey: false,
      autoIncrement: false,
  },
  Description: {
    type: DataTypes.STRING,
    allowNull: true,
    primaryKey: false,
    autoIncrement: false,
  }
},  { sequelize, createdAt: false, updatedAt: false, });

class Honkai_Star_Rail_Codes extends Model {}

Honkai_Star_Rail_Codes.init({
  ID: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
    allowNull: false,
  },
  Code: {
    type: DataTypes.STRING,
      allowNull: true,
      primaryKey: false,
      autoIncrement: false,
  },
  Description: {
    type: DataTypes.STRING,
    allowNull: true,
    primaryKey: false,
    autoIncrement: false,
  }
},  { sequelize, createdAt: false, updatedAt: false, });

class Zenless_Zone_Zero_Codes extends Model {}

Zenless_Zone_Zero_Codes.init({
  ID: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
    allowNull: false,
  },
  Code: {
    type: DataTypes.STRING,
      allowNull: true,
      primaryKey: false,
      autoIncrement: false,
  },
  Description: {
    type: DataTypes.STRING,
    allowNull: true,
    primaryKey: false,
    autoIncrement: false,
  }
},  { sequelize, createdAt: false, updatedAt: false, });

export {
  Genshin_Impact_Codes,
  Honkai_Star_Rail_Codes,
  Zenless_Zone_Zero_Codes,
};

export async function ImportCodeGI(data){
  const codes = await Genshin_Impact_Codes.findAll({
      raw: true,
      attributes: ["Code"],
    })
    let codepost = []
    for(let parsecode of data.split('\n')){
      let found = false
      let filecode = parsecode.split('+')[0]
      let description = parsecode.split('+')[1]
      for (let code of codes){
        if(filecode === code.Code){
          found = true
          break
        }
      }
      if (!found){
        if(filecode !== ''){
          if(codepost.length < EMBED_LIMIT ){
            await Genshin_Impact_Codes.create({Code: filecode, Description: description})
            codepost.push(filecode)
          }
        }
      }
    }
    return codepost
  }
  
export async function ImportCodeHSR(data){
  const codes = await Honkai_Star_Rail_Codes.findAll({
    raw: true,
    attributes: ["Code"],
  })
  let codepost = []
  for(let parsecode of data.split('\n')){
    let found = false
    let filecode = parsecode.split('+')[0]
    let description = parsecode.split('+')[1]
    for (let code of codes){
      if(filecode === code.Code){
        found = true
        break
      }
    }
    if (!found){
      if(filecode !== ''){
        if(codepost.length < EMBED_LIMIT ){
          await Honkai_Star_Rail_Codes.create({Code: filecode, Description: description})
          codepost.push(filecode)
        }
      }
    }
  }
  return codepost
}

export async function ImportCodeZZZ(data){
  const codes = await Zenless_Zone_Zero_Codes.findAll({
    raw: true,
    attributes: ["Code"],
  })
  let codepost = []
  for(let parsecode of data.split('\n')){
    let found = false
    let filecode = parsecode.split('+')[0]
    let description = parsecode.split('+')[1]
    for (let code of codes){
      if(filecode === code.Code){
        found = true
        break
      }
    }
    if (!found){
      if(filecode !== ''){
        if(codepost.length < EMBED_LIMIT ){
          await Zenless_Zone_Zero_Codes.create({Code: filecode, Description: description})
          codepost.push(filecode)
        }
      }
    }
  }
  return codepost
}

// Zenless_Zone_Zero_Codes.sync({force: true})


  // const gameadd = new gachaDB({Game: 'Genshin Impact'})
  // await gameadd.save()
 //gachaDB.sync() //— создает таблицу при отсутствии (существующая таблица остается неизменной)
// gachaDB.sync({ force: true }) //— удаляет существующую таблицу и создает новую
 // — приводит таблицу в соответствие с моделью

  // await User.sync({force: true}) 
  // console.log('done')
// const user = new User({userid: '54213', username: 'marian'});
// console.log(user.userid, user.username);
//   user.save()
// await User.destroy({
//   truncate: true
// })
// await User.update(
//   {
//     username: "alice"
//   },
//   {
//     where: {
//       userid: '345'
//     },
//   }
// )

// const project = await User.findByPk('123456')
// console.log(project)

// const project = await User.findAll()
// console.log(project)





