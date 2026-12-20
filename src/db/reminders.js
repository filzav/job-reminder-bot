export const reminderMethods = {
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
  },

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
  },

  listUpcomingReminders(chatId, limit = 20) {
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE chat_id = ? AND reminder_at IS NOT NULL AND reminder_sent = 0
         ORDER BY reminder_at ASC
         LIMIT ?`
      )
      .all(String(chatId), Number(limit));
  },

  getDueCustomReminders(nowIso = new Date().toISOString()) {
    return this.db
      .prepare(
        `SELECT * FROM applications
         WHERE reminder_at IS NOT NULL AND reminder_sent = 0 AND reminder_at <= ?
         ORDER BY reminder_at ASC`
      )
      .all(nowIso);
  },

  markReminderSent(appId) {
    this.db
      .prepare(`UPDATE applications SET reminder_sent = 1 WHERE id = ?`)
      .run(Number(appId));
  },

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
  },

  markFollowupReminded(appId, nowIso = new Date().toISOString()) {
    this.db
      .prepare(`UPDATE applications SET followup_reminded_at = ? WHERE id = ?`)
      .run(nowIso, Number(appId));
  },
};
