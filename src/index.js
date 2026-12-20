import { config, validateConfig } from './config.js';
import { BotDatabase } from './db.js';
import { JobMatcher } from './matcher.js';
import { createTelegramBot } from './bot.js';
import { runScheduledCheckAllUsers } from './monitor.js';

async function main() {
  validateConfig();

  const db = new BotDatabase(config.dbPath, config.defaultMatchThreshold);
  const matcher = new JobMatcher(config.geminiApiKey, config.geminiModel, {
    minDelayMs: config.geminiMinDelayMs,
    maxRetries: config.geminiMaxRetries,
  });
  const { bot, notifyUser } = createTelegramBot({
    token: config.telegramBotToken,
    db,
    matcher,
    config,
  });

  const intervalMs = config.checkIntervalMinutes * 60_000;
  const runAutoCheck = async () => {
    console.log(`[Scheduler] Menjalankan auto-check (${new Date().toISOString()})...`);
    try {
      const results = await runScheduledCheckAllUsers({
        db,
        matcher,
        notify: notifyUser,
        maxJobsPerSource: config.maxJobsPerSource,
      });
      console.log('[Scheduler] Selesai:', JSON.stringify(results));
    } catch (err) {
      console.error('[Scheduler] Error:', err);
    }
  };

  const timer = setInterval(runAutoCheck, intervalMs);

  let botStarted = false;
  bot
    .launch(() => {
      botStarted = true;
      console.log(
        `🤖 Job Matcher Bot aktif! Auto-check berjalan setiap ${config.checkIntervalMinutes} menit.`
      );
    })
    .catch((err) => {
      console.error('❌ Telegram bot error:', err.message);
      clearInterval(timer);
      db.close();
      process.exit(1);
    });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nMenerima ${signal}, mematikan bot...`);
    clearInterval(timer);
    if (botStarted) {
      try {
        bot.stop(signal);
      } catch (err) {
        console.error('[Shutdown] Gagal menghentikan bot:', err.message);
      }
    }
    try {
      db.close();
    } catch (err) {
      console.error('[Shutdown] Gagal menutup database:', err.message);
    }
    process.exit(0);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('❌ Gagal menjalankan bot:', err.message);
  process.exit(1);
});
