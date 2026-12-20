import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class BotDatabase {
  constructor(dbPath = './data/bot.db', defaultThreshold = 70) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.defaultThreshold = defaultThreshold;
    this.init();
  }

  init() {
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS users (
        chat_id TEXT PRIMARY KEY,
        cv_text TEXT,
        cv_filename TEXT,
        cv_summary TEXT,
        cv_updated_at TEXT,
        match_threshold INTEGER NOT NULL DEFAULT 70,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS job_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        url TEXT NOT NULL,
        label TEXT,
        source_type TEXT DEFAULT 'auto',
        last_checked_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(chat_id, url),
        FOREIGN KEY (chat_id) REFERENCES users(chat_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS seen_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        source_id INTEGER,
        job_key TEXT NOT NULL,
        title TEXT,
        company TEXT,
        url TEXT,
        match_score INTEGER,
        notified INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(chat_id, job_key),
        FOREIGN KEY (chat_id) REFERENCES users(chat_id) ON DELETE CASCADE,
        FOREIGN KEY (source_id) REFERENCES job_sources(id) ON DELETE CASCADE
      );
    `);
  }

  ensureUser(chatId) {
    const id = String(chatId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO users (chat_id, match_threshold, created_at) VALUES (?, ?, ?)`
      )
      .run(id, this.defaultThreshold, now);
    return this.getUser(id);
  }

  getUser(chatId) {
    return this.db
      .prepare(`SELECT * FROM users WHERE chat_id = ?`)
      .get(String(chatId));
  }

  getAllActiveUsers() {
    return this.db
      .prepare(`SELECT * FROM users WHERE cv_text IS NOT NULL AND LENGTH(TRIM(cv_text)) > 0`)
      .all();
  }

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
  }

  setMatchThreshold(chatId, threshold) {
    this.ensureUser(chatId);
    const clamped = Math.min(100, Math.max(0, Math.round(Number(threshold))));
    this.db
      .prepare(`UPDATE users SET match_threshold = ? WHERE chat_id = ?`)
      .run(clamped, String(chatId));
    return clamped;
  }

  addJobSource(chatId, url, label = null) {
    this.ensureUser(chatId);
    const normalizedUrl = url.trim();
    const now = new Date().toISOString();
    try {
      const result = this.db
        .prepare(
          `INSERT INTO job_sources (chat_id, url, label, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(String(chatId), normalizedUrl, label || new URL(normalizedUrl).hostname, now);
      return {
        added: true,
        source: this.db
          .prepare(`SELECT * FROM job_sources WHERE id = ?`)
          .get(result.lastInsertRowid),
      };
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return {
          added: false,
          source: this.db
            .prepare(`SELECT * FROM job_sources WHERE chat_id = ? AND url = ?`)
            .get(String(chatId), normalizedUrl),
        };
      }
      throw err;
    }
  }

  listJobSources(chatId) {
    return this.db
      .prepare(`SELECT * FROM job_sources WHERE chat_id = ? ORDER BY id ASC`)
      .all(String(chatId));
  }

  removeJobSource(chatId, sourceId) {
    const id = String(chatId);
    const sid = Number(sourceId);
    const result = this.db
      .prepare(`DELETE FROM job_sources WHERE chat_id = ? AND id = ?`)
      .run(id, sid);
    if (result.changes > 0) {
      // Also clean up seen_jobs for existing SQLite DBs created before the source_id FK existed
      this.db
        .prepare(`DELETE FROM seen_jobs WHERE chat_id = ? AND source_id = ?`)
        .run(id, sid);
      return true;
    }
    return false;
  }

  updateSourceStatus(sourceId, { sourceType = null, error = null }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE job_sources
         SET source_type = COALESCE(?, source_type),
             last_checked_at = ?,
             last_error = ?
         WHERE id = ?`
      )
      .run(sourceType, now, error, Number(sourceId));
  }

  isJobSeen(chatId, jobKey) {
    const row = this.db
      .prepare(`SELECT id FROM seen_jobs WHERE chat_id = ? AND job_key = ?`)
      .get(String(chatId), jobKey);
    return Boolean(row);
  }

  markJobSeen(chatId, { sourceId, jobKey, title, company, url, matchScore, notified }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO seen_jobs
         (chat_id, source_id, job_key, title, company, url, match_score, notified, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(chatId),
        sourceId ?? null,
        jobKey,
        title || '',
        company || '',
        url || '',
        matchScore ?? null,
        notified ? 1 : 0,
        now
      );
  }

  getUserStats(chatId) {
    const id = String(chatId);
    const sourcesCount = this.db
      .prepare(`SELECT COUNT(*) AS count FROM job_sources WHERE chat_id = ?`)
      .get(id).count;
    const seenCount = this.db
      .prepare(`SELECT COUNT(*) AS count FROM seen_jobs WHERE chat_id = ?`)
      .get(id).count;
    const matchedCount = this.db
      .prepare(`SELECT COUNT(*) AS count FROM seen_jobs WHERE chat_id = ? AND notified = 1`)
      .get(id).count;
    return { sourcesCount, seenCount, matchedCount };
  }

  resetSeenJobs(chatId) {
    const result = this.db
      .prepare(`DELETE FROM seen_jobs WHERE chat_id = ?`)
      .run(String(chatId));
    return result.changes;
  }

  close() {
    this.db.close();
  }
}
