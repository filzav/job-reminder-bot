import { Telegraf, Markup } from 'telegraf';
import { parseCvBuffer, normalizeText } from './cvParser.js';
import { checkUserJobs } from './monitor.js';

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatMatchNotification(job, evaluation, source) {
  const scoreEmoji = evaluation.score >= 85 ? '🔥' : '✅';
  const lines = [
    `${scoreEmoji} <b>Lowongan Cocok Ditemukan! (${evaluation.score}/100)</b>`,
    '',
    `💼 <b>Posisi:</b> ${escapeHtml(job.title)}`,
  ];

  if (job.company) lines.push(`🏢 <b>Perusahaan:</b> ${escapeHtml(job.company)}`);
  if (job.location) lines.push(`📍 <b>Lokasi:</b> ${escapeHtml(job.location)}`);
  if (source?.label) lines.push(`🌐 <b>Sumber:</b> ${escapeHtml(source.label)}`);

  if (evaluation.summary) {
    lines.push('', `📝 <b>Ringkasan:</b>\n${escapeHtml(evaluation.summary)}`);
  }

  if (evaluation.matchingPoints?.length > 0) {
    lines.push('', '✨ <b>Kenapa Cocok dengan CV Kamu:</b>');
    for (const point of evaluation.matchingPoints) {
      lines.push(`• ${escapeHtml(point)}`);
    }
  }

  if (evaluation.missingSkills?.length > 0) {
    lines.push('', '⚠️ <b>Perlu Diperhatikan / Gap Skill:</b>');
    for (const skill of evaluation.missingSkills) {
      lines.push(`• ${escapeHtml(skill)}`);
    }
  }

  return lines.join('\n');
}

