import {
  APPLICATION_STATUSES,
  EDITABLE_FIELDS,
  PENDING_EDIT_TTL_MS,
  normalizeApplicationEditField,
  normalizeApplicationStatus,
} from '../../constants.js';
import {
  buildApplicationKeyboard,
  buildEditFieldKeyboard,
  escapeHtml,
  truncate,
} from '../../formatters.js';
import {
  applyApplicationFieldEdit,
  editMessageIgnoreNotModified,
  getPendingEdit,
  pruneExpiredPendingEdits,
} from '../../helpers.js';

export function registerApplicationEditorHandlers(bot, { db, pendingEdits, detail }) {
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
    await editMessageIgnoreNotModified(
      ctx,
      detail(updated),
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(updated),
      },
      'update kartu lamaran'
    );
  });

  bot.action(/^appedit:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    await editMessageIgnoreNotModified(
      ctx,
      `✏️ <b>Pilih data yang mau diedit untuk Lamaran #${app.id}:</b>\n\n${detail(app)}`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildEditFieldKeyboard(app.id),
      },
      'membuka menu edit'
    );
  });

  bot.action(/^appback:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    pendingEdits.delete(String(ctx.chat.id));
    await ctx.answerCbQuery();
    await editMessageIgnoreNotModified(
      ctx,
      detail(app),
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(app),
      },
      'kembali ke kartu lamaran'
    );
  });

  bot.action(/^apppick:(\d+):(title|company|location|url|notes|matchScore)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const field = ctx.match[2];
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    const meta = EDITABLE_FIELDS[field];
    pruneExpiredPendingEdits(pendingEdits);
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
