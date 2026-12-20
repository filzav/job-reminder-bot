import { Markup } from 'telegraf';
import {
  APPLICATION_STATUSES,
  MAX_TELEGRAM_MSG_LEN,
  normalizeApplicationStatus,
} from '../../constants.js';
import {
  buildApplicationKeyboard,
  buildDeleteConfirmKeyboard,
  escapeHtml,
  formatShortDate,
  isValidHttpUrl,
  truncate,
} from '../../formatters.js';
import { editMessageIgnoreNotModified } from '../../helpers.js';

export function registerApplicationCrudHandlers(
  bot,
  { db, pendingEdits, detail, renderAppsPage }
) {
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

  bot.action(/^appspage:([a-z]+):(\d+)$/, async (ctx) => {
    const rawFilter = ctx.match[1];
    const page = Number.parseInt(ctx.match[2], 10);
    const statusFilter = rawFilter === 'all' ? null : normalizeApplicationStatus(rawFilter);
    const { text, extra } = renderAppsPage(ctx.chat.id, statusFilter, page);
    await ctx.answerCbQuery();
    await editMessageIgnoreNotModified(ctx, text, extra, 'ganti halaman /apps');
  });

  bot.action(/^appdel:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran sudah dihapus sebelumnya.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    await editMessageIgnoreNotModified(
      ctx,
      `⚠️ <b>Yakin mau hapus Lamaran #${app.id}?</b>\n💼 ${escapeHtml(truncate(app.title, 100))}${app.company ? ` — ${escapeHtml(truncate(app.company, 80))}` : ''}`,
      {
        parse_mode: 'HTML',
        reply_markup: buildDeleteConfirmKeyboard(app.id),
      },
      'tampilkan konfirmasi hapus'
    );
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
}
