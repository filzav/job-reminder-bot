import { Telegraf, Markup } from 'telegraf';
import { parseCvBuffer, normalizeText } from './cvParser.js';
import { checkUserJobs } from './monitor.js';

const MAX_CV_BYTES = 10 * 1024 * 1024;
const MAX_TELEGRAM_MSG_LEN = 4000;

export const APPLICATION_STATUSES = {
  applied: { label: 'Applied', emoji: '📨' },
  screening: { label: 'Screening', emoji: '📞' },
  test: { label: 'Test', emoji: '🧪' },
  interview: { label: 'Interview', emoji: '🗣️' },
  offer: { label: 'Offer', emoji: '🎉' },
  rejected: { label: 'Rejected', emoji: '❌' },
  withdrawn: { label: 'Withdrawn', emoji: '🚫' },
};

const STATUS_ALIASES = {
  applied: 'applied',
  apply: 'applied',
  melamar: 'applied',
  screening: 'screening',
  hr: 'screening',
  review: 'screening',
  test: 'test',
  assessment: 'test',
  technical: 'test',
  takehome: 'test',
  interview: 'interview',
  intv: 'interview',
  wawancara: 'interview',
  offer: 'offer',
  offering: 'offer',
  accepted: 'offer',
  rejected: 'rejected',
  reject: 'rejected',
  ditolak: 'rejected',
  failed: 'rejected',
  withdrawn: 'withdrawn',
  withdraw: 'withdrawn',
  batal: 'withdrawn',
  mundur: 'withdrawn',
  cancel: 'withdrawn',
};

export function normalizeApplicationStatus(input) {
  const key = String(input || '').trim().toLowerCase();
  return STATUS_ALIASES[key] || null;
}

export const EDITABLE_FIELDS = {
  title: { label: 'Posisi', optional: false },
  company: { label: 'Perusahaan', optional: true },
  location: { label: 'Lokasi', optional: true },
  url: { label: 'URL', optional: true },
  notes: { label: 'Catatan', optional: true },
  matchScore: { label: 'Skor', optional: true },
  status: { label: 'Status', optional: false },
};

const EDIT_FIELD_ALIASES = {
  title: 'title',
  judul: 'title',
  posisi: 'title',
  role: 'title',
  name: 'title',
  nama: 'title',
  rename: 'title',
  company: 'company',
  perusahaan: 'company',
  pt: 'company',
  location: 'location',
  lokasi: 'location',
  loc: 'location',
  url: 'url',
  link: 'url',
  notes: 'notes',
  note: 'notes',
  catatan: 'notes',
  score: 'matchScore',
  skor: 'matchScore',
  matchscore: 'matchScore',
  status: 'status',
};

export function normalizeApplicationEditField(input) {
  const key = String(input || '').trim().toLowerCase();
  return EDIT_FIELD_ALIASES[key] || null;
}

function isClearToken(value) {
  return ['-', 'clear', 'hapus', 'kosong', 'none'].includes(String(value || '').trim().toLowerCase());
}

function applyApplicationFieldEdit(db, chatId, appId, field, rawValue) {
  const trimmed = String(rawValue || '').trim();
  const clear = isClearToken(trimmed);
  const updates = {};

  if (field === 'title') {
    if (!trimmed || clear) {
      return { error: 'Judul posisi tidak boleh kosong.' };
    }
    updates.title = trimmed;
  } else if (field === 'company') {
    updates.company = clear ? '' : trimmed;
  } else if (field === 'location') {
    updates.location = clear ? '' : trimmed;
  } else if (field === 'url') {
    if (clear) {
      updates.url = '';
    } else {
      if (!isValidHttpUrl(trimmed)) {
        return { error: 'URL tidak valid. Pastikan diawali https:// (atau kirim "-" untuk hapus URL).' };
      }
      updates.url = trimmed;
    }
  } else if (field === 'notes') {
    updates.notes = clear ? '' : trimmed;
  } else if (field === 'matchScore') {
    if (clear) {
      updates.matchScore = null;
    } else {
      const num = Number(trimmed);
      if (Number.isNaN(num) || num < 0 || num > 100) {
        return { error: 'Skor harus berupa angka 0–100 (atau kirim "-" untuk hapus skor).' };
      }
      updates.matchScore = Math.round(num);
    }
  } else if (field === 'status') {
    const normalized = normalizeApplicationStatus(trimmed);
    if (!normalized) {
      return {
        error: `Status "${trimmed}" tidak dikenal. Pilihan: ${Object.keys(APPLICATION_STATUSES).join(', ')}.`,
      };
    }
    updates.status = normalized;
  } else {
    return { error: 'Field tidak dikenal.' };
  }

  const updated = db.updateApplication(chatId, appId, updates);
  if (!updated) {
    return { error: `Lamaran ID ${appId} tidak ditemukan.` };
  }
  return { application: updated };
}

