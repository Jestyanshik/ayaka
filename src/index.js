import 'dotenv/config';
import { DiscordBot } from './bot.js';
import { exec } from 'child_process';
import express from 'express'; // добавляем Express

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

  process.on('exit', () => {
    console.log('Бот корректно завершил работу');
  });

} catch (error) {
  console.error('Фатальная ошибка при запуске:', error);
  process.exit(1);
}

// ========================
// Мини-веб-сервер для Render
// ========================
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.send('AYAKA BOT'); // текст на главной странице
});

app.listen(PORT, () => {
  console.log(`🌐 Web-сервер запущен на порту ${PORT}`);
});
