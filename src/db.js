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

function escapeLikePattern(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

export class BotDatabase {
  constructor(dbPath = './data/bot.db', defaultThreshold = 70) {
    this.isMemory = dbPath === ':memory:';
    const resolvedPath = this.isMemory ? dbPath : path.resolve(dbPath);
    if (!this.isMemory) {
      const dir = path.dirname(resolvedPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(resolvedPath);
    if (!this.isMemory) {
      try {
        fs.chmodSync(resolvedPath, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod (e.g. Windows)
      }
    }
    this.defaultThreshold = defaultThreshold;
    this.init();
  }

  init() {
    this.db.exec(`PRAGMA busy_timeout = 5000;`);
    if (!this.isMemory) {
      this.db.exec(`PRAGMA journal_mode = WAL;`);
    }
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

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_apps_chat_status_updated
        ON applications(chat_id, status, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_apps_chat_updated
        ON applications(chat_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_apps_reminder_due
        ON applications(reminder_sent, reminder_at);
      CREATE INDEX IF NOT EXISTS idx_apps_followup_due
        ON applications(status, followup_reminded_at);
      CREATE INDEX IF NOT EXISTS idx_seen_jobs_source
        ON seen_jobs(source_id);
    `);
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
    {
      jobKey = null,
      title,
      company = '',
      location = '',
      url = '',
      matchScore = null,
      status = 'applied',
      notes = '',
      appliedAt = null,
      updatedAt = null,
    }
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
    const finalAppliedAt = appliedAt || now;
    const finalUpdatedAt = updatedAt || finalAppliedAt;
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
        finalAppliedAt,
        finalUpdatedAt
      );
    return {
      created: true,
      application: this.getApplicationById(id, result.lastInsertRowid),
    };
  }

  createApplicationsBatch(chatId, records = []) {
    this.ensureUser(chatId);
    const id = String(chatId);
    const existingRows = this.db
      .prepare(`SELECT job_key, title, company, url FROM applications WHERE chat_id = ?`)
      .all(id);

    const seenKeys = new Set();
    const seenUrls = new Set();
    const seenCompanyTitles = new Set();

    for (const row of existingRows) {
      if (row.job_key) seenKeys.add(row.job_key);
      const normUrl = normalizeUrlForCompare(row.url);
      if (normUrl) seenUrls.add(normUrl);
      const normTitle = normalizeTextForCompare(row.title);
      const normCompany = normalizeTextForCompare(row.company);
      if (normTitle) seenCompanyTitles.add(`${normCompany}::${normTitle}`);
    }

    const insertStmt = this.db.prepare(
      `INSERT INTO applications
       (chat_id, job_key, title, company, location, url, match_score, status, notes, applied_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const now = new Date().toISOString();
    let added = 0;
    let skipped = 0;
    let failed = 0;

    this.db.exec('BEGIN');
    try {
      for (const rec of records) {
        const title = String(rec?.title || '').trim();
        if (!title) {
          failed += 1;
          continue;
        }
        const company = String(rec.company || '').trim();
        const location = String(rec.location || '').trim();
        const cleanUrl = String(rec.url || '').trim().replace(/#.*$/, '');
        const normUrl = normalizeUrlForCompare(cleanUrl);
        const normTitle = normalizeTextForCompare(title);
        const normCompany = normalizeTextForCompare(company);
        const pairKey = `${normCompany}::${normTitle}`;
        const jobKey = rec.jobKey || null;

        if (
          (jobKey && seenKeys.has(jobKey)) ||
          (normUrl && seenUrls.has(normUrl)) ||
          seenCompanyTitles.has(pairKey)
        ) {
          skipped += 1;
          continue;
        }

        const appliedAt = rec.appliedAt || now;
        const updatedAt = rec.updatedAt || appliedAt;
        insertStmt.run(
          id,
          jobKey,
          title,
          company,
          location,
          cleanUrl,
          rec.matchScore ?? null,
          String(rec.status || 'applied').trim().toLowerCase(),
          String(rec.notes || '').trim(),
          appliedAt,
          updatedAt
        );

        if (jobKey) seenKeys.add(jobKey);
        if (normUrl) seenUrls.add(normUrl);
        seenCompanyTitles.add(pairKey);
        added += 1;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { added, skipped, failed };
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
    const q = `%${escapeLikePattern(String(query || '').trim())}%`;
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE chat_id = ?
           AND (
             title LIKE ? ESCAPE '\\' COLLATE NOCASE
             OR company LIKE ? ESCAPE '\\' COLLATE NOCASE
             OR location LIKE ? ESCAPE '\\' COLLATE NOCASE
             OR notes LIKE ? ESCAPE '\\' COLLATE NOCASE
             OR url LIKE ? ESCAPE '\\' COLLATE NOCASE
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

    // Intentionally keep updated_at intact so scheduling a reminder does not reorder /apps
    this.db
      .prepare(
        `UPDATE applications
         SET reminder_at = ?, reminder_note = ?, reminder_sent = 0
         WHERE chat_id = ? AND id = ?`
      )
      .run(reminderAtIso, String(reminderNote || '').trim(), id, aid);
    return this.getApplicationById(id, aid);
  }

  clearApplicationReminder(chatId, appId) {
    const id = String(chatId);
    const aid = Number(appId);
    const existing = this.getApplicationById(id, aid);
    if (!existing) return null;

    this.db
      .prepare(
        `UPDATE applications
         SET reminder_at = NULL, reminder_note = '', reminder_sent = 0
         WHERE chat_id = ? AND id = ?`
      )
      .run(id, aid);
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
    return this.db
      .prepare(
        `SELECT a.*, u.followup_days
         FROM applications a
         JOIN users u ON u.chat_id = a.chat_id
         WHERE a.status = 'applied'
           AND a.followup_reminded_at IS NULL
           AND u.followup_days > 0
           AND julianday(?) - julianday(a.applied_at) >= u.followup_days
         ORDER BY a.applied_at ASC`
      )
      .all(nowIso);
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
    return this.updateApplication(chatId, appId, {
      status,
      ...(notes !== undefined ? { notes } : {}),
    });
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
    const resetFollowup = existing.status !== 'applied' && nextStatus === 'applied';
    const nextFollowupRemindedAt = resetFollowup ? null : existing.followup_reminded_at;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE applications
         SET title = ?, company = ?, location = ?, url = ?, match_score = ?, status = ?, notes = ?, followup_reminded_at = ?, updated_at = ?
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
        nextFollowupRemindedAt,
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