function formatShortDate(iso) {
  if (!iso) return '-';
  return String(iso).slice(0, 10);
}

export function formatApplicationDetail(app) {
  const meta = APPLICATION_STATUSES[app.status] || { label: app.status, emoji: '📌' };
  const lines = [
    `📌 <b>Lamaran #${app.id}</b>`,
    '',
    `💼 <b>Posisi:</b> ${escapeHtml(truncate(app.title, 200))}`,
  ];
  if (app.company) lines.push(`🏢 <b>Perusahaan:</b> ${escapeHtml(truncate(app.company, 120))}`);
  if (app.location) lines.push(`📍 <b>Lokasi:</b> ${escapeHtml(truncate(app.location, 120))}`);
  if (app.match_score !== null && app.match_score !== undefined) {
    lines.push(`🎯 <b>Skor Cocok:</b> ${app.match_score}/100`);
  }
  lines.push(
    `📊 <b>Status:</b> ${meta.emoji} ${escapeHtml(meta.label)}`,
    `📅 <b>Tanggal Apply:</b> ${escapeHtml(formatShortDate(app.applied_at))}`,
    `🕒 <b>Terakhir Update:</b> ${escapeHtml(formatShortDate(app.updated_at))}`
  );
  if (app.notes) {
    lines.push('', `📝 <b>Catatan:</b>\n${escapeHtml(truncate(app.notes, 1000))}`);
  }
  lines.push(
    '',
    `<i>Tip: tambah catatan dengan <code>/appnote ${app.id} catatanmu</code></i>`
  );
  return lines.join('\n').slice(0, MAX_TELEGRAM_MSG_LEN);
}

function buildApplicationKeyboard(app) {
  const rows = [];
  if (isValidHttpUrl(app.url)) {
    rows.push([Markup.button.url('🔗 Buka Lowongan', app.url)]);
  }
  const statusKeys = Object.keys(APPLICATION_STATUSES);
  const makeStatusBtn = (key) => {
    const meta = APPLICATION_STATUSES[key];
    const prefix = app.status === key ? '• ' : '';
    return Markup.button.callback(`${prefix}${meta.emoji} ${meta.label}`, `appst:${app.id}:${key}`);
  };
  for (let i = 0; i < statusKeys.length; i += 2) {
    const pair = [makeStatusBtn(statusKeys[i])];
    if (statusKeys[i + 1]) pair.push(makeStatusBtn(statusKeys[i + 1]));
    rows.push(pair);
  }
  rows.push([
    Markup.button.callback('✏️ Edit Data', `appedit:${app.id}`),
    Markup.button.callback('🗑️ Hapus', `appdel:${app.id}`),
  ]);
  return Markup.inlineKeyboard(rows).reply_markup;
}

function buildEditFieldKeyboard(appId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('💼 Posisi', `apppick:${appId}:title`),
      Markup.button.callback('🏢 Perusahaan', `apppick:${appId}:company`),
    ],
    [
      Markup.button.callback('📍 Lokasi', `apppick:${appId}:location`),
      Markup.button.callback('🔗 URL', `apppick:${appId}:url`),
    ],
    [
      Markup.button.callback('📝 Catatan', `apppick:${appId}:notes`),
      Markup.button.callback('🎯 Skor', `apppick:${appId}:matchScore`),
    ],
    [Markup.button.callback('⬅️ Kembali', `appback:${appId}`)],
  ]).reply_markup;
}

