export const userMethods = {
  ensureUser(chatId) {
    const id = String(chatId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO users (chat_id, match_threshold, created_at) VALUES (?, ?, ?)`
      )
      .run(id, this.defaultThreshold, now);
    return this.getUser(id);
  },

  getUser(chatId) {
    return this.db
      .prepare(`SELECT * FROM users WHERE chat_id = ?`)
      .get(String(chatId));
  },

  getAllActiveUsers() {
    return this.db
      .prepare(`SELECT * FROM users WHERE cv_text IS NOT NULL AND LENGTH(TRIM(cv_text)) > 0`)
      .all();
  },

  saveUserCv(chatId, { text, filename, summary }) {
    this.ensureUser(chatId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE users
         SET cv_text = ?, cv_filename = ?, cv_summary = ?, cv_updated_at = ?
         WHERE chat_id = ?`
      )
      .run(text, filename || 'cv.txt', summary || null, now, String(chatId));
    return this.getUser(chatId);
  },

  setMatchThreshold(chatId, threshold) {
    this.ensureUser(chatId);
    const clamped = Math.min(100, Math.max(0, Math.round(Number(threshold))));
    this.db
      .prepare(`UPDATE users SET match_threshold = ? WHERE chat_id = ?`)
      .run(clamped, String(chatId));
    return clamped;
  },

  setUserFilters(chatId, { includeKeywords, excludeKeywords } = {}) {
    const user = this.ensureUser(chatId);
    const nextInclude =
      includeKeywords !== undefined ? String(includeKeywords).trim() : user.include_keywords || '';
    const nextExclude =
      excludeKeywords !== undefined ? String(excludeKeywords).trim() : user.exclude_keywords || '';
    this.db
      .prepare(`UPDATE users SET include_keywords = ?, exclude_keywords = ? WHERE chat_id = ?`)
      .run(nextInclude, nextExclude, String(chatId));
    return this.getUser(chatId);
  },

  setUserPreferences(chatId, preferences) {
    this.ensureUser(chatId);
    this.db
      .prepare(`UPDATE users SET preferences = ? WHERE chat_id = ?`)
      .run(String(preferences || '').trim(), String(chatId));
    return this.getUser(chatId);
  },

  setUserFollowupDays(chatId, days) {
    this.ensureUser(chatId);
    const clamped = Math.min(90, Math.max(0, Math.round(Number(days))));
    this.db
      .prepare(`UPDATE users SET followup_days = ? WHERE chat_id = ?`)
      .run(clamped, String(chatId));
    return clamped;
  },

  setUserAutoBackup(chatId, enabled) {
    this.ensureUser(chatId);
    const flag = enabled ? 1 : 0;
    this.db
      .prepare(`UPDATE users SET auto_backup_enabled = ? WHERE chat_id = ?`)
      .run(flag, String(chatId));
    return Boolean(flag);
  },

  getUsersDueWeeklyBackup(backupDays = 7, nowIso = new Date().toISOString()) {
    const days = Math.max(1, Number(backupDays) || 7);
    return this.db
      .prepare(
        `SELECT u.chat_id, u.last_backup_at, COUNT(a.id) AS app_count
         FROM users u
         JOIN applications a ON a.chat_id = u.chat_id
         WHERE u.auto_backup_enabled = 1
           AND (
             u.last_backup_at IS NULL
             OR julianday(u.last_backup_at) IS NULL
             OR julianday(?) - julianday(u.last_backup_at) >= ?
           )
         GROUP BY u.chat_id
         ORDER BY u.created_at ASC`
      )
      .all(nowIso, days);
  },

  markUserBackupSent(chatId, nowIso = new Date().toISOString()) {
    this.db
      .prepare(`UPDATE users SET last_backup_at = ? WHERE chat_id = ?`)
      .run(nowIso, String(chatId));
  },

  getUserStats(chatId) {
    const id = String(chatId);
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM job_sources WHERE chat_id = ?) AS sourcesCount,
           (SELECT COUNT(*) FROM seen_jobs WHERE chat_id = ?) AS seenCount,
           (SELECT COUNT(*) FROM seen_jobs WHERE chat_id = ? AND notified = 1) AS matchedCount,
           (SELECT COUNT(*) FROM applications WHERE chat_id = ?) AS applicationsCount`
      )
      .get(id, id, id, id);
    return {
      sourcesCount: row.sourcesCount,
      seenCount: row.seenCount,
      matchedCount: row.matchedCount,
      applicationsCount: row.applicationsCount,
    };
  },
};
