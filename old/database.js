import pkg from 'pg';
const {Client} = pkg;
import {Sequelize, DataTypes, Model} from 'sequelize'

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

class User extends Model {}
  
  User.init({
    userid: {
      type: DataTypes.STRING,
      autoIncrement: false,
      primaryKey: true,
      allowNull: false
    },
    username: {
        type: DataTypes.STRING,
        autoIncrement: false,
        primaryKey: false,
        allowNull: false
    },
    privateping: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false
    },
    likelist: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "Hdds"
    },
    wishseries: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "Hdds"
    }
  }, { sequelize, createdAt: false, updatedAt: false });

  class gachaDB extends Model {}

gachaDB.init({
  Game: {
    type: DataTypes.STRING,
    primaryKey: true,
    autoIncrement: false,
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


export async function subscribeDB(msg){
  const checkpk = await User.findAll({
    attributes: ["userid"],
    where: {
      userid: msg.author.id
    }
  })
  if(checkpk.length === 0){
    const user = new User({userid: msg.author.id, username: msg.author.username})
    await user.save()
    return true
  }
  return false
}

export async function privateping(msg){
  const checkpk = await User.findAll({
    attributes: ["userid", "privateping"],
    where: {
      userid: msg.author.id,
    }
  })
  if(checkpk.length > 0){
    await checkpk[0].update({privateping: !checkpk[0].get('privateping')})
    return [true, await checkpk[0].get('privateping')]
  }
  return [false, false]
} 

export async function unsubscribeDB(msg){
  const checkpk = await User.findAll({
    attributes: ["userid"], 
    where: {
      userid: msg.author.id
    }
  })
  if(checkpk.length > 0){
    await checkpk[0].destroy()
    return true
  }
  return false
}
export async function wishseries(msg){
  const checkpk = await User.findAll({
    attributes: ["userid", "wishseries"],
    where: {
      userid: msg.author.id,
    }
  })
  var tempws = checkpk[0].get('wishseries')
  if(tempws.includes('Hdds')){
    tempws = ''
  }
  if(checkpk.length > 0) {
    if(msg.content.includes('%wishseries')){
      await checkpk[0].update({wishseries: msg.content.split('wishseries ')[1] + "$" + tempws})
      return true
    }
    if(msg.content.includes('%ws')){
      await checkpk[0].update({wishseries: msg.content.split('ws ')[1] + '$' + tempws})
      return true
    }
  }
  return false
}
export async function wishseriescheck(msg){
  const checkpk = await User.findAll({
    attributes: ["userid", "wishseries"],
    where: {}
  })
  const id = []
  const wishes = []
  for(let user of checkpk){
    id.push(user.get('userid'))
    wishes.push(user.get('wishseries'))
  }
  if(checkpk.length > 0){
    return [true, id, wishes]
  }
  return [false, false]
}

export async function wishserieslist(msg){
  const checkpk = await User.findAll({
    attributes: ["wishseries"],
    where: {
      userid: msg.author.id
    }
  })
  const wishlist = []
  for (let list of checkpk){
    wishlist.push(list.get('wishseries'))
  }
  if(checkpk.length > 0){
    return [true, wishlist]
  }
  return [false, false]
}

export async function wishserieslistremove(msg){
  const checkpk = await User.findAll({
    attributes: ["wishseries"],
    where: {
      userid: msg.author.id
    }
  })
  
}

export async function likelistadd(msg){
  const checkpk = await User.findAll({
    attributes: ["userid", "likelist"],
    where: {
      userid: msg.author.id,
    }
  })
  var tempws = checkpk[0].get('likelist')
  if(checkpk.length > 0) {
    if(msg.content.includes('$like') || msg.content.includes('%like')){
      await checkpk[0].update({likelist: tempws + "$" + msg.content.split('like ')[1]})
      return true
    }
    if(msg.content.includes('$l')){
      await checkpk[0].update({likelist: tempws + "$" + msg.content.split('l ')[1]})
      return true
    }
  }
  return false
}

export async function likelistcheck(msg){
  const checkpk = await User.findAll({
    attributes: ["userid", "likelist"],
    where: {}
  })
}

export const DELIMITER = '$';

export async function GIcodes(codes){
  const CheckCode = await gachaDB.findByPk('Genshin Impact');
  let dbCode = CheckCode.dataValues.Code;
  let dbCodeDescription = CheckCode.dataValues.Description;
  let CodesToAdd = [];
  let CodesToPost = [];
  let CodeDescriptionsToAdd = [];

  CodeDescriptionsToAdd.push(dbCodeDescription)
  CodesToAdd.push(dbCode);

  for(let code of codes){
    if (!dbCode.includes(code.Code)) {
      CodesToAdd.push(code.Code); 
      CodeDescriptionsToAdd.push(code.Description); 
      CodesToPost.push(code + DELIMITER + code.Description);
    }
  }

  CheckCode.update({ Description: CodeDescriptionsToAdd.join(DELIMITER)})
  CheckCode.update({ Code: CodesToAdd.join(DELIMITER)});
  return CodesToPost;
}

  // const gameadd = new gachaDB({Game: 'Genshin Impact'})
  // await gameadd.save()

 //gachaDB.sync() //— создает таблицу при отсутствии (существующая таблица остается неизменной)
//gachaDB.sync({ force: true }) //— удаляет существующую таблицу и создает новую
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





