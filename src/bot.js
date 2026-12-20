import { Telegraf, Markup } from 'telegraf';
import { parseCvBuffer, normalizeText } from './cvParser.js';
import { checkUserJobs } from './monitor.js';
import { GeminiQuotaExhaustedError } from './matcher.js';
import { assertSafePublicUrl } from './jobScraper.js';
import {
  parseBatchPipeLines,
  parseCsvRecords,
  serializeApplicationsCsv,
} from './csvUtils.js';

const MAX_CV_BYTES = 10 * 1024 * 1024;
const MAX_TELEGRAM_MSG_LEN = 4000;
const APPS_PAGE_SIZE = 10;
const PENDING_EDIT_TTL_MS = 15 * 60_000;

export const BOT_COMMANDS = [
  { command: 'start', description: 'Mulai & panduan singkat bot' },
  { command: 'check', description: 'Scan & cocokkan lowongan sekarang' },
  { command: 'status', description: 'Status & statistik bot' },
  { command: 'cv', description: 'Lihat ringkasan CV tersimpan' },
  { command: 'addurl', description: 'Tambah URL job board / RSS / API' },
  { command: 'listurl', description: 'Lihat daftar URL dipantau' },
  { command: 'delurl', description: 'Hapus URL berdasarkan ID' },
  { command: 'filters', description: 'Lihat filter keyword & preferensi' },
  { command: 'filterinclude', description: 'Atur keyword wajib (pisahkan koma)' },
  { command: 'filterexclude', description: 'Atur keyword diabaikan (pisahkan koma)' },
  { command: 'prefs', description: 'Atur preferensi lokasi/visa/remote' },
  { command: 'threshold', description: 'Atur skor minimal notif (0-100)' },
  { command: 'apply', description: 'Catat lamaran manual' },
  { command: 'apps', description: 'Daftar lamaran (halaman & filter)' },
  { command: 'app', description: 'Detail & kelola 1 lamaran' },
  { command: 'searchapp', description: 'Cari lamaran tersimpan' },
  { command: 'editapp', description: 'Edit field lamaran' },
  { command: 'appstatus', description: 'Update status lamaran' },
  { command: 'appnote', description: 'Update catatan lamaran' },
  { command: 'remindapp', description: 'Atur pengingat interview/follow-up' },
  { command: 'reminders', description: 'Lihat daftar pengingat aktif' },
  { command: 'followupdays', description: 'Atur hari auto follow-up (0=mati)' },
  { command: 'importapps', description: 'Import batch lamaran (teks/CSV)' },
  { command: 'exportapps', description: 'Export semua lamaran ke CSV' },
  { command: 'delapp', description: 'Hapus lamaran berdasarkan ID' },
  { command: 'help', description: 'Lihat panduan lengkap semua perintah' },
];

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

function formatTimezoneOffset(offsetHours = 7) {
  const sign = offsetHours >= 0 ? '+' : '-';
  const abs = Math.abs(offsetHours);
  return `${sign}${String(abs).padStart(2, '0')}:00`;
}

function getTimezoneLabel(offsetHours = 7) {
  if (offsetHours === 7) return 'WIB';
  if (offsetHours === 8) return 'WITA';
  if (offsetHours === 9) return 'WIT';
  return `UTC${offsetHours >= 0 ? '+' : ''}${offsetHours}`;
}

export function parseReminderDateTime(input, offsetHours = 7) {
  const trimmed = String(input || '').trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/);
  if (!match) return null;

  const [, year, month, day, hour = '09', minute = '00'] = match;
  const isoWithOffset = `${year}-${month}-${day}T${hour}:${minute}:00${formatTimezoneOffset(offsetHours)}`;
  const parsed = new Date(isoWithOffset);
  if (Number.isNaN(parsed.getTime())) return null;

  // Reject impossible calendar dates like 2026-02-31 or 24:00 rollover
  const check = new Date(parsed.getTime() + offsetHours * 60 * 60 * 1000);
  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() + 1 !== Number(month) ||
    check.getUTCDate() !== Number(day) ||
    check.getUTCHours() !== Number(hour) ||
    check.getUTCMinutes() !== Number(minute)
  ) {
    return null;
  }

  return parsed.toISOString();
}

