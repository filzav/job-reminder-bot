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

    // Safe additive migrations for existing databases
    this.addColumnIfMissing('users', 'include_keywords', "TEXT DEFAULT ''");
    this.addColumnIfMissing('users', 'exclude_keywords', "TEXT DEFAULT ''");
    this.addColumnIfMissing('users', 'preferences', "TEXT DEFAULT ''");
    this.addColumnIfMissing('users', 'followup_days', 'INTEGER NOT NULL DEFAULT 7');

    this.addColumnIfMissing('job_sources', 'consecutive_errors', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('job_sources', 'error_alerted', 'INTEGER NOT NULL DEFAULT 0');

    this.addColumnIfMissing('applications', 'reminder_at', 'TEXT');
    this.addColumnIfMissing('applications', 'reminder_note', "TEXT DEFAULT ''");
    this.addColumnIfMissing('applications', 'reminder_sent', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('applications', 'followup_reminded_at', 'TEXT');
  }

  addColumnIfMissing(table, column, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    const exists = cols.some((c) => c.name === column);
    if (!exists) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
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
  }

  setUserPreferences(chatId, preferences) {
    this.ensureUser(chatId);
    this.db
      .prepare(`UPDATE users SET preferences = ? WHERE chat_id = ?`)
      .run(String(preferences || '').trim(), String(chatId));
    return this.getUser(chatId);
  }

  setUserFollowupDays(chatId, days) {
    this.ensureUser(chatId);
    const clamped = Math.min(90, Math.max(0, Math.round(Number(days))));
    this.db
      .prepare(`UPDATE users SET followup_days = ? WHERE chat_id = ?`)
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
    const sid = Number(sourceId);
    if (error) {
      this.db
        .prepare(
          `UPDATE job_sources
           SET source_type = COALESCE(?, source_type),
               last_checked_at = ?,
               last_error = ?,
               consecutive_errors = COALESCE(consecutive_errors, 0) + 1
           WHERE id = ?`
        )
        .run(sourceType, now, error, sid);
    } else {
      this.db
        .prepare(
          `UPDATE job_sources
           SET source_type = COALESCE(?, source_type),
               last_checked_at = ?,
               last_error = NULL,
               consecutive_errors = 0,
               error_alerted = 0
           WHERE id = ?`
        )
        .run(sourceType, now, sid);
    }
    return this.db.prepare(`SELECT * FROM job_sources WHERE id = ?`).get(sid);
  }

  markSourceErrorAlerted(sourceId) {
    this.db
      .prepare(`UPDATE job_sources SET error_alerted = 1 WHERE id = ?`)
      .run(Number(sourceId));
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

  countApplications(chatId, statusFilter = null) {
    const id = String(chatId);
    if (statusFilter) {
      return this.db
        .prepare(`SELECT COUNT(*) AS count FROM applications WHERE chat_id = ? AND status = ?`)
        .get(id, String(statusFilter).toLowerCase()).count;
    }
    return this.db
      .prepare(`SELECT COUNT(*) AS count FROM applications WHERE chat_id = ?`)
      .get(id).count;
  }

  listApplications(chatId, statusFilter = null, limit = 30, offset = 0) {
    const id = String(chatId);
    if (statusFilter) {
      return this.db
        .prepare(
          `SELECT * FROM applications
           WHERE chat_id = ? AND status = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .all(id, String(statusFilter).toLowerCase(), Number(limit), Number(offset));
    }
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE chat_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(id, Number(limit), Number(offset));
  }

  searchApplications(chatId, query, limit = 20) {
    const q = `%${String(query || '').trim()}%`;
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE chat_id = ?
           AND (
             title LIKE ? COLLATE NOCASE
             OR company LIKE ? COLLATE NOCASE
             OR location LIKE ? COLLATE NOCASE
             OR notes LIKE ? COLLATE NOCASE
             OR url LIKE ? COLLATE NOCASE
           )
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`
      )
      .all(String(chatId), q, q, q, q, q, Number(limit));
  }

  setApplicationReminder(chatId, appId, reminderAtIso, reminderNote = '') {
    const id = String(chatId);
    const aid = Number(appId);
    const existing = this.getApplicationById(id, aid);
    if (!existing) return null;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE applications
         SET reminder_at = ?, reminder_note = ?, reminder_sent = 0, updated_at = ?
         WHERE chat_id = ? AND id = ?`
      )
      .run(reminderAtIso, String(reminderNote || '').trim(), now, id, aid);
    return this.getApplicationById(id, aid);
  }

  clearApplicationReminder(chatId, appId) {
    const id = String(chatId);
    const aid = Number(appId);
    const existing = this.getApplicationById(id, aid);
    if (!existing) return null;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE applications
         SET reminder_at = NULL, reminder_note = '', reminder_sent = 0, updated_at = ?
         WHERE chat_id = ? AND id = ?`
      )
      .run(now, id, aid);
    return this.getApplicationById(id, aid);
  }

  listUpcomingReminders(chatId, limit = 20) {
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE chat_id = ? AND reminder_at IS NOT NULL AND reminder_sent = 0
         ORDER BY reminder_at ASC
         LIMIT ?`
      )
      .all(String(chatId), Number(limit));
  }

  getDueCustomReminders(nowIso = new Date().toISOString()) {
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE reminder_at IS NOT NULL AND reminder_sent = 0 AND reminder_at <= ?
         ORDER BY reminder_at ASC`
      )
      .all(nowIso);
  }

  markReminderSent(appId) {
    this.db
      .prepare(`UPDATE applications SET reminder_sent = 1 WHERE id = ?`)
      .run(Number(appId));
  }

  getDueFollowupApplications(nowIso = new Date().toISOString()) {
    const nowMs = Date.parse(nowIso);
    const rows = this.db
      .prepare(
        `SELECT a.*, u.followup_days
         FROM applications a
         JOIN users u ON u.chat_id = a.chat_id
         WHERE a.status = 'applied'
           AND a.followup_reminded_at IS NULL
           AND u.followup_days > 0`
      )
      .all();

    return rows.filter((row) => {
      const appliedMs = Date.parse(row.applied_at);
      if (Number.isNaN(appliedMs)) return false;
      const thresholdMs = row.followup_days * 24 * 60 * 60 * 1000;
      return nowMs - appliedMs >= thresholdMs;
    });
  }

  markFollowupReminded(appId, nowIso = new Date().toISOString()) {
    this.db
      .prepare(`UPDATE applications SET followup_reminded_at = ? WHERE id = ?`)
      .run(nowIso, Number(appId));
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
