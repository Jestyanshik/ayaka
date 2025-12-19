import 'dotenv/config';
import { DiscordBot } from './bot.js';
import { exec } from 'child_process';

// import { hideConsole, showConsole } from 'node-hide-console-window';


// Установка заголовка процесса
process.title = `🤖 ${process.env.BOT_NAME || 'Discord Bot'} | PID: ${process.pid}`;

// Дополнительно для Windows: меняем заголовок окна
if (process.platform === 'win32') {
  exec(`powershell -command "$host.ui.RawUI.WindowTitle = '${process.env.BOT_NAME || 'Discord Bot'} | PID: ${process.pid}'"`);
}

// Логирование старта
console.log(`
==================================
🚀 Запуск ${process.env.BOT_NAME || 'Discord Bot'}
📌 PID: ${process.pid}
🕒 ${new Date().toLocaleString()}
==================================
`);

// Инициализация бота
try {
  const bot = new DiscordBot(process.env.DISCORD_TOKEN);
  
  // if (process.env.DEBUG_MODE === 'true') {
  //   showConsole();
  //   console.warn('Режим отладки: консоль видима');
  // } else {
  //   hideConsole();
  // }

  process.on('exit', () => {
    console.log('Бот корректно завершил работу');
  });
  
} catch (error) {
  showConsole();
  console.error('Фатальная ошибка при запуске:', error);
  process.exit(1);
}

// const parser = new CodeParser();
// // parser.Run(5000);