function formatLocalDateTime(iso, offsetHours = 7) {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso).slice(0, 16);
  const local = new Date(date.getTime() + offsetHours * 60 * 60 * 1000);
  const yyyy = local.getUTCFullYear();
  const mm = String(local.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(local.getUTCDate()).padStart(2, '0');
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const min = String(local.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min} ${getTimezoneLabel(offsetHours)}`;
}

function formatShortDate(iso) {
  if (!iso) return '-';
  return String(iso).slice(0, 10);
}

export function formatApplicationDetail(app, offsetHours = 7) {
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
  if (app.reminder_at && !app.reminder_sent) {
    const note = app.reminder_note ? ` — ${escapeHtml(truncate(app.reminder_note, 150))}` : '';
    lines.push(`⏰ <b>Pengingat:</b> ${escapeHtml(formatLocalDateTime(app.reminder_at, offsetHours))}${note}`);
  }
  if (app.notes) {
    lines.push('', `📝 <b>Catatan:</b>\n${escapeHtml(truncate(app.notes, 1000))}`);
  }
  lines.push(
    '',
    `<i>Tip: <code>/remindapp ${app.id} YYYY-MM-DD HH:MM catatan</code> atau <code>/appnote ${app.id} catatan</code></i>`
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
  rows.push([Markup.button.callback('✍️ Draft Cover Letter', `clapp:${app.id}`)]);
  rows.push([
    Markup.button.callback('✏️ Edit Data', `appedit:${app.id}`),
    Markup.button.callback('🗑️ Hapus', `appdel:${app.id}`),
  ]);
  return Markup.inlineKeyboard(rows).reply_markup;
}

function buildDeleteConfirmKeyboard(appId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Ya, Hapus', `appdelconfirm:${appId}`),
      Markup.button.callback('⬅️ Batal', `appback:${appId}`),
    ],
  ]).reply_markup;
}

function buildAppsListKeyboard(apps, statusFilter, page, totalPages) {
  const rows = [];
  const quickApps = apps.slice(0, APPS_PAGE_SIZE);
  for (let i = 0; i < quickApps.length; i += 5) {
    rows.push(
      quickApps.slice(i, i + 5).map((a) => Markup.button.callback(`#${a.id}`, `appview:${a.id}`))
    );
  }

  if (totalPages > 1) {
    const filterKey = statusFilter || 'all';
    const navRow = [];
    if (page > 1) {
      navRow.push(Markup.button.callback('◀ Prev', `appspage:${filterKey}:${page - 1}`));
    }
    navRow.push(Markup.button.callback(`${page}/${totalPages}`, `appspage:${filterKey}:${page}`));
    if (page < totalPages) {
      navRow.push(Markup.button.callback('Next ▶', `appspage:${filterKey}:${page + 1}`));
    }
    rows.push(navRow);
  }

  return rows.length > 0 ? Markup.inlineKeyboard(rows).reply_markup : undefined;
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

