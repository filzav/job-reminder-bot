import {
  buildApplicationKeyboard,
  escapeHtml,
  formatLocalDateTime,
  getTimezoneLabel,
  joinLinesWithinLimit,
  parseReminderDateTime,
  truncate,
} from '../../formatters.js';

export function registerApplicationReminderHandlers(bot, { db, detail, tzOffset }) {
  const tzLabel = getTimezoneLabel(tzOffset);

  const sendRemindersView = async (ctx) => {
    const list = db.listUpcomingReminders(ctx.chat.id, 20);
    const user = db.ensureUser(ctx.chat.id);
    const lines = [
      '⏰ <b>Daftar Pengingat Aktif</b>',
      `<i>Auto follow-up Applied: ${user.followup_days > 0 ? `${user.followup_days} hari` : 'Nonaktif'} (/followupdays)</i>`,
      '',
    ];
    if (list.length === 0) {
      lines.push('Belum ada pengingat khusus. Tambah dengan:\n<code>/remindapp &lt;id&gt; YYYY-MM-DD HH:MM catatan</code>');
    } else {
      for (const app of list) {
        const company = app.company ? ` — ${escapeHtml(truncate(app.company, 50))}` : '';
        const note = app.reminder_note ? `\n<i>${escapeHtml(truncate(app.reminder_note, 100))}</i>` : '';
        lines.push(
          `<b>[${app.id}]</b> ${escapeHtml(formatLocalDateTime(app.reminder_at, tzOffset))}\n${escapeHtml(truncate(app.title, 70))}${company}${note}`
        );
      }
    }
    return ctx.reply(joinLinesWithinLimit(lines), { parse_mode: 'HTML' });
  };

  bot.command('remindapp', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/remindapp(@\w+)?\s*/i, '').trim();
    const clearMatch = raw.match(/^(\d+)\s+(-|clear|hapus)$/i);
    if (clearMatch) {
      const appId = Number.parseInt(clearMatch[1], 10);
      const updated = db.clearApplicationReminder(ctx.chat.id, appId);
      if (!updated) {
        return ctx.reply(`❌ Lamaran ID <code>${appId}</code> tidak ditemukan.`, {
          parse_mode: 'HTML',
        });
      }
      return ctx.reply(`🗑️ Pengingat untuk lamaran #${appId} dihapus.`);
    }

    const match = raw.match(/^(\d+)\s+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?)(?:\s+([\s\S]+))?$/);
    if (!match) {
      return ctx.reply(
        [
          `Format pengingat (waktu <b>${escapeHtml(tzLabel)}</b>):`,
          '<code>/remindapp &lt;id&gt; YYYY-MM-DD [HH:MM] [catatan]</code>',
          '',
          'Contoh:',
          '<code>/remindapp 1 2026-12-24 14:00 Interview User</code>',
          '<code>/remindapp 2 2026-12-27 Follow-up HR</code>',
          '<code>/remindapp 1 -</code> <i>(hapus pengingat)</i>',
        ].join('\n'),
        { parse_mode: 'HTML' }
      );
    }

    const appId = Number.parseInt(match[1], 10);
    const iso = parseReminderDateTime(match[2], tzOffset);
    if (!iso) {
      return ctx.reply('❌ Format tanggal/jam tidak valid. Gunakan <code>YYYY-MM-DD</code> atau <code>YYYY-MM-DD HH:MM</code>.', {
        parse_mode: 'HTML',
      });
    }

    const updated = db.setApplicationReminder(ctx.chat.id, appId, iso, match[3] || '');
    if (!updated) {
      return ctx.reply(`❌ Lamaran ID <code>${appId}</code> tidak ditemukan.`, { parse_mode: 'HTML' });
    }
    const pastNote =
      Date.parse(iso) <= Date.now()
        ? '\n<i>⚠️ Waktu ini sudah lewat — pengingat akan segera dikirim pada siklus berikutnya.</i>'
        : '';
    await ctx.reply(
      `⏰ <b>Pengingat diset untuk Lamaran #${updated.id}!</b>\nWaktu: ${escapeHtml(formatLocalDateTime(updated.reminder_at, tzOffset))}${pastNote}\n\n${detail(updated)}`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(updated),
      }
    );
  });

  bot.command('reminders', (ctx) => sendRemindersView(ctx));

  bot.action('nav:reminders', async (ctx) => {
    await ctx.answerCbQuery();
    await sendRemindersView(ctx);
  });

  bot.command('followupdays', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/followupdays(@\w+)?\s*/i, '').trim();
    const num = /^\d+$/.test(arg) ? Number.parseInt(arg, 10) : NaN;
    if (!arg || Number.isNaN(num) || num < 0 || num > 90) {
      const user = db.ensureUser(ctx.chat.id);
      return ctx.reply(
        `⏰ Auto follow-up saat ini: <b>${user.followup_days > 0 ? `${user.followup_days} hari` : 'Nonaktif'}</b>.\nUbah dengan <code>/followupdays 7</code> (isi <code>0</code> untuk mematikan).`,
        { parse_mode: 'HTML' }
      );
    }
    const saved = db.setUserFollowupDays(ctx.chat.id, num);
    await ctx.reply(
      saved > 0
        ? `✅ Bot akan mengingatkan follow-up untuk lamaran berstatus <b>Applied</b> setelah <b>${saved} hari</b>.`
        : '🔕 Pengingat auto follow-up dinonaktifkan.',
      { parse_mode: 'HTML' }
    );
  });
}
