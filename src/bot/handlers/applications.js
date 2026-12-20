import { Markup } from 'telegraf';
import { GeminiQuotaExhaustedError } from '../../matcher.js';
import { parseBatchPipeLines, serializeApplicationsCsv } from '../../csvUtils.js';
import {
  APPLICATION_STATUSES,
  APPS_PAGE_SIZE,
  EDITABLE_FIELDS,
  MAX_TELEGRAM_MSG_LEN,
  PENDING_EDIT_TTL_MS,
  normalizeApplicationEditField,
  normalizeApplicationStatus,
} from '../constants.js';
import {
  buildApplicationKeyboard,
  buildAppsListKeyboard,
  buildDeleteConfirmKeyboard,
  buildEditFieldKeyboard,
  escapeHtml,
  formatApplicationDetail,
  formatApplicationList,
  formatLocalDateTime,
  formatShortDate,
  getTimezoneLabel,
  isValidHttpUrl,
  parseReminderDateTime,
  truncate,
} from '../formatters.js';
import {
  applyApplicationFieldEdit,
  formatImportSummary,
  getPendingEdit,
  importBatchItems,
  safeEditMessage,
  sendChatActionSafe,
} from '../helpers.js';

export function registerApplicationHandlers(bot, { db, matcher, pendingEdits, tzOffset }) {
  const tzLabel = getTimezoneLabel(tzOffset);
  const detail = (app) => formatApplicationDetail(app, tzOffset);

  const renderAppsPage = (chatId, statusFilter = null, page = 1) => {
    const totalCount = db.countApplications(chatId, statusFilter);
    const totalPages = Math.max(1, Math.ceil(totalCount / APPS_PAGE_SIZE));
    const safePage = Math.min(totalPages, Math.max(1, page));
    const offset = (safePage - 1) * APPS_PAGE_SIZE;
    const apps = db.listApplications(chatId, statusFilter, APPS_PAGE_SIZE, offset);
    const counts = db.getApplicationCountsByStatus(chatId);
    const text = formatApplicationList(apps, statusFilter, counts, {
      page: safePage,
      totalPages,
      totalCount,
      offsetHours: tzOffset,
    });
    const extra = {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    const replyMarkup = buildAppsListKeyboard(apps, statusFilter, safePage, totalPages, counts);
    if (replyMarkup) extra.reply_markup = replyMarkup;
    return { text, extra };
  };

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
    return ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
  };

  const generateAndReplyCoverLetter = async (ctx, job) => {
    const user = db.ensureUser(ctx.chat.id);
    if (!user.cv_text) {
      return ctx.reply(
        '❌ Upload CV kamu dulu ya (kirim PDF/DOCX/TXT) sebelum membuat draft cover letter.'
      );
    }

    await sendChatActionSafe(ctx, 'typing');
    const statusMsg = await ctx.reply(
      `✍️ Membuat draft cover letter untuk <b>${escapeHtml(truncate(job.title, 100))}</b>...`,
      { parse_mode: 'HTML' }
    );

    try {
      const draft = await matcher.draftCoverLetter(user.cv_text, job, user.preferences || '');
      if (!draft) {
        throw new Error('Gemini mengembalikan teks kosong.');
      }
      const headerLines = [`✍️ <b>Draft Cover Letter · ${escapeHtml(truncate(job.title, 100))}</b>`];
      if (job.company) headerLines.push(escapeHtml(truncate(job.company, 80)));
      headerLines.push('', `<blockquote>${escapeHtml(truncate(draft, 3500))}</blockquote>`);
      await safeEditMessage(
        ctx,
        ctx.chat.id,
        statusMsg.message_id,
        headerLines.join('\n'),
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    } catch (err) {
      const msg =
        err instanceof GeminiQuotaExhaustedError
          ? err.message
          : `Gagal membuat draft cover letter: ${err.message}`;
      await safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, `❌ ${escapeHtml(msg)}`, {
        parse_mode: 'HTML',
      });
    }
  };

  bot.command('apply', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/apply(@\w+)?\s*/i, '').trim();
    if (!raw) {
      return ctx.reply(
        [
          'Format tambah lamaran manual:',
          '<code>/apply Posisi | Perusahaan | https://url-opsional</code>',
          '',
          'Contoh:',
          '<code>/apply Senior QA Engineer | Acme Corp | https://acme.com/jobs/1</code>',
          '<i>(Atau cukup klik tombol <b>✅ Tandai Applied</b> langsung di notifikasi lowongan.)</i>',
        ].join('\n'),
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    }

    const parts = raw.split('|').map((p) => p.trim());
    const title = parts[0] || '';
    const company = parts[1] || '';
    const url = parts[2] || '';
    if (!title) {
      return ctx.reply('❌ Judul posisi wajib diisi.');
    }
    if (url && !isValidHttpUrl(url)) {
      return ctx.reply('❌ URL tidak valid. Pastikan diawali <code>https://</code> atau kosongkan saja.', {
        parse_mode: 'HTML',
      });
    }

    const { created, application } = db.createApplication(ctx.chat.id, { title, company, url });
    const header = created
      ? ''
      : `ℹ️ <b>Lamaran ini sudah ada di daftar kamu (#${application.id})</b> — tidak ditambahkan ulang.\n\n`;
    await ctx.reply(`${header}${detail(application)}`, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildApplicationKeyboard(application),
    });
  });

  bot.command('apps', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/apps(@\w+)?\s*/i, '').trim();
    let statusFilter = null;
    if (arg) {
      statusFilter = normalizeApplicationStatus(arg);
      if (!statusFilter) {
        const list = Object.keys(APPLICATION_STATUSES).join(', ');
        return ctx.reply(
          `❌ Status "<code>${escapeHtml(arg)}</code>" tidak dikenal.\nStatus yang tersedia: <code>${list}</code>`,
          { parse_mode: 'HTML' }
        );
      }
    }

    const { text, extra } = renderAppsPage(ctx.chat.id, statusFilter, 1);
    await ctx.reply(text, extra);
  });

  bot.command('searchapp', async (ctx) => {
    const query = ctx.message.text.replace(/^\/searchapp(@\w+)?\s*/i, '').trim();
    if (!query) {
      return ctx.reply(
        'Format: <code>/searchapp &lt;kata kunci&gt;</code>\nContoh: <code>/searchapp Ireland</code> atau <code>/searchapp Stockbit</code>',
        { parse_mode: 'HTML' }
      );
    }

    const apps = db.searchApplications(ctx.chat.id, query, 20);
    if (apps.length === 0) {
      return ctx.reply(`🔎 Tidak ada lamaran yang cocok dengan "<b>${escapeHtml(query)}</b>".`, {
        parse_mode: 'HTML',
      });
    }

    const lines = [`🔎 <b>Hasil Pencarian "${escapeHtml(query)}" (${apps.length}):</b>`, ''];
    for (const app of apps) {
      const meta = APPLICATION_STATUSES[app.status] || { label: app.status, emoji: '📌' };
      const companyText = app.company ? ` — ${escapeHtml(truncate(app.company, 60))}` : '';
      lines.push(
        `<b>[${app.id}]</b> ${meta.emoji} ${escapeHtml(truncate(app.title, 80))}${companyText}\n    └ <i>${escapeHtml(meta.label)}</i> • ${escapeHtml(formatShortDate(app.updated_at))}`
      );
    }
    const quickRows = [];
    const topApps = apps.slice(0, 10);
    for (let i = 0; i < topApps.length; i += 5) {
      quickRows.push(
        topApps.slice(i, i + 5).map((a) => Markup.button.callback(`#${a.id}`, `appview:${a.id}`))
      );
    }
    await ctx.reply(lines.join('\n').slice(0, MAX_TELEGRAM_MSG_LEN), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: Markup.inlineKeyboard(quickRows).reply_markup,
    });
  });

  bot.command('exportapps', async (ctx) => {
    const apps = db.listApplications(ctx.chat.id, null, 10_000, 0);
    if (apps.length === 0) {
      return ctx.reply('ℹ️ Belum ada lamaran untuk di-export.');
    }
    await sendChatActionSafe(ctx, 'upload_document');
    const csv = serializeApplicationsCsv(apps);
    const today = new Date().toISOString().slice(0, 10);
    await ctx.replyWithDocument(
      { source: Buffer.from(csv, 'utf8'), filename: `applications-${today}.csv` },
      { caption: `📦 Backup ${apps.length} lamaran (${today}).` }
    );
  });

  bot.command('importapps', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/importapps(@\w+)?\s*/i, '').trim();
    if (!raw) {
      return ctx.reply(
        [
          '📥 <b>Cara Import Batch Lamaran</b>',
          '',
          '<b>Cara 1 — Upload file .CSV</b> (misal hasil <code>/exportapps</code>) langsung ke chat ini.',
          '',
          '<b>Cara 2 — Kirim teks multi-baris:</b>',
          '<code>/importapps',
          'QA Engineer | Stockbit | Jakarta | https://... | interview | Selesai HR',
          'SDET | Fiserv | Dublin | https://... | applied | Prioritas',
          '</code>',
          '<i>Format kolom: Posisi | Perusahaan | Lokasi | URL | Status | Catatan (duplikat otomatis dilewati).</i>',
        ].join('\n'),
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    }

    const stats = importBatchItems(db, ctx.chat.id, parseBatchPipeLines(raw));
    await ctx.reply(formatImportSummary(stats), { parse_mode: 'HTML' });
  });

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
    await ctx.reply(
      `⏰ <b>Pengingat diset untuk Lamaran #${updated.id}!</b>\nWaktu: ${escapeHtml(formatLocalDateTime(updated.reminder_at, tzOffset))}\n\n${detail(updated)}`,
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

  bot.command('app', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/app(@\w+)?\s*/i, '').trim();
    if (!/^\d+$/.test(arg)) {
      return ctx.reply('Format: <code>/app &lt;id&gt;</code> (lihat ID di /apps).', {
        parse_mode: 'HTML',
      });
    }
    const app = db.getApplicationById(ctx.chat.id, Number.parseInt(arg, 10));
    if (!app) {
      return ctx.reply(`❌ Lamaran ID <code>${arg}</code> tidak ditemukan.`, { parse_mode: 'HTML' });
    }
    await ctx.reply(detail(app), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildApplicationKeyboard(app),
    });
  });

  bot.command('appstatus', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/appstatus(@\w+)?\s*/i, '').trim();
    const match = raw.match(/^(\d+)\s+(\S+)(?:\s+([\s\S]+))?$/);
    if (!match) {
      const list = Object.keys(APPLICATION_STATUSES).join(', ');
      return ctx.reply(
        `Format: <code>/appstatus &lt;id&gt; &lt;status&gt; [catatan]</code>\nStatus: <code>${list}</code>\nContoh: <code>/appstatus 1 interview Jadwal Selasa jam 14:00</code>`,
        { parse_mode: 'HTML' }
      );
    }

    const appId = Number.parseInt(match[1], 10);
    const status = normalizeApplicationStatus(match[2]);
    const notes = match[3] !== undefined ? match[3].trim() : undefined;
    if (!status) {
      const list = Object.keys(APPLICATION_STATUSES).join(', ');
      return ctx.reply(
        `❌ Status "<code>${escapeHtml(match[2])}</code>" tidak dikenal.\nStatus yang tersedia: <code>${list}</code>`,
        { parse_mode: 'HTML' }
      );
    }

    const updated = db.updateApplicationStatus(ctx.chat.id, appId, status, notes);
    if (!updated) {
      return ctx.reply(`❌ Lamaran ID <code>${appId}</code> tidak ditemukan.`, { parse_mode: 'HTML' });
    }
    await ctx.reply(detail(updated), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildApplicationKeyboard(updated),
    });
  });

  bot.command('appnote', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/appnote(@\w+)?\s*/i, '').trim();
    const match = raw.match(/^(\d+)\s+([\s\S]+)$/);
    if (!match) {
      return ctx.reply(
        'Format: <code>/appnote &lt;id&gt; &lt;catatan&gt;</code>\nContoh: <code>/appnote 1 User interview bareng CTO Jumat</code>',
        { parse_mode: 'HTML' }
      );
    }

    const appId = Number.parseInt(match[1], 10);
    const updated = db.updateApplicationNotes(ctx.chat.id, appId, match[2]);
    if (!updated) {
      return ctx.reply(`❌ Lamaran ID <code>${appId}</code> tidak ditemukan.`, { parse_mode: 'HTML' });
    }
    await ctx.reply(detail(updated), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildApplicationKeyboard(updated),
    });
  });

  bot.command('editapp', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/editapp(@\w+)?\s*/i, '').trim();
    const match = raw.match(/^(\d+)\s+(\S+)\s+([\s\S]+)$/);
    if (!match) {
      return ctx.reply(
        [
          'Format edit lamaran:',
          '<code>/editapp &lt;id&gt; &lt;field&gt; &lt;nilai baru&gt;</code>',
          '',
          'Field yang bisa diedit:',
          '• <code>title</code> / <code>posisi</code> / <code>rename</code>',
          '• <code>company</code> / <code>perusahaan</code>',
          '• <code>location</code> / <code>lokasi</code>',
          '• <code>url</code> / <code>link</code>',
          '• <code>notes</code> / <code>catatan</code>',
          '• <code>score</code> / <code>skor</code> (0–100)',
          '• <code>status</code>',
          '',
          'Contoh:',
          '<code>/editapp 1 title Senior QA Engineer</code>',
          '<code>/editapp 1 lokasi Jakarta (Hybrid)</code>',
          '<code>/editapp 1 catatan -</code> <i>(kirim <code>-</code> untuk mengosongkan field opsional)</i>',
        ].join('\n'),
        { parse_mode: 'HTML' }
      );
    }

    const appId = Number.parseInt(match[1], 10);
    const field = normalizeApplicationEditField(match[2]);
    if (!field) {
      return ctx.reply(
        `❌ Field "<code>${escapeHtml(match[2])}</code>" tidak dikenal.\nPilihan: <code>title, company, location, url, notes, score, status</code>`,
        { parse_mode: 'HTML' }
      );
    }

    const { error, application } = applyApplicationFieldEdit(db, ctx.chat.id, appId, field, match[3]);
    if (error) {
      return ctx.reply(`❌ ${escapeHtml(error)}`, { parse_mode: 'HTML' });
    }

    pendingEdits.delete(String(ctx.chat.id));
    await ctx.reply(
      `✅ <b>${EDITABLE_FIELDS[field].label} lamaran #${application.id} diperbarui!</b>\n\n${detail(application)}`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(application),
      }
    );
  });

  bot.command('cancel', async (ctx) => {
    if (pendingEdits.delete(String(ctx.chat.id))) {
      return ctx.reply('❌ Edit lamaran dibatalkan.');
    }
    return ctx.reply('ℹ️ Tidak ada proses edit yang sedang berjalan.');
  });

  bot.command('delapp', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/delapp(@\w+)?\s*/i, '').trim();
    if (!/^\d+$/.test(arg)) {
      return ctx.reply('Format: <code>/delapp &lt;id&gt;</code> (lihat ID di /apps).', {
        parse_mode: 'HTML',
      });
    }
    const id = Number.parseInt(arg, 10);
    const app = db.getApplicationById(ctx.chat.id, id);
    if (!app) {
      return ctx.reply(`❌ Lamaran ID <code>${id}</code> tidak ditemukan.`, { parse_mode: 'HTML' });
    }
    pendingEdits.delete(String(ctx.chat.id));
    await ctx.reply(
      `⚠️ <b>Yakin mau hapus Lamaran #${app.id}?</b>\n💼 ${escapeHtml(truncate(app.title, 100))}${app.company ? ` — ${escapeHtml(truncate(app.company, 80))}` : ''}`,
      {
        parse_mode: 'HTML',
        reply_markup: buildDeleteConfirmKeyboard(app.id),
      }
    );
  });

  // Inline actions
  bot.action(/^apply:([a-f0-9]{16,40})$/, async (ctx) => {
    const jobKey = ctx.match[1];
    const seen = db.getSeenJobByKey(ctx.chat.id, jobKey);
    if (!seen) {
      return ctx.answerCbQuery(
        'Data lowongan lama tidak ditemukan. Simpan manual pakai /apply Posisi | Perusahaan',
        { show_alert: true }
      );
    }

    const { created, application } = db.createApplication(ctx.chat.id, {
      jobKey,
      title: seen.title,
      company: seen.company,
      url: seen.url,
      matchScore: seen.match_score,
    });

    await ctx.answerCbQuery(
      created
        ? `✅ Disimpan ke daftar lamaran (#${application.id})!`
        : `ℹ️ Sudah pernah ditandai Applied (#${application.id}).`
    );

    const buttons = [];
    if (isValidHttpUrl(seen.url)) {
      buttons.push([Markup.button.url('🔗 Buka Lowongan', seen.url)]);
    }
    buttons.push([
      Markup.button.callback(`📌 Kelola (#${application.id})`, `appview:${application.id}`),
      Markup.button.callback('✍️ Cover Letter', `cljob:${jobKey}`),
    ]);
    try {
      await ctx.editMessageReplyMarkup(Markup.inlineKeyboard(buttons).reply_markup);
    } catch (err) {
      console.error('[Bot] Gagal update tombol applied:', err.message);
    }
  });

  bot.action(/^appview:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    await ctx.reply(detail(app), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildApplicationKeyboard(app),
    });
  });

  bot.action(/^appst:(\d+):([a-z]+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const status = normalizeApplicationStatus(ctx.match[2]);
    if (!status) {
      return ctx.answerCbQuery('Status tidak valid.', { show_alert: true });
    }

    const updated = db.updateApplicationStatus(ctx.chat.id, appId, status);
    if (!updated) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    const meta = APPLICATION_STATUSES[status];
    await ctx.answerCbQuery(`Status diubah ke ${meta.emoji} ${meta.label}`);
    try {
      await ctx.editMessageText(detail(updated), {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(updated),
      });
    } catch (err) {
      if (!String(err.message).includes('not modified')) {
        console.error('[Bot] Gagal update kartu lamaran:', err.message);
      }
    }
  });

  bot.action(/^appedit:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    try {
      await ctx.editMessageText(
        `✏️ <b>Pilih data yang mau diedit untuk Lamaran #${app.id}:</b>\n\n${detail(app)}`,
        {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: buildEditFieldKeyboard(app.id),
        }
      );
    } catch (err) {
      if (!String(err.message).includes('not modified')) {
        console.error('[Bot] Gagal membuka menu edit:', err.message);
      }
    }
  });

  bot.action(/^appback:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    pendingEdits.delete(String(ctx.chat.id));
    await ctx.answerCbQuery();
    try {
      await ctx.editMessageText(detail(app), {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(app),
      });
    } catch (err) {
      if (!String(err.message).includes('not modified')) {
        console.error('[Bot] Gagal kembali ke kartu lamaran:', err.message);
      }
    }
  });

  bot.action(/^apppick:(\d+):(title|company|location|url|notes|matchScore)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const field = ctx.match[2];
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    const meta = EDITABLE_FIELDS[field];
    pendingEdits.set(String(ctx.chat.id), {
      appId,
      field,
      expiresAt: Date.now() + PENDING_EDIT_TTL_MS,
    });
    await ctx.answerCbQuery(`Kirim nilai baru untuk ${meta.label}`);
    const clearTip = meta.optional ? '\n<i>(Kirim <code>-</code> untuk mengosongkan.)</i>' : '';
    await ctx.reply(
      `✏️ Kirim nilai baru untuk <b>${escapeHtml(meta.label)}</b> lamaran <b>#${app.id}</b> (${escapeHtml(truncate(app.title, 80))}).${clearTip}\nKetik /cancel untuk batal.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.action(/^appspage:([a-z]+):(\d+)$/, async (ctx) => {
    const rawFilter = ctx.match[1];
    const page = Number.parseInt(ctx.match[2], 10);
    const statusFilter = rawFilter === 'all' ? null : normalizeApplicationStatus(rawFilter);
    const { text, extra } = renderAppsPage(ctx.chat.id, statusFilter, page);
    await ctx.answerCbQuery();
    try {
      await ctx.editMessageText(text, extra);
    } catch (err) {
      if (!String(err.message).includes('not modified')) {
        console.error('[Bot] Gagal ganti halaman /apps:', err.message);
      }
    }
  });

  bot.action(/^cljob:([a-f0-9]{16,40})$/, async (ctx) => {
    const jobKey = ctx.match[1];
    const seen = db.getSeenJobByKey(ctx.chat.id, jobKey);
    if (!seen) {
      return ctx.answerCbQuery('Data lowongan lama tidak ditemukan.', { show_alert: true });
    }
    await ctx.answerCbQuery('Menyiapkan draft cover letter...');
    await generateAndReplyCoverLetter(ctx, {
      title: seen.title,
      company: seen.company,
      url: seen.url,
    });
  });

  bot.action(/^clapp:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    await ctx.answerCbQuery('Menyiapkan draft cover letter...');
    await generateAndReplyCoverLetter(ctx, {
      title: app.title,
      company: app.company,
      location: app.location,
      url: app.url,
      description: app.notes || '',
    });
  });

  bot.action(/^appdel:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran sudah dihapus sebelumnya.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    try {
      await ctx.editMessageText(
        `⚠️ <b>Yakin mau hapus Lamaran #${app.id}?</b>\n💼 ${escapeHtml(truncate(app.title, 100))}${app.company ? ` — ${escapeHtml(truncate(app.company, 80))}` : ''}`,
        {
          parse_mode: 'HTML',
          reply_markup: buildDeleteConfirmKeyboard(app.id),
        }
      );
    } catch (err) {
      if (!String(err.message).includes('not modified')) {
        console.error('[Bot] Gagal tampilkan konfirmasi hapus:', err.message);
      }
    }
  });

  bot.action(/^appdelconfirm:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const removed = db.removeApplication(ctx.chat.id, appId);
    if (!removed) {
      return ctx.answerCbQuery('Lamaran sudah dihapus sebelumnya.', { show_alert: true });
    }
    pendingEdits.delete(String(ctx.chat.id));
    await ctx.answerCbQuery(`Lamaran #${appId} dihapus.`);
    try {
      await ctx.editMessageText(`🗑️ Lamaran ID <code>${appId}</code> berhasil dihapus.`, {
        parse_mode: 'HTML',
      });
    } catch (err) {
      console.error('[Bot] Gagal edit pesan hapus lamaran:', err.message);
    }
  });

  // Capture text reply for interactive application editing
  bot.on('text', async (ctx, next) => {
    const text = ctx.message?.text || '';
    if (text.startsWith('/')) {
      return next();
    }
    const key = String(ctx.chat.id);
    const pending = getPendingEdit(pendingEdits, key);
    if (!pending) {
      return next();
    }

    const { error, application } = applyApplicationFieldEdit(
      db,
      ctx.chat.id,
      pending.appId,
      pending.field,
      text
    );
    if (error) {
      return ctx.reply(`❌ ${escapeHtml(error)}\nCoba kirim lagi atau ketik /cancel untuk batal.`, {
        parse_mode: 'HTML',
      });
    }

    pendingEdits.delete(key);
    const label = EDITABLE_FIELDS[pending.field]?.label || pending.field;
    await ctx.reply(
      `✅ <b>${escapeHtml(label)} lamaran #${application.id} diperbarui!</b>\n\n${detail(application)}`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(application),
      }
    );
  });
}