export function createTelegramBot({ token, db, matcher, config }) {
  const bot = new Telegraf(token);

  const notifyUser = async (chatId, job, evaluation, source) => {
    const message = formatMatchNotification(job, evaluation, source);
    const extra = {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };

    if (job.url && /^https?:\/\//i.test(job.url)) {
      extra.reply_markup = Markup.inlineKeyboard([
        [Markup.button.url('🔗 Buka Lowongan', job.url)],
      ]).reply_markup;
    }

    await bot.telegram.sendMessage(chatId, message, extra);
  };

  bot.start(async (ctx) => {
    db.ensureUser(ctx.chat.id);
    await ctx.reply(
      [
        '👋 <b>Halo! Aku Job Matcher Bot.</b>',
        '',
        'Aku bakal bantu pantau halaman karir / job board secara otomatis, membandingkan setiap lowongan baru dengan CV kamu pakai Gemini AI, dan langsung kirim notifikasi kalau ada yang cocok!',
        '',
        '<b>Cara Pakai Cepat:</b>',
        '1️⃣ Upload file CV kamu langsung ke chat ini (format <b>PDF, DOCX, atau TXT</b>).',
        '2️⃣ Daftarkan URL halaman karir / job board / RSS feed dengan perintah:',
        '   <code>/addurl https://contoh.com/careers</code>',
        '3️⃣ Cek langsung dengan <code>/check</code> — selanjutnya aku akan otomatis scan setiap ' +
          `<b>${config.checkIntervalMinutes} menit</b>!`,
        '',
        'Ketik /help untuk lihat semua perintah.',
      ].join('\n'),
      { parse_mode: 'HTML' }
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
        '⚙️ <b>Kontrol & Pengecekan</b>',
        '<code>/check</code> — Scan & cocokkan lowongan sekarang juga',
        '<code>/threshold &lt;0-100&gt;</code> — Atur minimal skor kecocokan untuk notif (default 70)',
        '<code>/status</code> — Lihat status & statistik bot',
        '<code>/resetseen</code> — Reset riwayat lowongan yang sudah dicek (agar di-scan ulang)',
      ].join('\n'),
      { parse_mode: 'HTML' }
    );
  });

  // Upload CV file handler (PDF, DOCX, TXT)
  bot.on('document', async (ctx) => {
    const doc = ctx.message.document;
    const filename = doc.file_name || 'cv';
    const mimeType = doc.mime_type || '';

    if (doc.file_size && doc.file_size > 10 * 1024 * 1024) {
      return ctx.reply('❌ Ukuran file terlalu besar (maksimal 10 MB).');
    }

    const statusMsg = await ctx.reply(`⏳ Membaca CV <b>${escapeHtml(filename)}</b>...`, {
      parse_mode: 'HTML',
    });

    try {
      const fileLink = await ctx.telegram.getFileLink(doc.file_id);
      const response = await fetch(fileLink.href);
      if (!response.ok) {
        throw new Error(`Gagal mengunduh file dari Telegram (HTTP ${response.status}).`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const cvText = await parseCvBuffer(buffer, filename, mimeType);

      let cvSummary = '';
      try {
        cvSummary = await matcher.summarizeCv(cvText);
      } catch (err) {
        console.error('[Bot] Gagal meringkas CV:', err.message);
      }

      db.saveUserCv(ctx.chat.id, {
        text: cvText,
        filename,
        summary: cvSummary,
      });

      const replyLines = [
        `✅ <b>CV berhasil disimpan!</b>`,
        `📄 File: <code>${escapeHtml(filename)}</code> (${cvText.length.toLocaleString('id-ID')} karakter)`,
      ];
      if (cvSummary) {
        replyLines.push('', '🧠 <b>Profil yang Terbaca:</b>', escapeHtml(cvSummary));
      }
      replyLines.push(
        '',
        'Selanjutnya tambah URL lowongan pakai <code>/addurl &lt;url&gt;</code> atau ketik <code>/check</code> kalau URL sudah terdaftar.'
      );

      await ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        undefined,
        replyLines.join('\n'),
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        undefined,
        `❌ Gagal memproses CV: ${escapeHtml(err.message)}`,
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
      lines.push('', '🧠 <b>Profil yang Terbaca:</b>', escapeHtml(cvSummary));
    }
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      lines.join('\n'),
      { parse_mode: 'HTML' }
    );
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
      lines.push('', '🧠 <b>Ringkasan Profil:</b>', escapeHtml(user.cv_summary));
    }
    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
  });

  bot.command('addurl', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/addurl(@\w+)?\s*/i, '').trim();
    if (!arg) {
      return ctx.reply(
        'Contoh pemakaian:\n<code>/addurl https://weworkremotely.com/remote-jobs.rss</code>\natau\n<code>/addurl https://company.com/careers</code>',
        { parse_mode: 'HTML' }
      );
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(arg);
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        throw new Error('Protocol harus http atau https');
      }
    } catch {
      return ctx.reply('❌ URL tidak valid. Pastikan diawali dengan <code>https://</code>.', {
        parse_mode: 'HTML',
      });
    }

    const { added, source } = db.addJobSource(ctx.chat.id, parsedUrl.toString());
    if (!added) {
      return ctx.reply(
        `ℹ️ URL tersebut sudah terdaftar (ID: <code>${source.id}</code>).`,
        { parse_mode: 'HTML' }
      );
    }

    await ctx.reply(
      `✅ <b>Sumber lowongan ditambahkan!</b>\nID: <code>${source.id}</code>\nURL: ${escapeHtml(source.url)}\n\nKetik <code>/check</code> untuk langsung scan sekarang.`,
      { parse_mode: 'HTML', disable_web_page_preview: true }
    );
  });

  bot.command('listurl', async (ctx) => {
    const sources = db.listJobSources(ctx.chat.id);
    if (sources.length === 0) {
      return ctx.reply(
        'ℹ️ Belum ada URL lowongan yang didaftarkan. Tambah dulu pakai <code>/addurl &lt;url&gt;</code>.',
        { parse_mode: 'HTML' }
      );
    }

    const lines = ['🌐 <b>Daftar Sumber Lowongan Kamu:</b>', ''];
    for (const s of sources) {
      const status = s.last_error
        ? `⚠️ Error: ${escapeHtml(s.last_error.slice(0, 80))}`
        : s.last_checked_at
        ? `✅ Tipe: ${escapeHtml(s.source_type)}`
        : '🕒 Belum pernah dicek';
      lines.push(
        `<b>[${s.id}]</b> ${escapeHtml(s.url)}\n    └ ${status}`
      );
    }
    lines.push('', 'Hapus sumber dengan <code>/delurl &lt;id&gt;</code>.');
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  });

  bot.command('delurl', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/delurl(@\w+)?\s*/i, '').trim();
    const id = parseInt(arg, 10);
    if (!id) {
      return ctx.reply('Format: <code>/delurl &lt;id&gt;</code> (lihat ID di /listurl).', {
        parse_mode: 'HTML',
      });
    }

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
    const num = Number(arg);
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

  bot.command('status', async (ctx) => {
    const user = db.ensureUser(ctx.chat.id);
    const stats = db.getUserStats(ctx.chat.id);
    await ctx.reply(
      [
        '📊 <b>Status Job Matcher Bot</b>',
        '',
        `📄 <b>CV:</b> ${user.cv_text ? `✅ Tersimpan (${escapeHtml(user.cv_filename)})` : '❌ Belum diupload'}`,
        `🌐 <b>URL Dipantau:</b> ${stats.sourcesCount} sumber`,
        `🎯 <b>Threshold Notif:</b> ${user.match_threshold}/100`,
        `⏱️ <b>Jadwal Auto-Check:</b> Setiap ${config.checkIntervalMinutes} menit`,
        `🔎 <b>Total Lowongan Dicek:</b> ${stats.seenCount}`,
        `🔥 <b>Total Lowongan Cocok:</b> ${stats.matchedCount}`,
      ].join('\n'),
      { parse_mode: 'HTML' }
    );
  });

  bot.command('resetseen', async (ctx) => {
    const count = db.resetSeenJobs(ctx.chat.id);
    await ctx.reply(
      `🔄 Riwayat ${count} lowongan yang pernah dicek sudah di-reset. Jalankan <code>/check</code> untuk scan ulang.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('check', async (ctx) => {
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

    const statusMsg = await ctx.reply(
      `🔎 Sedang mengecek ${sources.length} sumber lowongan dan membandingkan dengan CV kamu...`
    );

    const result = await checkUserJobs(ctx.chat.id, {
      db,
      matcher,
      notify: notifyUser,
      maxJobsPerSource: config.maxJobsPerSource,
    });

    if (result.skipped && result.reason === 'already_running') {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        undefined,
        '⏳ Pengecekan untuk akun kamu masih berjalan, tunggu sebentar ya.'
      );
    }

    const lines = [
      '✅ <b>Pengecekan selesai!</b>',
      `• Sumber dicek: ${result.sourcesChecked}`,
      `• Lowongan baru dianalisis: ${result.newJobsEvaluated}`,
      `• Lowongan cocok (notif dikirim): ${result.matchesFound}`,
    ];

    if (result.sourceErrors.length > 0) {
      lines.push('', '⚠️ <b>Beberapa sumber gagal diakses:</b>');
      for (const e of result.sourceErrors.slice(0, 5)) {
        lines.push(`• ${escapeHtml(e.url)}: ${escapeHtml(e.error)}`);
      }
    }

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      lines.join('\n'),
      { parse_mode: 'HTML', disable_web_page_preview: true }
    );
  });

  return { bot, notifyUser };
}
