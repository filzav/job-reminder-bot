import { Markup } from 'telegraf';
import { parseCvBuffer, normalizeText } from '../../cvParser.js';
import { checkUserJobs } from '../../monitor.js';
import { assertSafePublicUrl, probeJobSource } from '../../jobScraper.js';
import { parseCsvRecords } from '../../csvUtils.js';
import { MAX_CV_BYTES } from '../constants.js';
import {
  buildMainMenuKeyboard,
  escapeHtml,
  joinLinesWithinLimit,
  truncate,
} from '../formatters.js';
import {
  downloadTelegramFile,
  formatImportSummary,
  importBatchItems,
  isClearToken,
  pruneExpiredPendingEdits,
  safeEditMessage,
  sendChatActionSafe,
} from '../helpers.js';

const FEED_SWAP_TTL_MS = 30 * 60_000;

export function registerCoreHandlers(
  bot,
  { db, matcher, config, notifyUser, notifySourceError, probeSource = probeJobSource }
) {
  const pendingFeedSwaps = new Map();
  const sendSourcesView = async (ctx) => {
    const sources = db.listJobSources(ctx.chat.id);
    if (sources.length === 0) {
      return ctx.reply(
        'ℹ️ Belum ada URL lowongan yang didaftarkan.\nTambahkan dengan:\n<code>/addurl https://weworkremotely.com/remote-jobs.rss</code>',
        { parse_mode: 'HTML' }
      );
    }

    const lines = [`🌐 <b>URL Sumber (${sources.length})</b>`, ''];
    for (const s of sources) {
      const errs = s.consecutive_errors || 0;
      const badge = s.last_error
        ? errs >= 3
          ? `🔴 Gagal ${errs}×`
          : '🟡 Error'
        : s.last_checked_at
        ? '🟢 Aktif'
        : '⚪ Baru';
      const detail = s.last_error
        ? ` — ${escapeHtml(truncate(s.last_error, 60))}`
        : s.source_type && s.source_type !== 'auto'
        ? ` · ${escapeHtml(s.source_type.toUpperCase())}`
        : '';
      lines.push(`<b>[${s.id}]</b> ${escapeHtml(s.url)}\n<i>${badge}${detail}</i>`);
    }
    lines.push('', '<i>Hapus dengan <code>/delurl &lt;id&gt;</code> · Tambah dengan <code>/addurl &lt;url&gt;</code></i>');
    return ctx.reply(joinLinesWithinLimit(lines), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  };

  const sendFiltersView = async (ctx) => {
    const user = db.ensureUser(ctx.chat.id);
    const backupDays = config.autoBackupDays ?? 7;
    const backupStatus =
      backupDays <= 0
        ? 'Nonaktif (global)'
        : user.auto_backup_enabled
        ? `Aktif (${backupDays} hari)`
        : 'Nonaktif';
    return ctx.reply(
      [
        '🎛️ <b>Filter & Preferensi</b>',
        '',
        `Include: ${user.include_keywords ? `<code>${escapeHtml(user.include_keywords)}</code>` : '<i>semua lolos</i>'}`,
        `Exclude (judul): ${user.exclude_keywords ? `<code>${escapeHtml(user.exclude_keywords)}</code>` : '<i>tidak diatur</i>'}`,
        `Preferensi AI: ${user.preferences ? `<blockquote>${escapeHtml(truncate(user.preferences, 600))}</blockquote>` : '<i>tidak diatur</i>'}`,
        `Auto follow-up: <b>${user.followup_days > 0 ? `${user.followup_days} hari` : 'Nonaktif'}</b>`,
        `Auto-backup CSV: <b>${backupStatus}</b>`,
        '',
        '<i>Contoh ubah (kirim <code>-</code> untuk hapus):</i>',
        '<code>/filterinclude qa, sdet, automation</code>',
        '<code>/filterexclude intern, sales, designer</code>',
        '<code>/prefs Visa sponsorship Europe, senior QA</code>',
        '<code>/followupdays 7</code>',
        '<code>/autobackup off</code>',
      ].join('\n'),
      { parse_mode: 'HTML' }
    );
  };

  const sendStatusView = async (ctx) => {
    const user = db.ensureUser(ctx.chat.id);
    const stats = db.getUserStats(ctx.chat.id);
    const appCounts = db.getApplicationCountsByStatus(ctx.chat.id);
    const funnelParts = [
      appCounts.applied ? `📨 ${appCounts.applied}` : '',
      appCounts.screening ? `📞 ${appCounts.screening}` : '',
      appCounts.test ? `🧪 ${appCounts.test}` : '',
      appCounts.interview ? `🗣️ ${appCounts.interview}` : '',
      appCounts.offer ? `🎉 ${appCounts.offer}` : '',
    ].filter(Boolean);

    const lines = [
      '📊 <b>Status Bot</b>',
      '',
      `${user.cv_text ? '✅' : '⬜'} CV: ${user.cv_text ? `<code>${escapeHtml(truncate(user.cv_filename || 'cv', 40))}</code>` : '<i>belum diupload</i>'}`,
      `${stats.sourcesCount > 0 ? '✅' : '⬜'} Sumber: <b>${stats.sourcesCount}</b> URL`,
      `${user.include_keywords ? '✅' : '⬜'} Filter keyword: ${user.include_keywords ? 'aktif' : '<i>opsional (/filterinclude)</i>'}`,
      '',
      `🎯 Threshold: <b>${user.match_threshold}/100</b> · ⏱️ Tiap <b>${config.checkIntervalMinutes}m</b>`,
      `🔎 Dicek: <b>${stats.seenCount}</b> · 🔥 Cocok: <b>${stats.matchedCount}</b> · 📨 Lamaran: <b>${stats.applicationsCount ?? 0}</b>`,
    ];
    if (funnelParts.length > 0) {
      lines.push(`Pipeline aktif: ${funnelParts.join('  ')}`);
    }

    return ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      reply_markup: buildMainMenuKeyboard(),
    });
  };

  const runCheckFlow = async (ctx) => {
    const user = db.ensureUser(ctx.chat.id);
    if (!user.cv_text) {
      return ctx.reply(
        '❌ Upload CV kamu dulu ya (kirim file PDF/DOCX/TXT ke chat ini) sebelum mulai scan lowongan.'
      );
    }

    const sources = db.listJobSources(ctx.chat.id);
    if (sources.length === 0) {
      return ctx.reply(
        '❌ Belum ada URL lowongan yang terdaftar. Tambah dulu pakai <code>/addurl &lt;url&gt;</code>.',
        { parse_mode: 'HTML' }
      );
    }

    await sendChatActionSafe(ctx, 'typing');
    const statusMsg = await ctx.reply(
      `🔎 Mengecek <b>${sources.length}</b> sumber lowongan...`,
      { parse_mode: 'HTML' }
    );

    const result = await checkUserJobs(ctx.chat.id, {
      db,
      matcher,
      notify: notifyUser,
      notifySourceError,
      maxJobsPerSource: config.maxJobsPerSource,
      maxFetchBytes: config.maxFetchBytes,
    });

    if (result.skipped && result.reason === 'already_running') {
      return safeEditMessage(
        ctx,
        ctx.chat.id,
        statusMsg.message_id,
        '⏳ Pengecekan untuk akun kamu masih berjalan, tunggu sebentar ya.'
      );
    }

    const lines = [
      '✅ <b>Pengecekan selesai!</b>',
      `• Sumber dicek: ${result.sourcesChecked}`,
      `• Lowongan baru dianalisis: ${result.newJobsEvaluated}`,
      `• Lowongan cocok (notif dikirim): ${result.matchesFound}`,
    ];
    if (result.filteredOutCount > 0) {
      lines.push(`• Terfilter sebelum AI (hemat kuota): ${result.filteredOutCount}`);
    }

    if (result.quotaExhausted) {
      lines.push(
        '',
        '⏸️ <b>Scan dihentikan sementara karena kuota harian Gemini habis.</b>\nCoba kurangi <code>MAX_JOBS_PER_SOURCE</code> atau naikkan <code>CHECK_INTERVAL_MINUTES</code> di <code>.env</code>.'
      );
    }

    if (result.sourceErrors.length > 0) {
      lines.push('', '⚠️ <b>Beberapa sumber gagal diakses:</b>');
      for (const e of result.sourceErrors.slice(0, 5)) {
        lines.push(`• ${escapeHtml(truncate(e.url, 150))}: ${escapeHtml(truncate(e.error, 250))}`);
      }
    }

    if (result.notifyErrors?.length > 0) {
      lines.push('', '⚠️ <b>Beberapa notifikasi gagal dikirim (akan dicoba ulang):</b>');
      for (const e of result.notifyErrors.slice(0, 5)) {
        lines.push(`• ${escapeHtml(truncate(e.title, 120))}: ${escapeHtml(truncate(e.error, 200))}`);
      }
    }

    return safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, lines.join('\n'), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  };

  bot.start(async (ctx) => {
    db.ensureUser(ctx.chat.id);
    await ctx.reply(
      [
        '👋 <b>Halo! Aku Job Matcher Bot.</b>',
        'Pantau halaman karir otomatis, cocokkan lowongan dengan CV pakai Gemini AI, dan kelola seluruh lamaranmu langsung di Telegram.',
        '',
        '<b>Mulai cepat:</b>',
        '1. Kirim file CV kamu (<b>PDF / DOCX / TXT</b>)',
        '2. Tambah URL pantau: <code>/addurl https://contoh.com/careers</code>',
        '3. Atau langsung <b>paste link 1 lowongan</b> (<code>/review &lt;url&gt;</code>) untuk rekomendasi instan',
        `4. Tap <b>Scan Lowongan</b> — auto-scan tiap <b>${config.checkIntervalMinutes} menit</b>`,
      ].join('\n'),
      { parse_mode: 'HTML', reply_markup: buildMainMenuKeyboard() }
    );
  });

  bot.help(async (ctx) => {
    await ctx.reply(
      [
        '📖 <b>Daftar Perintah Job Matcher Bot</b>',
        '',
        '📄 <b>Upload CV</b> — Kirim langsung file PDF / DOCX / TXT ke chat ini',
        '<code>/setcv &lt;teks CV&gt;</code> — Simpan CV lewat teks langsung',
        '<code>/cv</code> — Lihat status & ringkasan CV kamu saat ini',
        '',
        '🌐 <b>Kelola Sumber Lowongan</b>',
        '<code>/addurl &lt;url&gt;</code> — Tambah URL halaman karir, job board, RSS, atau JSON API',
        '<code>/listurl</code> — Lihat semua URL yang sedang dipantau',
        '<code>/delurl &lt;id&gt;</code> — Hapus URL berdasarkan ID dari /listurl',
        '',
        '⚙️ <b>Kontrol, Filter & Preferensi</b>',
        '<code>/check</code> — Scan & cocokkan lowongan sekarang juga',
        '<code>/review &lt;url&gt;</code> — Analisis & rekomendasi instan 1 link lowongan (atau langsung paste URL)',
        '<code>/threshold &lt;0-100&gt;</code> — Atur minimal skor kecocokan untuk notif',
        '<code>/filters</code> — Lihat filter keyword & preferensi saat ini',
        '<code>/filterinclude &lt;kw1, kw2&gt;</code> — Wajib ada salah satu keyword (hemat kuota Gemini)',
        '<code>/filterexclude &lt;kw1, kw2&gt;</code> — Abaikan judul mengandung keyword ini',
        '<code>/prefs &lt;teks&gt;</code> — Preferensi lokasi/visa/remote untuk penilaian AI',
        '<code>/status</code> — Lihat status & statistik bot',
        '<code>/resetseen</code> — Reset riwayat lowongan yang sudah dicek',
        '',
        '📌 <b>Tracking Lamaran Kerja</b>',
        '<code>/apply &lt;posisi&gt; | &lt;perusahaan&gt; | &lt;url&gt;</code> — Catat lamaran manual (atau klik ✅ di notif)',
        '<code>/apps [status]</code> — Daftar lamaran + pagination & filter status',
        '<code>/searchapp &lt;kata&gt;</code> — Cari lamaran tersimpan',
        '<code>/app &lt;id&gt;</code> — Detail, update status, edit data & draft cover letter',
        '<code>/appstatus &lt;id&gt; &lt;status&gt; [catatan]</code> — Update status lewat teks',
        '<code>/editapp &lt;id&gt; &lt;field&gt; &lt;nilai&gt;</code> — Edit field lamaran',
        '<code>/appnote &lt;id&gt; &lt;catatan&gt;</code> — Tambah/ubah catatan',
        '<code>/remindapp &lt;id&gt; &lt;YYYY-MM-DD [HH:MM]&gt; [catatan]</code> — Pengingat khusus',
        '<code>/reminders</code> — Lihat pengingat aktif',
        '<code>/followupdays &lt;hari&gt;</code> — Auto follow-up untuk status Applied (0=mati)',
        '<code>/importapps</code> — Import batch lamaran (teks multi-baris atau upload .csv)',
        '<code>/exportapps</code> — Export semua lamaran ke file CSV',
        '<code>/autobackup [on|off]</code> — Atur auto-backup CSV mingguan',
        '<code>/delapp &lt;id&gt;</code> — Hapus lamaran',
      ].join('\n'),
      { parse_mode: 'HTML' }
    );
  });

  // Upload CV file handler (PDF, DOCX, TXT) or batch CSV import
  bot.on('document', async (ctx) => {
    const doc = ctx.message.document;
    const filename = doc.file_name || 'cv';
    const mimeType = doc.mime_type || '';
    const caption = String(ctx.message.caption || '').trim().toLowerCase();
    const lowerName = filename.toLowerCase();
    const lowerMime = mimeType.toLowerCase();
    const hasCsvExtOrMime = lowerName.endsWith('.csv') || lowerMime === 'text/csv';
    const hasPlainTextExt = lowerName.endsWith('.txt');
    const wantsCsvByCaption = caption.startsWith('/importapps');
    const isCsvImport = hasCsvExtOrMime || wantsCsvByCaption;

    if (doc.file_size && doc.file_size > MAX_CV_BYTES) {
      return ctx.reply('❌ Ukuran file terlalu besar (maksimal 10 MB).');
    }

    if (isCsvImport) {
      if (wantsCsvByCaption && !hasCsvExtOrMime && !hasPlainTextExt && !lowerMime.startsWith('text/')) {
        return ctx.reply(
          '❌ File untuk <code>/importapps</code> harus berupa <b>.csv</b> atau teks biasa (bukan PDF/DOCX/biner).',
          { parse_mode: 'HTML' }
        );
      }
      const statusMsg = await ctx.reply(
        `⏳ Mengimpor lamaran dari <b>${escapeHtml(truncate(filename, 120))}</b>...`,
        { parse_mode: 'HTML' }
      );
      try {
        const buffer = await downloadTelegramFile(ctx, doc.file_id, MAX_CV_BYTES);
        const records = parseCsvRecords(buffer.toString('utf8'));
        if (records.length === 0) {
          throw new Error('File CSV kosong atau tidak terbaca.');
        }
        const stats = importBatchItems(db, ctx.chat.id, records);
        await safeEditMessage(
          ctx,
          ctx.chat.id,
          statusMsg.message_id,
          formatImportSummary(stats, 'Import CSV selesai!'),
          { parse_mode: 'HTML' }
        );
      } catch (err) {
        await safeEditMessage(
          ctx,
          ctx.chat.id,
          statusMsg.message_id,
          `❌ Gagal import CSV: ${escapeHtml(truncate(err.message, 500))}`,
          { parse_mode: 'HTML' }
        );
      }
      return;
    }

    const statusMsg = await ctx.reply(`⏳ Membaca CV <b>${escapeHtml(truncate(filename, 120))}</b>...`, {
      parse_mode: 'HTML',
    });

    try {
      const buffer = await downloadTelegramFile(ctx, doc.file_id, MAX_CV_BYTES);
      const cvText = await parseCvBuffer(buffer, filename, mimeType);

      await sendChatActionSafe(ctx, 'typing');
      let cvSummary = '';
      try {
        cvSummary = await matcher.summarizeCv(cvText);
      } catch (err) {
        console.error('[Bot] Gagal meringkas CV:', err.message);
      }

      db.saveUserCv(ctx.chat.id, { text: cvText, filename, summary: cvSummary });

      const replyLines = [
        `✅ <b>CV berhasil disimpan!</b>`,
        `📄 File: <code>${escapeHtml(truncate(filename, 120))}</code> (${cvText.length.toLocaleString('id-ID')} karakter)`,
      ];
      if (cvSummary) {
        replyLines.push('', '🧠 <b>Profil yang Terbaca:</b>', escapeHtml(truncate(cvSummary, 2500)));
      }
      replyLines.push(
        '',
        'Selanjutnya tambah URL lowongan pakai <code>/addurl &lt;url&gt;</code> atau ketik <code>/check</code> kalau URL sudah terdaftar.'
      );

      await safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, replyLines.join('\n'), {
        parse_mode: 'HTML',
      });
    } catch (err) {
      await safeEditMessage(
        ctx,
        ctx.chat.id,
        statusMsg.message_id,
        `❌ Gagal memproses CV: ${escapeHtml(truncate(err.message, 500))}`,
        { parse_mode: 'HTML' }
      );
    }
  });

  bot.command('setcv', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/setcv(@\w+)?\s*/i, '').trim();
    const cleaned = normalizeText(raw);
    if (cleaned.length < 30) {
      return ctx.reply(
        '❌ Teks CV terlalu pendek. Kirim dengan format:\n<code>/setcv Nama saya ..., pengalaman ..., skill ...</code>\nAtau langsung upload file PDF/DOCX/TXT.',
        { parse_mode: 'HTML' }
      );
    }

    const statusMsg = await ctx.reply('⏳ Menyimpan & menganalisis CV kamu...');
    try {
      await sendChatActionSafe(ctx, 'typing');
      let cvSummary = '';
      try {
        cvSummary = await matcher.summarizeCv(cleaned);
      } catch (err) {
        console.error('[Bot] Gagal meringkas CV:', err.message);
      }

      db.saveUserCv(ctx.chat.id, {
        text: cleaned,
        filename: 'manual-text-cv.txt',
        summary: cvSummary,
      });

      const lines = [`✅ <b>CV teks berhasil disimpan!</b> (${cleaned.length} karakter)`];
      if (cvSummary) {
        lines.push('', '🧠 <b>Profil yang Terbaca:</b>', escapeHtml(truncate(cvSummary, 2500)));
      }
      await safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, lines.join('\n'), {
        parse_mode: 'HTML',
      });
    } catch (err) {
      await safeEditMessage(
        ctx,
        ctx.chat.id,
        statusMsg.message_id,
        `❌ Gagal menyimpan CV: ${escapeHtml(truncate(err.message, 500))}`,
        { parse_mode: 'HTML' }
      );
    }
  });

  bot.command('cv', async (ctx) => {
    const user = db.ensureUser(ctx.chat.id);
    if (!user.cv_text) {
      return ctx.reply(
        'ℹ️ Kamu belum upload CV. Silakan kirim file PDF/DOCX/TXT langsung ke chat ini atau gunakan <code>/setcv</code>.',
        { parse_mode: 'HTML' }
      );
    }

    const lines = [
      '📄 <b>Status CV Kamu</b>',
      `• File: <code>${escapeHtml(user.cv_filename || 'cv.txt')}</code>`,
      `• Panjang teks: ${user.cv_text.length.toLocaleString('id-ID')} karakter`,
      `• Terakhir update: ${escapeHtml(user.cv_updated_at || '-')}`,
    ];
    if (user.cv_summary) {
      lines.push('', '🧠 <b>Ringkasan Profil:</b>', escapeHtml(truncate(user.cv_summary, 2800)));
    }
    await ctx.reply(joinLinesWithinLimit(lines), { parse_mode: 'HTML' });
  });

  bot.command('addurl', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/addurl(@\w+)?\s*/i, '').trim();
    if (!arg) {
      return ctx.reply(
        'Contoh pemakaian:\n<code>/addurl https://weworkremotely.com/remote-jobs.rss</code>\natau\n<code>/addurl https://company.com/careers</code>',
        { parse_mode: 'HTML' }
      );
    }

    let safeUrl;
    try {
      safeUrl = await assertSafePublicUrl(arg);
    } catch (err) {
      return ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }

    const { added, source } = db.addJobSource(ctx.chat.id, safeUrl);
    if (!added) {
      return ctx.reply(
        `ℹ️ URL tersebut sudah terdaftar (ID: <code>${source.id}</code>).`,
        { parse_mode: 'HTML' }
      );
    }

    await sendChatActionSafe(ctx, 'typing');
    const probe = await probeSource(source.url, { maxBytes: config.maxFetchBytes });
    const lines = [
      `✅ <b>Sumber lowongan ditambahkan!</b>`,
      `ID: <code>${source.id}</code>`,
      `URL: ${escapeHtml(source.url)}`,
      '',
    ];
    let replyMarkup;

    if (!probe.reachable) {
      lines.push(
        `⚠️ <b>Peringatan tes awal:</b> URL gagal diakses (<code>${escapeHtml(truncate(probe.error, 180))}</code>).`,
        `<i>Kemungkinan situs memblokir bot — coba ganti ke URL RSS/feed jika ada, atau hapus dengan <code>/delurl ${source.id}</code>.</i>`
      );
    } else if (probe.sourceType === 'rss') {
      lines.push(
        `🟢 Terdeteksi <b>RSS/Atom Feed</b> (${probe.itemCount} item) — stabil & hemat kuota Gemini!`
      );
    } else if (probe.sourceType === 'json') {
      lines.push(
        `🟢 Terdeteksi <b>JSON API</b> (${probe.itemCount} lowongan) — stabil & hemat kuota Gemini!`
      );
    } else if (probe.discoveredFeeds?.length > 0) {
      const topFeed = probe.discoveredFeeds[0];
      pruneExpiredPendingEdits(pendingFeedSwaps);
      pendingFeedSwaps.set(`${ctx.chat.id}:${source.id}`, {
        feedUrl: topFeed.url,
        expiresAt: Date.now() + FEED_SWAP_TTL_MS,
      });
      lines.push(
        '🟡 Terdeteksi halaman HTML biasa (ekstraksi pakai Gemini AI).',
        '',
        '💡 <b>Rekomendasi:</b> Situs ini menyediakan RSS/Atom feed yang lebih stabil & hemat kuota:',
        `<code>${escapeHtml(truncate(topFeed.url, 300))}</code>`
      );
      replyMarkup = Markup.inlineKeyboard([
        [Markup.button.callback('⚡ Ganti ke RSS Feed ini', `swapfeed:${source.id}`)],
      ]).reply_markup;
    } else {
      lines.push(
        '🟡 Terdeteksi halaman HTML biasa (ekstraksi pakai Gemini AI — pastikan <code>/filterinclude</code> aktif agar hemat kuota).'
      );
    }

    lines.push('', 'Ketik <code>/check</code> untuk langsung scan sekarang.');
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  });

  bot.action(/^swapfeed:(\d+)$/, async (ctx) => {
    const sourceId = Number.parseInt(ctx.match[1], 10);
    const key = `${ctx.chat.id}:${sourceId}`;
    pruneExpiredPendingEdits(pendingFeedSwaps);
    const entry = pendingFeedSwaps.get(key);
    if (!entry) {
      return ctx.answerCbQuery('Saran feed sudah kadaluarsa. Tambahkan manual dengan /addurl.', {
        show_alert: true,
      });
    }

    let safeFeedUrl;
    try {
      safeFeedUrl = await assertSafePublicUrl(entry.feedUrl);
    } catch (err) {
      pendingFeedSwaps.delete(key);
      return ctx.answerCbQuery(`URL feed tidak aman: ${err.message}`, { show_alert: true });
    }

    const res = db.replaceJobSourceUrl(ctx.chat.id, sourceId, safeFeedUrl);
    pendingFeedSwaps.delete(key);

    if (!res.updated) {
      if (res.reason === 'duplicate') {
        await ctx.answerCbQuery(`URL feed sudah terdaftar (#${res.source.id}).`);
        return ctx.reply(
          `ℹ️ Feed tersebut sudah ada di daftar kamu (ID: <code>${res.source.id}</code>). Kamu bisa hapus sumber HTML lama dengan <code>/delurl ${sourceId}</code>.`,
          { parse_mode: 'HTML' }
        );
      }
      return ctx.answerCbQuery('Sumber tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }

    await ctx.answerCbQuery('✅ Diganti ke RSS Feed!');
    try {
      await ctx.editMessageText(
        `✅ <b>Sumber ID <code>${sourceId}</code> diganti ke RSS/Atom Feed!</b>\nURL baru: ${escapeHtml(res.source.url)}\n\nKetik <code>/check</code> untuk langsung scan sekarang.`,
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    } catch {
      await ctx.reply(
        `✅ <b>Sumber ID <code>${sourceId}</code> diganti ke RSS/Atom Feed!</b>\nURL baru: ${escapeHtml(res.source.url)}`,
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    }
  });

  bot.command('listurl', (ctx) => sendSourcesView(ctx));

  bot.command('delurl', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/delurl(@\w+)?\s*/i, '').trim();
    if (!/^\d+$/.test(arg)) {
      return ctx.reply('Format: <code>/delurl &lt;id&gt;</code> (lihat ID di /listurl).', {
        parse_mode: 'HTML',
      });
    }
    const id = Number.parseInt(arg, 10);
    const removed = db.removeJobSource(ctx.chat.id, id);
    if (!removed) {
      return ctx.reply(`❌ Sumber dengan ID <code>${id}</code> tidak ditemukan.`, {
        parse_mode: 'HTML',
      });
    }
    await ctx.reply(`🗑️ Sumber lowongan ID <code>${id}</code> berhasil dihapus.`, {
      parse_mode: 'HTML',
    });
  });

  bot.command('threshold', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/threshold(@\w+)?\s*/i, '').trim();
    const num = /^\d+$/.test(arg) ? Number.parseInt(arg, 10) : NaN;
    if (!arg || Number.isNaN(num) || num < 0 || num > 100) {
      const user = db.ensureUser(ctx.chat.id);
      return ctx.reply(
        `🎯 Batas skor kecocokan saat ini: <b>${user.match_threshold}/100</b>.\nUntuk mengubah, ketik misalnya: <code>/threshold 75</code>`,
        { parse_mode: 'HTML' }
      );
    }

    const saved = db.setMatchThreshold(ctx.chat.id, num);
    await ctx.reply(
      `✅ Batas minimum skor kecocokan diubah menjadi <b>${saved}/100</b>.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('filters', (ctx) => sendFiltersView(ctx));

  bot.command('filterinclude', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/filterinclude(@\w+)?\s*/i, '').trim();
    if (!raw) {
      return ctx.reply(
        'Contoh:\n<code>/filterinclude qa, sdet, test, automation</code>\nKirim <code>/filterinclude -</code> untuk menghapus filter.',
        { parse_mode: 'HTML' }
      );
    }
    const nextVal = isClearToken(raw) ? '' : raw;
    db.setUserFilters(ctx.chat.id, { includeKeywords: nextVal });
    await ctx.reply(
      nextVal
        ? `✅ Include keywords disimpan: <code>${escapeHtml(nextVal)}</code>`
        : '🗑️ Include keywords dikosongkan.',
      { parse_mode: 'HTML' }
    );
  });

  bot.command('filterexclude', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/filterexclude(@\w+)?\s*/i, '').trim();
    if (!raw) {
      return ctx.reply(
        'Contoh:\n<code>/filterexclude intern, sales, designer</code>\nKirim <code>/filterexclude -</code> untuk menghapus filter.',
        { parse_mode: 'HTML' }
      );
    }
    const nextVal = isClearToken(raw) ? '' : raw;
    db.setUserFilters(ctx.chat.id, { excludeKeywords: nextVal });
    await ctx.reply(
      nextVal
        ? `✅ Exclude keywords disimpan: <code>${escapeHtml(nextVal)}</code>`
        : '🗑️ Exclude keywords dikosongkan.',
      { parse_mode: 'HTML' }
    );
  });

  bot.command('prefs', async (ctx) => {
    const raw = ctx.message.text.replace(/^\/prefs(@\w+)?\s*/i, '').trim();
    if (!raw) {
      return ctx.reply(
        'Contoh:\n<code>/prefs Wajib visa sponsorship untuk luar negeri (Europe/UK/Ireland/SG), atau hybrid Jakarta</code>\nKirim <code>/prefs -</code> untuk mengosongkan.',
        { parse_mode: 'HTML' }
      );
    }
    const nextVal = isClearToken(raw) ? '' : raw;
    db.setUserPreferences(ctx.chat.id, nextVal);
    await ctx.reply(
      nextVal
        ? `✅ Preferensi pencarian disimpan:\n${escapeHtml(truncate(nextVal, 800))}`
        : '🗑️ Preferensi pencarian dikosongkan.',
      { parse_mode: 'HTML' }
    );
  });

  bot.command('status', (ctx) => sendStatusView(ctx));

  bot.command('resetseen', async (ctx) => {
    const count = db.resetSeenJobs(ctx.chat.id);
    await ctx.reply(
      `🔄 Riwayat ${count} lowongan yang pernah dicek sudah di-reset. Jalankan <code>/check</code> untuk scan ulang.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('check', (ctx) => runCheckFlow(ctx));

  // Quick-navigation inline menu buttons
  bot.action('nav:check', async (ctx) => {
    await ctx.answerCbQuery();
    await runCheckFlow(ctx);
  });
  bot.action('nav:sources', async (ctx) => {
    await ctx.answerCbQuery();
    await sendSourcesView(ctx);
  });
  bot.action('nav:filters', async (ctx) => {
    await ctx.answerCbQuery();
    await sendFiltersView(ctx);
  });
  bot.action('nav:status', async (ctx) => {
    await ctx.answerCbQuery();
    await sendStatusView(ctx);
  });
}
