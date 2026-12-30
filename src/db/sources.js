import { normalizeUrlForCompare } from '../jobScraper.js';

export const sourceMethods = {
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
  },

  listJobSources(chatId) {
    return this.db
      .prepare(`SELECT * FROM job_sources WHERE chat_id = ? ORDER BY id ASC`)
      .all(String(chatId));
  },

  replaceJobSourceUrl(chatId, sourceId, newUrl, label = null) {
    const id = String(chatId);
    const sid = Number(sourceId);
    const existing = this.db
      .prepare(`SELECT * FROM job_sources WHERE chat_id = ? AND id = ?`)
      .get(id, sid);
    if (!existing) return { updated: false, reason: 'not_found' };

    const cleanUrl = String(newUrl || '').trim().replace(/#.*$/, '');
    const comparable = normalizeUrlForCompare(cleanUrl);
    const duplicate = this.listJobSources(id).find(
      (s) => s.id !== sid && normalizeUrlForCompare(s.url) === comparable
    );
    if (duplicate) {
      return { updated: false, reason: 'duplicate', source: duplicate };
    }

    const nextLabel = label || new URL(cleanUrl).hostname;
    this.db
      .prepare(
        `UPDATE job_sources
         SET url = ?, label = ?, source_type = 'auto', last_error = NULL, consecutive_errors = 0, error_alerted = 0
         WHERE chat_id = ? AND id = ?`
      )
      .run(cleanUrl, nextLabel, id, sid);
    return {
      updated: true,
      source: this.db.prepare(`SELECT * FROM job_sources WHERE id = ?`).get(sid),
    };
  },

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
  },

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
  },

  markSourceErrorAlerted(sourceId) {
    this.db
      .prepare(`UPDATE job_sources SET error_alerted = 1 WHERE id = ?`)
      .run(Number(sourceId));
  },

  isJobSeen(chatId, jobKey) {
    const row = this.db
      .prepare(`SELECT id FROM seen_jobs WHERE chat_id = ? AND job_key = ?`)
      .get(String(chatId), jobKey);
    return Boolean(row);
  },

  getSeenJobByKey(chatId, jobKey) {
    return this.db
      .prepare(`SELECT * FROM seen_jobs WHERE chat_id = ? AND job_key = ?`)
      .get(String(chatId), jobKey);
  },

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
  },

  resetSeenJobs(chatId) {
    const result = this.db
      .prepare(`DELETE FROM seen_jobs WHERE chat_id = ?`)
      .run(String(chatId));
    return result.changes;
  },
};
