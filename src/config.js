import 'dotenv/config';

function parseIntWithDefault(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

export const config = {
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  geminiMinDelayMs: Math.max(0, parseIntWithDefault(process.env.GEMINI_MIN_DELAY_MS, 4500)),
  geminiMaxRetries: Math.max(0, parseIntWithDefault(process.env.GEMINI_MAX_RETRIES, 2)),
  checkIntervalMinutes: Math.max(1, parseIntWithDefault(process.env.CHECK_INTERVAL_MINUTES, 30)),
  defaultMatchThreshold: Math.min(100, Math.max(0, parseIntWithDefault(process.env.DEFAULT_MATCH_THRESHOLD, 70))),
  dbPath: process.env.DB_PATH || './data/bot.db',
  maxJobsPerSource: Math.max(1, parseIntWithDefault(process.env.MAX_JOBS_PER_SOURCE, 15)),
};

export function validateConfig() {
  const missing = [];
  if (!config.telegramBotToken) missing.push('TELEGRAM_BOT_TOKEN');
  if (!config.geminiApiKey) missing.push('GEMINI_API_KEY');
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
      `Copy .env.example to .env and fill in your credentials.`
    );
  }
}
