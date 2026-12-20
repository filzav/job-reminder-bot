import { config, validateConfig } from './config.js';
import { BotDatabase } from './db.js';
import { JobMatcher } from './matcher.js';
import { BOT_COMMANDS, createTelegramBot } from './bot.js';
import { checkDueBackups, checkDueReminders, runScheduledCheckAllUsers } from './monitor.js';

const REMINDER_INTERVAL_MS = 5 * 60_000;
const BACKUP_INTERVAL_MS = 60 * 60_000;
const SHUTDOWN_WAIT_MS = 5_000;

async function main() {
  validateConfig();

  if (config.allowedChatIds.size === 0) {
    console.warn(
      '⚠️ [Security] ALLOWED_CHAT_IDS belum diisi di .env — siapa pun di Telegram dapat mengakses bot ini. ' +
      'Tambahkan ALLOWED_CHAT_IDS=<chat_id_kamu> di .env untuk membatasi akses.'
    );
  }

  const db = new BotDatabase(config.dbPath, config.defaultMatchThreshold);
  const matcher = new JobMatcher(config.geminiApiKey, config.geminiModel, {
    minDelayMs: config.geminiMinDelayMs,
    maxRetries: config.geminiMaxRetries,
  });
  const { bot, notifyUser, notifySourceError, notifyReminder, sendWeeklyBackup } = createTelegramBot({
    token: config.telegramBotToken,
    db,
    matcher,
    config,
  });

  let shuttingDown = false;
  let activeAutoCheck = null;
  let activeReminderCheck = null;
  let activeBackupCheck = null;

  const intervalMs = config.checkIntervalMinutes * 60_000;
  const runAutoCheck = () => {
    if (shuttingDown || activeAutoCheck) return activeAutoCheck;
    console.log(`[Scheduler] Menjalankan auto-check (${new Date().toISOString()})...`);
    activeAutoCheck = (async () => {
      try {
        const results = await runScheduledCheckAllUsers({
          db,
          matcher,
          notify: notifyUser,
          notifySourceError,
          maxJobsPerSource: config.maxJobsPerSource,
          maxFetchBytes: config.maxFetchBytes,
        });
        console.log('[Scheduler] Selesai:', JSON.stringify(results));
      } catch (err) {
        console.error('[Scheduler] Error:', err);
      } finally {
        activeAutoCheck = null;
      }
    })();
    return activeAutoCheck;
  };

  const runReminderCheck = () => {
    if (shuttingDown || activeReminderCheck) return activeReminderCheck;
    activeReminderCheck = (async () => {
      try {
        const res = await checkDueReminders({ db, notifyReminder });
        if (res.customSent > 0 || res.followupSent > 0 || res.errors > 0) {
          console.log('[Reminder] Selesai:', JSON.stringify(res));
        }
      } catch (err) {
        console.error('[Reminder] Error:', err);
      } finally {
        activeReminderCheck = null;
      }
    })();
    return activeReminderCheck;
  };

  const runBackupCheck = () => {
    if (shuttingDown || activeBackupCheck || config.autoBackupDays <= 0) return activeBackupCheck;
    activeBackupCheck = (async () => {
      try {
        const res = await checkDueBackups({
          db,
          sendBackup: sendWeeklyBackup,
          backupDays: config.autoBackupDays,
        });
        if (res.sent > 0 || res.errors > 0) {
          console.log('[Backup] Selesai:', JSON.stringify(res));
        }
      } catch (err) {
        console.error('[Backup] Error:', err);
      } finally {
        activeBackupCheck = null;
      }
    })();
    return activeBackupCheck;
  };

  const timer = setInterval(runAutoCheck, intervalMs);
  const reminderTimer = setInterval(runReminderCheck, REMINDER_INTERVAL_MS);
  const backupTimer =
    config.autoBackupDays > 0 ? setInterval(runBackupCheck, BACKUP_INTERVAL_MS) : null;

  let botStarted = false;
  bot
    .launch(async () => {
      botStarted = true;
      const backupLabel =
        config.autoBackupDays > 0 ? `auto-backup tiap ${config.autoBackupDays} hari` : 'auto-backup nonaktif';
      console.log(
        `🤖 Job Matcher Bot aktif! Auto-check berjalan setiap ${config.checkIntervalMinutes} menit, reminder dicek setiap 5 menit, ${backupLabel}.`
      );
      try {
        await bot.telegram.setMyCommands(BOT_COMMANDS);
        console.log('[Bot] Menu autocomplete perintah Telegram berhasil didaftarkan.');
      } catch (err) {
        console.warn('[Bot] Gagal mendaftarkan setMyCommands:', err.message);
      }
      await runReminderCheck();
      await runBackupCheck();
    })
    .catch((err) => {
      console.error('❌ Telegram bot error:', err.message);
      clearInterval(timer);
      clearInterval(reminderTimer);
      if (backupTimer) clearInterval(backupTimer);
      db.close();
      process.exit(1);
    });

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nMenerima ${signal}, mematikan bot secara rapi...`);
    clearInterval(timer);
    clearInterval(reminderTimer);
    if (backupTimer) clearInterval(backupTimer);
    if (botStarted) {
      try {
        bot.stop(signal);
      } catch (err) {
        console.error('[Shutdown] Gagal menghentikan bot:', err.message);
      }
    }
    const inflight = [activeAutoCheck, activeReminderCheck, activeBackupCheck].filter(Boolean);
    if (inflight.length > 0) {
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS)),
      ]);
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