export function formatApplicationList(apps, statusFilter = null, counts = {}) {
  const title = statusFilter
    ? `📋 <b>Daftar Lamaran (${APPLICATION_STATUSES[statusFilter]?.emoji || ''} ${escapeHtml(APPLICATION_STATUSES[statusFilter]?.label || statusFilter)})</b>`
    : '📋 <b>Daftar Lamaran Kamu</b>';

  const summaryParts = Object.entries(APPLICATION_STATUSES)
    .filter(([key]) => (counts[key] || 0) > 0)
    .map(([key, meta]) => `${meta.emoji} ${meta.label}: <b>${counts[key]}</b>`);

  const lines = [title];
  if (summaryParts.length > 0) {
    lines.push(summaryParts.join(' • '));
  }
  lines.push('');

  if (apps.length === 0) {
    lines.push(
      statusFilter
        ? 'Belum ada lamaran dengan status ini.'
        : 'Belum ada lamaran tersimpan. Klik <b>✅ Tandai Applied</b> di notif lowongan, atau tambah manual lewat:\n<code>/apply Posisi | Perusahaan | https://url-opsional</code>'
    );
    return lines.join('\n');
  }

  for (const app of apps) {
    const meta = APPLICATION_STATUSES[app.status] || { label: app.status, emoji: '📌' };
    const companyText = app.company ? ` — ${escapeHtml(truncate(app.company, 60))}` : '';
    lines.push(
      `<b>[${app.id}]</b> ${meta.emoji} ${escapeHtml(truncate(app.title, 80))}${companyText}\n    └ <i>${escapeHtml(meta.label)}</i> • ${escapeHtml(formatShortDate(app.updated_at))}`
    );
  }

  lines.push(
    '',
    'Ketuk tombol nomor di bawah atau ketik <code>/app &lt;id&gt;</code> untuk update status.'
  );
  return lines.join('\n').slice(0, MAX_TELEGRAM_MSG_LEN);
}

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
  const pendingEdits = new Map();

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

  const notifyUser = async (chatId, job, evaluation, source, jobKey = null) => {
    const message = formatMatchNotification(job, evaluation, source);
    const extra = {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };

    const buttons = [];
    if (isValidHttpUrl(job.url)) {
      buttons.push([Markup.button.url('🔗 Buka Lowongan', job.url)]);
    }
    if (jobKey && `apply:${jobKey}`.length <= 64) {
      buttons.push([Markup.button.callback('✅ Tandai Applied', `apply:${jobKey}`)]);
    }
    if (buttons.length > 0) {
      extra.reply_markup = Markup.inlineKeyboard(buttons).reply_markup;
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
        '',
        '📌 <b>Tracking Lamaran Kerja</b>',
        '<code>/apply &lt;posisi&gt; | &lt;perusahaan&gt; | &lt;url&gt;</code> — Catat lamaran manual (atau klik tombol ✅ di notif)',
        '<code>/apps [status]</code> — Lihat semua lamaran (opsional filter status)',
        '<code>/app &lt;id&gt;</code> — Detail & tombol update status lamaran',
        '<code>/appstatus &lt;id&gt; &lt;status&gt; [catatan]</code> — Update status lamaran lewat teks',
        '<code>/editapp &lt;id&gt; &lt;field&gt; &lt;nilai&gt;</code> — Edit posisi, perusahaan, lokasi, url, catatan, skor, atau status',
        '<code>/appnote &lt;id&gt; &lt;catatan&gt;</code> — Tambah/ubah catatan lamaran',
        '<code>/delapp &lt;id&gt;</code> — Hapus catatan lamaran',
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
        `📨 <b>Total Lamaran Dicatat:</b> ${stats.applicationsCount ?? 0}`,
      ].join('\n'),
      { parse_mode: 'HTML' }
    );
  });

  // --- Job Application Tracker ---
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
    await ctx.reply(`${header}${formatApplicationDetail(application)}`, {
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

    const apps = db.listApplications(ctx.chat.id, statusFilter, 20);
    const counts = db.getApplicationCountsByStatus(ctx.chat.id);
    const text = formatApplicationList(apps, statusFilter, counts);

    const extra = { parse_mode: 'HTML', disable_web_page_preview: true };
    if (apps.length > 0) {
      const quickRows = [];
      const topApps = apps.slice(0, 10);
      for (let i = 0; i < topApps.length; i += 5) {
        quickRows.push(
          topApps.slice(i, i + 5).map((a) => Markup.button.callback(`#${a.id}`, `appview:${a.id}`))
        );
      }
      extra.reply_markup = Markup.inlineKeyboard(quickRows).reply_markup;
    }

    await ctx.reply(text, extra);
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
    await ctx.reply(formatApplicationDetail(app), {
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
    await ctx.reply(formatApplicationDetail(updated), {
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
    await ctx.reply(formatApplicationDetail(updated), {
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
      `✅ <b>${EDITABLE_FIELDS[field].label} lamaran #${application.id} diperbarui!</b>\n\n${formatApplicationDetail(application)}`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(application),
      }
    );
  });

  bot.command('cancel', async (ctx) => {
    const key = String(ctx.chat.id);
    if (pendingEdits.delete(key)) {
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
    const removed = db.removeApplication(ctx.chat.id, id);
    if (!removed) {
      return ctx.reply(`❌ Lamaran ID <code>${id}</code> tidak ditemukan.`, { parse_mode: 'HTML' });
    }
    await ctx.reply(`🗑️ Lamaran ID <code>${id}</code> berhasil dihapus.`, { parse_mode: 'HTML' });
  });

  // Inline button: mark notified job as applied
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
      Markup.button.callback(`📌 Kelola Lamaran (#${application.id})`, `appview:${application.id}`),
    ]);
    try {
      await ctx.editMessageReplyMarkup(Markup.inlineKeyboard(buttons).reply_markup);
    } catch (err) {
      console.error('[Bot] Gagal update tombol applied:', err.message);
    }
  });

  // Inline button: open application detail card
  bot.action(/^appview:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    await ctx.reply(formatApplicationDetail(app), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildApplicationKeyboard(app),
    });
  });

  // Inline button: update application status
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
      await ctx.editMessageText(formatApplicationDetail(updated), {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(updated),
      });
    } catch (err) {
      // Ignore "message is not modified" if user taps the already-active status
      if (!String(err.message).includes('not modified')) {
        console.error('[Bot] Gagal update kartu lamaran:', err.message);
      }
    }
  });

  // Inline button: open edit field picker
  bot.action(/^appedit:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    try {
      await ctx.editMessageText(
        `✏️ <b>Pilih data yang mau diedit untuk Lamaran #${app.id}:</b>\n\n${formatApplicationDetail(app)}`,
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

  // Inline button: return from edit menu back to detail card
  bot.action(/^appback:(\d+)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    pendingEdits.delete(String(ctx.chat.id));
    await ctx.answerCbQuery();
    try {
      await ctx.editMessageText(formatApplicationDetail(app), {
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

  // Inline button: pick field to edit interactively
  bot.action(/^apppick:(\d+):(title|company|location|url|notes|matchScore)$/, async (ctx) => {
    const appId = Number.parseInt(ctx.match[1], 10);
    const field = ctx.match[2];
    const app = db.getApplicationById(ctx.chat.id, appId);
    if (!app) {
      return ctx.answerCbQuery('Lamaran tidak ditemukan atau sudah dihapus.', { show_alert: true });
    }
    const meta = EDITABLE_FIELDS[field];
    pendingEdits.set(String(ctx.chat.id), { appId, field });
    await ctx.answerCbQuery(`Kirim nilai baru untuk ${meta.label}`);
    const clearTip = meta.optional ? '\n<i>(Kirim <code>-</code> untuk mengosongkan.)</i>' : '';
    await ctx.reply(
      `✏️ Kirim nilai baru untuk <b>${escapeHtml(meta.label)}</b> lamaran <b>#${app.id}</b> (${escapeHtml(truncate(app.title, 80))}).${clearTip}\nKetik /cancel untuk batal.`,
      { parse_mode: 'HTML' }
    );
  });

  // Inline button: delete application
  bot.action(/^appdel:(\d+)$/, async (ctx) => {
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
    const pending = pendingEdits.get(key);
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
      `✅ <b>${escapeHtml(label)} lamaran #${application.id} diperbarui!</b>\n\n${formatApplicationDetail(application)}`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(application),
      }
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
