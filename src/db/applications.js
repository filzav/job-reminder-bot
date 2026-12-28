import { normalizeUrlForCompare } from '../jobScraper.js';

function normalizeTextForCompare(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function escapeLikePattern(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

export const applicationMethods = {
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

    // Fast SQL check for exact case-insensitive title+company before scanning URLs in JS
    if (normTitle) {
      const byPair = this.db
        .prepare(
          `SELECT * FROM applications
           WHERE chat_id = ?
             AND LOWER(TRIM(title)) = ?
             AND LOWER(TRIM(company)) = ?
           ORDER BY id ASC
           LIMIT 1`
        )
        .get(id, normTitle, normCompany);
      if (byPair) return byPair;
    }

    const rows = this.db
      .prepare(`SELECT id, title, company, url FROM applications WHERE chat_id = ? ORDER BY id ASC`)
      .all(id);

    for (const row of rows) {
      if (normUrl && row.url && normalizeUrlForCompare(row.url) === normUrl) {
        return this.getApplicationById(id, row.id);
      }
      if (
        normTitle &&
        normalizeTextForCompare(row.title) === normTitle &&
        normalizeTextForCompare(row.company) === normCompany
      ) {
        return this.getApplicationById(id, row.id);
      }
    }

    return null;
  },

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
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      throw new Error('Judul posisi tidak boleh kosong.');
    }
    this.ensureUser(chatId);
    const id = String(chatId);
    const cleanUrl = String(url || '').trim().replace(/#.*$/, '');
    const existing = this.findDuplicateApplication(id, {
      jobKey,
      title: cleanTitle,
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
        cleanTitle,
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
  },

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
  },

  getApplicationById(chatId, appId) {
    return this.db
      .prepare(`SELECT * FROM applications WHERE chat_id = ? AND id = ?`)
      .get(String(chatId), Number(appId));
  },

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
  },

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
  },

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
  },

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
  },

  updateApplicationStatus(chatId, appId, status, notes = undefined) {
    return this.updateApplication(chatId, appId, {
      status,
      ...(notes !== undefined ? { notes } : {}),
    });
  },

  updateApplicationNotes(chatId, appId, notes) {
    return this.updateApplication(chatId, appId, { notes });
  },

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
        ? String(updates.status).trim().toLowerCase() || existing.status
        : existing.status;
    let nextScore = existing.match_score;
    if (updates.matchScore !== undefined) {
      if (updates.matchScore === null || updates.matchScore === '') {
        nextScore = null;
      } else {
        const parsedScore = Number(updates.matchScore);
        if (Number.isNaN(parsedScore)) {
          throw new Error('Skor kecocokan harus berupa angka 0–100.');
        }
        nextScore = Math.min(100, Math.max(0, Math.round(parsedScore)));
      }
    }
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
  },

  removeApplication(chatId, appId) {
    const result = this.db
      .prepare(`DELETE FROM applications WHERE chat_id = ? AND id = ?`)
      .run(String(chatId), Number(appId));
    return result.changes > 0;
  },
};
