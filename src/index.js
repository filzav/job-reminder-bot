import { config, validateConfig } from './config.js';
import { BotDatabase } from './db.js';
import { JobMatcher } from './matcher.js';
import { BOT_COMMANDS, createTelegramBot } from './bot.js';
import { checkDueReminders, runScheduledCheckAllUsers } from './monitor.js';

const REMINDER_INTERVAL_MS = 5 * 60_000;

async function main() {
  validateConfig();

  const db = new BotDatabase(config.dbPath, config.defaultMatchThreshold);
  const matcher = new JobMatcher(config.geminiApiKey, config.geminiModel, {
    minDelayMs: config.geminiMinDelayMs,
    maxRetries: config.geminiMaxRetries,
  });
  const { bot, notifyUser, notifySourceError, notifyReminder } = createTelegramBot({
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
        notifySourceError,
        maxJobsPerSource: config.maxJobsPerSource,
      });
      console.log('[Scheduler] Selesai:', JSON.stringify(results));
    } catch (err) {
      console.error('[Scheduler] Error:', err);
    }
  };

  const runReminderCheck = async () => {
    try {
      const res = await checkDueReminders({ db, notifyReminder });
      if (res.customSent > 0 || res.followupSent > 0 || res.errors > 0) {
        console.log('[Reminder] Selesai:', JSON.stringify(res));
      }
    } catch (err) {
      console.error('[Reminder] Error:', err);
    }
  };

  const timer = setInterval(runAutoCheck, intervalMs);
  const reminderTimer = setInterval(runReminderCheck, REMINDER_INTERVAL_MS);

  let botStarted = false;
  bot
    .launch(async () => {
      botStarted = true;
      console.log(
        `🤖 Job Matcher Bot aktif! Auto-check berjalan setiap ${config.checkIntervalMinutes} menit, reminder dicek setiap 5 menit.`
      );
      try {
        await bot.telegram.setMyCommands(BOT_COMMANDS);
        console.log('[Bot] Menu autocomplete perintah Telegram berhasil didaftarkan.');
      } catch (err) {
        console.warn('[Bot] Gagal mendaftarkan setMyCommands:', err.message);
      }
      await runReminderCheck();
    })
    .catch((err) => {
      console.error('❌ Telegram bot error:', err.message);
      clearInterval(timer);
      clearInterval(reminderTimer);
      db.close();
      process.exit(1);
    });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nMenerima ${signal}, mematikan bot...`);
    clearInterval(timer);
    clearInterval(reminderTimer);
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
