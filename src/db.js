import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeUrlForCompare } from './jobScraper.js';

function normalizeTextForCompare(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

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

      CREATE TABLE IF NOT EXISTS applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        job_key TEXT,
        title TEXT NOT NULL,
        company TEXT DEFAULT '',
        location TEXT DEFAULT '',
        url TEXT DEFAULT '',
        match_score INTEGER,
        status TEXT NOT NULL DEFAULT 'applied',
        notes TEXT DEFAULT '',
        applied_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(chat_id, job_key),
        FOREIGN KEY (chat_id) REFERENCES users(chat_id) ON DELETE CASCADE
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
    const id = String(chatId);
    const cleanUrl = url.trim().replace(/#.*$/, '');
    const comparable = normalizeUrlForCompare(cleanUrl);
    const existingSources = this.listJobSources(id);
    const duplicate = existingSources.find((s) => normalizeUrlForCompare(s.url) === comparable);
    if (duplicate) {
      return { added: false, source: duplicate };
    }

    const now = new Date().toISOString();
    try {
      const result = this.db
        .prepare(
          `INSERT INTO job_sources (chat_id, url, label, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(id, cleanUrl, label || new URL(cleanUrl).hostname, now);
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
            .get(id, cleanUrl),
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

  getSeenJobByKey(chatId, jobKey) {
    return this.db
      .prepare(`SELECT * FROM seen_jobs WHERE chat_id = ? AND job_key = ?`)
      .get(String(chatId), jobKey);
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
    const applicationsCount = this.db
      .prepare(`SELECT COUNT(*) AS count FROM applications WHERE chat_id = ?`)
      .get(id).count;
    return { sourcesCount, seenCount, matchedCount, applicationsCount };
  }

  findDuplicateApplication(chatId, { jobKey = null, title = '', company = '', url = '' } = {}) {
    const id = String(chatId);
    if (jobKey) {
      const byKey = this.db
        .prepare(`SELECT * FROM applications WHERE chat_id = ? AND job_key = ?`)
        .get(id, jobKey);
      if (byKey) return byKey;
    }

    const normUrl = normalizeUrlForCompare(url);
    const normTitle = normalizeTextForCompare(title);
    const normCompany = normalizeTextForCompare(company);

    const rows = this.db
      .prepare(`SELECT * FROM applications WHERE chat_id = ? ORDER BY id ASC`)
      .all(id);

    for (const row of rows) {
      if (normUrl && row.url && normalizeUrlForCompare(row.url) === normUrl) {
        return row;
      }
      if (
        normTitle &&
        normalizeTextForCompare(row.title) === normTitle &&
        normalizeTextForCompare(row.company) === normCompany
      ) {
        return row;
      }
    }

    return null;
  }

  createApplication(
    chatId,
    { jobKey = null, title, company = '', location = '', url = '', matchScore = null, status = 'applied', notes = '' }
  ) {
    this.ensureUser(chatId);
    const id = String(chatId);
    const cleanUrl = String(url || '').trim().replace(/#.*$/, '');
    const existing = this.findDuplicateApplication(id, {
      jobKey,
      title,
      company,
      url: cleanUrl,
    });
    if (existing) {
      return { created: false, application: existing };
    }

    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO applications
         (chat_id, job_key, title, company, location, url, match_score, status, notes, applied_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        jobKey,
        String(title || '').trim(),
        String(company || '').trim(),
        String(location || '').trim(),
        cleanUrl,
        matchScore ?? null,
        String(status || 'applied').trim().toLowerCase(),
        String(notes || '').trim(),
        now,
        now
      );
    return {
      created: true,
      application: this.getApplicationById(id, result.lastInsertRowid),
    };
  }

  getApplicationById(chatId, appId) {
    return this.db
      .prepare(`SELECT * FROM applications WHERE chat_id = ? AND id = ?`)
      .get(String(chatId), Number(appId));
  }

  listApplications(chatId, statusFilter = null, limit = 30) {
    const id = String(chatId);
    if (statusFilter) {
      return this.db
        .prepare(
          `SELECT * FROM applications
           WHERE chat_id = ? AND status = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT ?`
        )
        .all(id, String(statusFilter).toLowerCase(), Number(limit));
    }
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE chat_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`
      )
      .all(id, Number(limit));
  }

  getApplicationCountsByStatus(chatId) {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM applications
         WHERE chat_id = ?
         GROUP BY status`
      )
      .all(String(chatId));
    const counts = {};
    for (const row of rows) {
      counts[row.status] = row.count;
    }
    return counts;
  }

  updateApplicationStatus(chatId, appId, status, notes = undefined) {
    const id = String(chatId);
    const aid = Number(appId);
    const existing = this.getApplicationById(id, aid);
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextNotes = notes === undefined ? existing.notes : String(notes).trim();
    this.db
      .prepare(
        `UPDATE applications
         SET status = ?, notes = ?, updated_at = ?
         WHERE chat_id = ? AND id = ?`
      )
      .run(String(status).toLowerCase(), nextNotes, now, id, aid);
    return this.getApplicationById(id, aid);
  }

  updateApplicationNotes(chatId, appId, notes) {
    return this.updateApplication(chatId, appId, { notes });
  }

  updateApplication(chatId, appId, updates = {}) {
    const id = String(chatId);
    const aid = Number(appId);
    const existing = this.getApplicationById(id, aid);
    if (!existing) return null;

    const nextTitle =
      updates.title !== undefined ? String(updates.title).trim() : existing.title;
    if (!nextTitle) {
      throw new Error('Judul posisi tidak boleh kosong.');
    }

    const nextCompany =
      updates.company !== undefined ? String(updates.company).trim() : existing.company;
    const nextLocation =
      updates.location !== undefined ? String(updates.location).trim() : existing.location;
    const nextUrl =
      updates.url !== undefined
        ? String(updates.url).trim().replace(/#.*$/, '')
        : existing.url;
    const nextNotes =
      updates.notes !== undefined ? String(updates.notes).trim() : existing.notes;
    const nextStatus =
      updates.status !== undefined
        ? String(updates.status).trim().toLowerCase()
        : existing.status;
    const nextScore =
      updates.matchScore !== undefined ? updates.matchScore : existing.match_score;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE applications
         SET title = ?, company = ?, location = ?, url = ?, match_score = ?, status = ?, notes = ?, updated_at = ?
         WHERE chat_id = ? AND id = ?`
      )
      .run(
        nextTitle,
        nextCompany,
        nextLocation,
        nextUrl,
        nextScore ?? null,
        nextStatus,
        nextNotes,
        now,
        id,
        aid
      );
    return this.getApplicationById(id, aid);
  }

  removeApplication(chatId, appId) {
    const result = this.db
      .prepare(`DELETE FROM applications WHERE chat_id = ? AND id = ?`)
      .run(String(chatId), Number(appId));
    return result.changes > 0;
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
