import cron from 'node-cron';
import { config, validateConfig } from './config.js';
import { BotDatabase } from './db.js';
import { JobMatcher } from './matcher.js';
import { createTelegramBot } from './bot.js';
import { runScheduledCheckAllUsers } from './monitor.js';

function buildCronExpression(intervalMinutes) {
  if (intervalMinutes < 60) {
    return `*/${intervalMinutes} * * * *`;
  }
  const hours = Math.max(1, Math.round(intervalMinutes / 60));
  return `0 */${hours} * * *`;
}

async function main() {
  validateConfig();

  const db = new BotDatabase(config.dbPath, config.defaultMatchThreshold);
  const matcher = new JobMatcher(config.geminiApiKey, config.geminiModel);
  const { bot, notifyUser } = createTelegramBot({
    token: config.telegramBotToken,
    db,
    matcher,
    config,
  });

  const cronExpr = buildCronExpression(config.checkIntervalMinutes);
  const task = cron.schedule(cronExpr, async () => {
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
  });

  bot.launch().catch((err) => {
    console.error('❌ Telegram bot error:', err.message);
    process.exit(1);
  });
  console.log(
    `🤖 Job Matcher Bot aktif! Auto-check berjalan setiap ${config.checkIntervalMinutes} menit (cron: "${cronExpr}").`
  );

  const shutdown = (signal) => {
    console.log(`\nMenerima ${signal}, mematikan bot...`);
    task.stop();
    bot.stop(signal);
    db.close();
    process.exit(0);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('❌ Gagal menjalankan bot:', err.message);
  process.exit(1);
});
