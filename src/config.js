import 'dotenv/config';

export const config = {
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  checkIntervalMinutes: Math.max(1, parseInt(process.env.CHECK_INTERVAL_MINUTES || '30', 10) || 30),
  defaultMatchThreshold: Math.min(100, Math.max(0, parseInt(process.env.DEFAULT_MATCH_THRESHOLD || '70', 10) || 70)),
  dbPath: process.env.DB_PATH || './data/bot.db',
  maxJobsPerSource: Math.max(1, parseInt(process.env.MAX_JOBS_PER_SOURCE || '15', 10) || 15),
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
