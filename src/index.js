import 'dotenv/config';
import { exec } from 'node:child_process';
import express from 'express';
import { DiscordBot } from './bot.js';
import { logViewerConfig, webConfig } from './config.js';
import { logToFile } from './logger.js';
import { registerLogViewerRoutes } from './logViewer.js';
import { registerRedeemConnectRoutes } from './redeemer/connectFlow.js';

const botName = process.env.BOT_NAME || 'Discord Bot';
const PORT = webConfig.port;

process.title = `${botName} | PID: ${process.pid}`;

if (process.platform === 'win32') {
  const safeTitle = `${botName} | PID: ${process.pid}`.replace(/'/g, "''");
  try {
    exec(`powershell -command "$host.ui.RawUI.WindowTitle = '${safeTitle}'"`, (error) => {
      if (error) {
        console.warn(`Unable to update console title: ${error.message}`);
      }
    });
  } catch (error) {
    console.warn(`Unable to update console title: ${error.message}`);
  }
}

await logToFile([
  '==================================',
  `Starting ${botName}`,
  `PID: ${process.pid}`,
  `Time: ${new Date().toLocaleString()}`,
  '==================================',
].join('\n'));

try {
  new DiscordBot(process.env.DISCORD_TOKEN);

  process.on('exit', () => {
    console.log('Bot shut down cleanly.');
  });
} catch (error) {
  await logToFile(`Fatal startup error: ${error.stack || error.message}`, 'ERROR');
  process.exit(1);
}

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

registerLogViewerRoutes(app);
registerRedeemConnectRoutes(app);

app.get('/', (_req, res) => {
  res.send('AYAKA BOT');
});

app.use((error, _req, res, _next) => {
  logToFile(`Web server error: ${error.stack || error.message}`, 'ERROR').catch(() => {});
  res.status(500).send('Internal server error');
});

app.listen(PORT, () => {
  const viewerHint = logViewerConfig.enabled ? ` | log viewer: ${logViewerConfig.path}` : '';
  logToFile(`Web server started on port ${PORT}${viewerHint}`).catch(() => {});
});

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
  logToFile(`Unhandled rejection: ${message}`, 'ERROR').catch(() => {});
});

process.on('uncaughtException', (error) => {
  logToFile(`Uncaught exception: ${error.stack || error.message}`, 'ERROR').catch(() => {});
});
