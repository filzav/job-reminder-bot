import { Telegraf, Markup } from 'telegraf';
import { parseCvBuffer, normalizeText } from './cvParser.js';
import { checkUserJobs } from './monitor.js';

const MAX_CV_BYTES = 10 * 1024 * 1024;
const MAX_TELEGRAM_MSG_LEN = 4000;

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function truncate(str, maxLen) {
  const s = String(str || '');
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function isValidHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatMatchNotification(job, evaluation, source) {
  const scoreEmoji = evaluation.score >= 85 ? '🔥' : '✅';
  const lines = [
    `${scoreEmoji} <b>Lowongan Cocok Ditemukan! (${evaluation.score}/100)</b>`,
    '',
    `💼 <b>Posisi:</b> ${escapeHtml(truncate(job.title, 200))}`,
  ];

  if (job.company) lines.push(`🏢 <b>Perusahaan:</b> ${escapeHtml(truncate(job.company, 120))}`);
  if (job.location) lines.push(`📍 <b>Lokasi:</b> ${escapeHtml(truncate(job.location, 120))}`);
  if (source?.label) lines.push(`🌐 <b>Sumber:</b> ${escapeHtml(truncate(source.label, 120))}`);

  if (evaluation.summary) {
    lines.push('', `📝 <b>Ringkasan:</b>\n${escapeHtml(truncate(evaluation.summary, 1200))}`);
  }

  if (evaluation.matchingPoints?.length > 0) {
    lines.push('', '✨ <b>Kenapa Cocok dengan CV Kamu:</b>');
    for (const point of evaluation.matchingPoints.slice(0, 3)) {
      lines.push(`• ${escapeHtml(truncate(point, 350))}`);
    }
  }

  if (evaluation.missingSkills?.length > 0) {
    lines.push('', '⚠️ <b>Perlu Diperhatikan / Gap Skill:</b>');
    for (const skill of evaluation.missingSkills.slice(0, 3)) {
      lines.push(`• ${escapeHtml(truncate(skill, 350))}`);
    }
  }

  return lines.join('\n').slice(0, MAX_TELEGRAM_MSG_LEN);
}

async function safeEditMessage(ctx, chatId, messageId, text, extra = {}) {
  const safeText = text.length > MAX_TELEGRAM_MSG_LEN ? `${text.slice(0, MAX_TELEGRAM_MSG_LEN - 1)}…` : text;
  try {
    await ctx.telegram.editMessageText(chatId, messageId, undefined, safeText, extra);
  } catch (err) {
    console.error('[Bot] Gagal edit pesan, mencoba reply baru:', err.message);
    try {
      await ctx.reply(safeText, extra);
    } catch (replyErr) {
      console.error('[Bot] Gagal kirim reply fallback:', replyErr.message);
    }
  }
}

export function createTelegramBot({ token, db, matcher, config }) {
  const bot = new Telegraf(token);

  bot.catch(async (err, ctx) => {
    console.error(`[Bot] Unhandled error pada update ${ctx?.updateType || 'unknown'}:`, err);
    try {
      if (ctx?.chat?.id) {
        await ctx.reply('⚠️ Terjadi kendala internal saat memproses perintah. Silakan coba lagi sebentar.');
      }
    } catch (replyErr) {
      console.error('[Bot] Gagal mengirim pesan error ke user:', replyErr.message);
    }
  });

  const notifyUser = async (chatId, job, evaluation, source) => {
    const message = formatMatchNotification(job, evaluation, source);
    const extra = {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };

    if (isValidHttpUrl(job.url)) {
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

    if (doc.file_size && doc.file_size > MAX_CV_BYTES) {
      return ctx.reply('❌ Ukuran file terlalu besar (maksimal 10 MB).');
    }

    const statusMsg = await ctx.reply(`⏳ Membaca CV <b>${escapeHtml(truncate(filename, 120))}</b>...`, {
      parse_mode: 'HTML',
    });

    try {
      const fileLink = await ctx.telegram.getFileLink(doc.file_id);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      let buffer;
      try {
        const response = await fetch(fileLink.href, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`Gagal mengunduh file dari Telegram (HTTP ${response.status}).`);
        }
        buffer = Buffer.from(await response.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }

      if (buffer.byteLength > MAX_CV_BYTES) {
        throw new Error('Ukuran file terlalu besar (maksimal 10 MB).');
      }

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

    await safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, lines.join('\n'), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  });

  return { bot, notifyUser };
}