export function formatApplicationList(
  apps,
  statusFilter = null,
  counts = {},
  { page = 1, totalPages = 1, totalCount = null } = {}
) {
  const countLabel = totalCount !== null ? ` (${totalCount})` : '';
  const title = statusFilter
    ? `📋 <b>Daftar Lamaran (${APPLICATION_STATUSES[statusFilter]?.emoji || ''} ${escapeHtml(APPLICATION_STATUSES[statusFilter]?.label || statusFilter)}${totalCount !== null ? ` • ${totalCount}` : ''})</b>`
    : `📋 <b>Daftar Lamaran Kamu${countLabel}</b>`;

  const summaryParts = Object.entries(APPLICATION_STATUSES)
    .filter(([key]) => (counts[key] || 0) > 0)
    .map(([key, meta]) => `${meta.emoji} ${meta.label}: <b>${counts[key]}</b>`);

  const lines = [title];
  if (summaryParts.length > 0) {
    lines.push(summaryParts.join(' • '));
  }
  if (totalPages > 1) {
    lines.push(`<i>Halaman ${page} dari ${totalPages}</i>`);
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
    const remBadge = app.reminder_at && !app.reminder_sent ? ' ⏰' : '';
    lines.push(
      `<b>[${app.id}]</b> ${meta.emoji} ${escapeHtml(truncate(app.title, 80))}${companyText}${remBadge}\n    └ <i>${escapeHtml(meta.label)}</i> • ${escapeHtml(formatShortDate(app.updated_at))}`
    );
  }

  lines.push(
    '',
    'Ketuk tombol <b>#ID</b> di bawah, cari dengan <code>/searchapp</code>, atau backup via <code>/exportapps</code>.'
  );
  return lines.join('\n').slice(0, MAX_TELEGRAM_MSG_LEN);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function downloadTelegramFile(ctx, fileId, maxBytes = MAX_CV_BYTES, timeoutMs = 20_000) {
  const fileLink = await ctx.telegram.getFileLink(fileId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(fileLink.href, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Gagal mengunduh file dari Telegram (HTTP ${response.status}).`);
    }
    const declaredLen = Number(response.headers?.get?.('content-length') || 0);
    if (declaredLen > maxBytes) {
      throw new Error('Ukuran file terlalu besar (maksimal 10 MB).');
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error('Ukuran file terlalu besar (maksimal 10 MB).');
      }
      return buf;
    }

    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Ukuran file terlalu besar (maksimal 10 MB).');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}

function getPendingEdit(pendingEdits, key) {
  const entry = pendingEdits.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    pendingEdits.delete(key);
    return null;
  }
  return entry;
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
  const tzOffset = config.timezoneOffsetHours ?? 7;
  const tzLabel = getTimezoneLabel(tzOffset);
  const allowedChatIds =
    config.allowedChatIds instanceof Set ? config.allowedChatIds : new Set();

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

  // Optional access-control allowlist to prevent unauthorized quota drain & SSRF attempts
  bot.use(async (ctx, next) => {
    if (allowedChatIds.size === 0) {
      return next();
    }
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    if (chatId !== undefined && allowedChatIds.has(String(chatId))) {
      return next();
    }
    console.warn(`[Security] Mengabaikan akses tidak diizinkan dari chat_id=${chatId}`);
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery('Akses bot ini dibatasi untuk pemiliknya.', { show_alert: true }).catch(() => {});
    } else if (ctx.chat?.id) {
      await ctx.reply('⛔ Bot ini bersifat privat dan hanya dapat diakses oleh pemiliknya.').catch(() => {});
    }
  });

  const importBatchItems = (chatId, records) => {
    let statusFallbackCount = 0;
    let urlDroppedCount = 0;

    const prepared = records.map((rec) => {
      const rawUrl = String(rec.url || '').trim();
      let url = '';
      if (rawUrl) {
        if (isValidHttpUrl(rawUrl)) {
          url = rawUrl;
        } else {
          urlDroppedCount += 1;
        }
      }

      const rawStatus = String(rec.status || '').trim();
      let status = 'applied';
      if (rawStatus) {
        const normalized = normalizeApplicationStatus(rawStatus);
        if (normalized) {
          status = normalized;
        } else {
          statusFallbackCount += 1;
        }
      }

      return {
        ...rec,
        url,
        status,
      };
    });

    const stats = db.createApplicationsBatch(chatId, prepared);
    return { ...stats, statusFallbackCount, urlDroppedCount };
  };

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
    });
    const extra = {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    const replyMarkup = buildAppsListKeyboard(apps, statusFilter, safePage, totalPages);
    if (replyMarkup) extra.reply_markup = replyMarkup;
    return { text, extra };
  };

  const generateAndReplyCoverLetter = async (ctx, job) => {
    const user = db.ensureUser(ctx.chat.id);
    if (!user.cv_text) {
      return ctx.reply(
        '❌ Upload CV kamu dulu ya (kirim PDF/DOCX/TXT) sebelum membuat draft cover letter.'
      );
    }

    const statusMsg = await ctx.reply(
      `✍️ Membuat draft cover letter untuk <b>${escapeHtml(truncate(job.title, 100))}</b>...`,
      { parse_mode: 'HTML' }
    );

    try {
      const draft = await matcher.draftCoverLetter(user.cv_text, job, user.preferences || '');
      if (!draft) {
        throw new Error('Gemini mengembalikan teks kosong.');
      }
      const headerLines = [`✍️ <b>Draft Cover Letter — ${escapeHtml(truncate(job.title, 100))}</b>`];
      if (job.company) headerLines.push(`🏢 ${escapeHtml(truncate(job.company, 80))}`);
      headerLines.push('', '');
      const header = headerLines.join('\n');
      await safeEditMessage(
        ctx,
        ctx.chat.id,
        statusMsg.message_id,
        `${header}${escapeHtml(truncate(draft, 3500))}`,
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
      buttons.push([
        Markup.button.callback('✅ Tandai Applied', `apply:${jobKey}`),
        Markup.button.callback('✍️ Cover Letter', `cljob:${jobKey}`),
      ]);
    }
    if (buttons.length > 0) {
      extra.reply_markup = Markup.inlineKeyboard(buttons).reply_markup;
    }

    await bot.telegram.sendMessage(chatId, message, extra);
  };

  const notifySourceError = async (chatId, source, errorMessage) => {
    const msg = [
      '⚠️ <b>Peringatan Sumber Lowongan Bermasalah</b>',
      '',
      `URL ini sudah gagal <b>${source.consecutive_errors}× berturut-turut</b>:`,
      `${escapeHtml(truncate(source.url, 300))}`,
      '',
      `Error terakhir: <code>${escapeHtml(truncate(errorMessage, 300))}</code>`,
      '',
      `Hapus dengan <code>/delurl ${source.id}</code> jika situs memang memblokir bot/sudah pindah, atau ganti ke URL RSS/feed.`,
    ].join('\n');
    await bot.telegram.sendMessage(chatId, msg, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  };

  const notifyReminder = async (chatId, app, kind = 'custom') => {
    const heading =
      kind === 'followup'
        ? `⏰ <b>Waktunya Follow-up Lamaran #${app.id}!</b>`
        : `🔔 <b>Pengingat Lamaran #${app.id}</b>`;
    const lines = [
      heading,
      '',
      `💼 <b>Posisi:</b> ${escapeHtml(truncate(app.title, 200))}`,
    ];
    if (app.company) lines.push(`🏢 <b>Perusahaan:</b> ${escapeHtml(truncate(app.company, 120))}`);
    if (kind === 'followup') {
      lines.push(
        '',
        `Lamaran ini masih berstatus <b>Applied</b> sejak ${escapeHtml(formatShortDate(app.applied_at))}. Saatnya cek email atau kirim pesan follow-up ke HR/recruiter!`
      );
    } else if (app.reminder_note) {
      lines.push('', `📝 <b>Catatan:</b> ${escapeHtml(truncate(app.reminder_note, 500))}`);
    }

    const buttons = [];
    if (isValidHttpUrl(app.url)) {
      buttons.push([Markup.button.url('🔗 Buka Lowongan', app.url)]);
    }
    buttons.push([Markup.button.callback(`📌 Kelola Lamaran (#${app.id})`, `appview:${app.id}`)]);

    await bot.telegram.sendMessage(chatId, lines.join('\n'), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
    });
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
        '⚙️ <b>Kontrol, Filter & Preferensi</b>',
        '<code>/check</code> — Scan & cocokkan lowongan sekarang juga',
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
    const isCsvImport =
      filename.toLowerCase().endsWith('.csv') ||
      mimeType.toLowerCase() === 'text/csv' ||
      caption.startsWith('/importapps');

    if (doc.file_size && doc.file_size > MAX_CV_BYTES) {
      return ctx.reply('❌ Ukuran file terlalu besar (maksimal 10 MB).');
    }

    if (isCsvImport) {
      const statusMsg = await ctx.reply(
        `⏳ Mengimpor lamaran dari <b>${escapeHtml(truncate(filename, 120))}</b>...`,
        { parse_mode: 'HTML' }
      );
      try {
        const buffer = await downloadTelegramFile(ctx, doc.file_id, MAX_CV_BYTES);
        const csvText = buffer.toString('utf8');

        const records = parseCsvRecords(csvText);
        if (records.length === 0) {
          throw new Error('File CSV kosong atau tidak terbaca.');
        }
        const stats = importBatchItems(ctx.chat.id, records);
        const summaryLines = [
          `✅ <b>Import CSV selesai!</b>`,
          `• Ditambahkan: <b>${stats.added}</b>`,
          `• Dilewati (duplikat): <b>${stats.skipped}</b>`,
          `• Baris dilewati (kosong): <b>${stats.failed}</b>`,
        ];
        if (stats.statusFallbackCount > 0) {
          summaryLines.push(`• Status tidak dikenal (jadi <i>applied</i>): <b>${stats.statusFallbackCount}</b>`);
        }
        if (stats.urlDroppedCount > 0) {
          summaryLines.push(`• URL tidak valid (dikosongkan): <b>${stats.urlDroppedCount}</b>`);
        }
        summaryLines.push('', 'Cek hasilnya dengan <code>/apps</code>.');
        await safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, summaryLines.join('\n'), {
          parse_mode: 'HTML',
        });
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

    const records = parseBatchPipeLines(raw);
    const stats = importBatchItems(ctx.chat.id, records);
    const summaryLines = [
      `✅ <b>Import selesai!</b>`,
      `• Ditambahkan: <b>${stats.added}</b>`,
      `• Dilewati (duplikat): <b>${stats.skipped}</b>`,
      `• Baris dilewati (kosong): <b>${stats.failed}</b>`,
    ];
    if (stats.statusFallbackCount > 0) {
      summaryLines.push(`• Status tidak dikenal (jadi <i>applied</i>): <b>${stats.statusFallbackCount}</b>`);
    }
    if (stats.urlDroppedCount > 0) {
      summaryLines.push(`• URL tidak valid (dikosongkan): <b>${stats.urlDroppedCount}</b>`);
    }
    summaryLines.push('', 'Cek hasilnya dengan <code>/apps</code>.');
    await ctx.reply(summaryLines.join('\n'), { parse_mode: 'HTML' });
  });

  bot.command('filters', async (ctx) => {
    const user = db.ensureUser(ctx.chat.id);
    await ctx.reply(
      [
        '🎛️ <b>Filter & Preferensi Pencarian</b>',
        '',
        `✅ <b>Include Keywords:</b> ${user.include_keywords ? `<code>${escapeHtml(user.include_keywords)}</code>` : '<i>(tidak diatur — semua lolos)</i>'}`,
        `🚫 <b>Exclude Keywords (di judul):</b> ${user.exclude_keywords ? `<code>${escapeHtml(user.exclude_keywords)}</code>` : '<i>(tidak diatur)</i>'}`,
        `🧭 <b>Preferensi AI:</b> ${user.preferences ? escapeHtml(truncate(user.preferences, 800)) : '<i>(tidak diatur)</i>'}`,
        `⏰ <b>Auto Follow-up:</b> ${user.followup_days > 0 ? `Setiap ${user.followup_days} hari` : 'Nonaktif'}`,
        '',
        'Ubah dengan:',
        '<code>/filterinclude qa, sdet, test, automation</code>',
        '<code>/filterexclude intern, sales, designer</code>',
        '<code>/prefs Visa sponsorship Europe/UK/Ireland, senior QA</code>',
        '<code>/followupdays 7</code> <i>(kirim <code>-</code> untuk mengosongkan filter/prefs)</i>',
      ].join('\n'),
      { parse_mode: 'HTML' }
    );
  });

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
      `⏰ <b>Pengingat diset untuk Lamaran #${updated.id}!</b>\nWaktu: ${escapeHtml(formatLocalDateTime(updated.reminder_at, tzOffset))}\n\n${formatApplicationDetail(updated, tzOffset)}`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildApplicationKeyboard(updated),
      }
    );
  });

  bot.command('reminders', async (ctx) => {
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
        const note = app.reminder_note ? `\n    └ ${escapeHtml(truncate(app.reminder_note, 100))}` : '';
        lines.push(
          `<b>[${app.id}]</b> ${escapeHtml(formatLocalDateTime(app.reminder_at, tzOffset))}\n    ${escapeHtml(truncate(app.title, 70))}${company}${note}`
        );
      }
    }
    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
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
      Markup.button.callback(`📌 Kelola (#${application.id})`, `appview:${application.id}`),
      Markup.button.callback('✍️ Cover Letter', `cljob:${jobKey}`),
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

  // Inline button: pagination for /apps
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

  // Inline button: draft cover letter for a matched job notification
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

  // Inline button: draft cover letter for a tracked application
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

  // Inline button: delete confirmation prompt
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

  // Inline button: confirmed delete application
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

    await safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, lines.join('\n'), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  });

  return { bot, notifyUser, notifySourceError, notifyReminder };
}
