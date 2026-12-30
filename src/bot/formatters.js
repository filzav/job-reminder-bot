import { Markup } from 'telegraf';
import {
  APPLICATION_STATUSES,
  APPS_PAGE_SIZE,
  MAX_TELEGRAM_MSG_LEN,
} from './constants.js';

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function truncate(str, maxLen) {
  const s = String(str || '');
  if (maxLen <= 0) return '';
  if (s.length <= maxLen) return s;
  // Split by Unicode code points so surrogate pairs (emoji) are never sliced in half
  const chars = Array.from(s);
  if (chars.length <= maxLen) return s;
  return `${chars.slice(0, Math.max(0, maxLen - 1)).join('')}…`;
}

function escapeHtmlBounded(str, maxChars, maxHtmlLen = maxChars * 2) {
  let limit = maxChars;
  let escaped = escapeHtml(truncate(str, limit));
  while (escaped.length > maxHtmlLen && limit > 4) {
    limit = Math.max(4, Math.floor((limit * maxHtmlLen) / escaped.length) - 1);
    escaped = escapeHtml(truncate(str, limit));
  }
  return escaped;
}

export function joinLinesWithinLimit(lines, maxLen = MAX_TELEGRAM_MSG_LEN) {
  const suffix = '\n<i>… (sebagian dipotong karena batas panjang Telegram)</i>';
  const out = [];
  let len = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = String(lines[i] ?? '');
    const sep = out.length > 0 ? 1 : 0;
    const isLast = i === lines.length - 1;
    const reserve = isLast ? 0 : suffix.length;
    if (len + sep + line.length + reserve > maxLen) {
      if (out.length === 0) {
        // Fallback: single line itself exceeds maxLen -> strip tags before truncating safely
        const plain = line.replace(/<[^>]+>/g, '');
        return escapeHtml(truncate(plain, Math.floor(maxLen / 2)));
      }
      out.push(suffix.slice(1));
      break;
    }
    out.push(line);
    len += sep + line.length;
  }

  return out.join('\n');
}

export function isValidHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatTimezoneOffset(offsetHours = 7) {
  const sign = offsetHours >= 0 ? '+' : '-';
  const abs = Math.abs(offsetHours);
  return `${sign}${String(abs).padStart(2, '0')}:00`;
}

export function getTimezoneLabel(offsetHours = 7) {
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

export function formatLocalDateTime(iso, offsetHours = 7) {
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

export function formatLocalDate(iso, offsetHours = 7) {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso).slice(0, 10);
  const local = new Date(date.getTime() + offsetHours * 60 * 60 * 1000);
  const yyyy = local.getUTCFullYear();
  const mm = String(local.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(local.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function formatShortDate(iso) {
  if (!iso) return '-';
  return String(iso).slice(0, 10);
}

const MONTH_SHORT_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

export function formatCompactDate(iso, offsetHours = 7, nowMs = Date.now()) {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return formatShortDate(iso);
  const offsetMs = offsetHours * 60 * 60 * 1000;
  const nowLocalDay = Math.floor((nowMs + offsetMs) / 86_400_000);
  const dateLocalDay = Math.floor((date.getTime() + offsetMs) / 86_400_000);
  const diffDays = nowLocalDay - dateLocalDay;
  if (diffDays === 0) return 'Hari ini';
  if (diffDays === 1) return 'Kemarin';
  if (diffDays > 1 && diffDays < 7) return `${diffDays} hari lalu`;
  const local = new Date(date.getTime() + offsetMs);
  return `${local.getUTCDate()} ${MONTH_SHORT_ID[local.getUTCMonth()]} ${local.getUTCFullYear()}`;
}

function formatScoreBar(score, segments = 5) {
  const clamped = Math.min(100, Math.max(0, Number(score) || 0));
  const filled = Math.round((clamped / 100) * segments);
  return `${'▰'.repeat(filled)}${'▱'.repeat(segments - filled)}`;
}

const PIPELINE_STEPS = ['applied', 'screening', 'test', 'interview', 'offer'];

function formatPipelineIndicator(status) {
  if (status === 'rejected') return '❌ Proses berakhir (Rejected)';
  if (status === 'withdrawn') return '🚫 Dibatalkan (Withdrawn)';
  const currentIdx = PIPELINE_STEPS.indexOf(status);
  if (currentIdx === -1) return '';
  return PIPELINE_STEPS.map((step, idx) => {
    const label = APPLICATION_STATUSES[step].label;
    if (idx < currentIdx) return `<s>${label}</s>`;
    if (idx === currentIdx) return `<b>[${label}]</b>`;
    return label;
  }).join(' › ');
}

export function formatMatchNotification(job, evaluation, source) {
  const scoreEmoji = evaluation.score >= 85 ? '🔥' : '✅';
  const bar = formatScoreBar(evaluation.score);
  const metaParts = [];
  if (job.company) metaParts.push(escapeHtmlBounded(job.company, 100, 180));
  if (job.location) metaParts.push(escapeHtmlBounded(job.location, 80, 140));

  const lines = [
    `${scoreEmoji} <b>${escapeHtmlBounded(job.title, 200, 320)}</b>`,
    metaParts.length > 0 ? metaParts.join(' · ') : '',
    `<code>${bar}</code> <b>${evaluation.score}/100</b>${source?.label ? ` · ${escapeHtmlBounded(source.label, 80, 140)}` : ''}`,
  ].filter(Boolean);

  if (evaluation.summary) {
    lines.push('', `<blockquote>${escapeHtmlBounded(evaluation.summary, 1100, 1400)}</blockquote>`);
  }

  if (evaluation.matchingPoints?.length > 0) {
    lines.push('', '<b>Cocok dengan CV:</b>');
    for (const point of evaluation.matchingPoints.slice(0, 3)) {
      lines.push(`• ${escapeHtmlBounded(point, 350, 450)}`);
    }
  }

  if (evaluation.missingSkills?.length > 0) {
    lines.push('', '<b>Perlu diperhatikan:</b>');
    for (const skill of evaluation.missingSkills.slice(0, 3)) {
      lines.push(`• ${escapeHtmlBounded(skill, 350, 450)}`);
    }
  }

  return joinLinesWithinLimit(lines, MAX_TELEGRAM_MSG_LEN);
}

const RECOMMENDATION_META = {
  apply: { emoji: '🔥', label: 'Layak Apply!' },
  consider: { emoji: '🤔', label: 'Pertimbangkan Dulu' },
  skip: { emoji: '⏭️', label: 'Skip / Kurang Cocok' },
};

export function formatJobReview(review, url, threshold = 70) {
  const verdict = RECOMMENDATION_META[review.recommendation] || RECOMMENDATION_META.consider;
  const bar = formatScoreBar(review.score);
  const metaParts = [];
  if (review.company) metaParts.push(escapeHtmlBounded(review.company, 100, 180));
  if (review.location) metaParts.push(escapeHtmlBounded(review.location, 80, 140));
  let hostLabel;
  try {
    hostLabel = new URL(url).hostname;
  } catch {
    hostLabel = '';
  }

  const lines = [
    `${verdict.emoji} <b>Rekomendasi: ${verdict.label}</b>`,
    `💼 <b>${escapeHtmlBounded(review.title, 200, 320)}</b>`,
    metaParts.length > 0 ? metaParts.join(' · ') : '',
    `<code>${bar}</code> <b>${review.score}/100</b> (target ≥${threshold})${hostLabel ? ` · ${escapeHtmlBounded(hostLabel, 60, 100)}` : ''}`,
  ].filter(Boolean);

  if (review.summary) {
    lines.push('', `<blockquote>${escapeHtmlBounded(review.summary, 900, 1200)}</blockquote>`);
  }

  if (review.matchingPoints?.length > 0) {
    lines.push('', '<b>Cocok dengan CV:</b>');
    for (const point of review.matchingPoints.slice(0, 3)) {
      lines.push(`• ${escapeHtmlBounded(point, 300, 400)}`);
    }
  }

  if (review.missingSkills?.length > 0) {
    lines.push('', '<b>Gap / Perlu Diperhatikan:</b>');
    for (const skill of review.missingSkills.slice(0, 3)) {
      lines.push(`• ${escapeHtmlBounded(skill, 300, 400)}`);
    }
  }

  if (review.tips?.length > 0) {
    lines.push('', '<b>💡 Tips Melamar / Tailor CV:</b>');
    for (const tip of review.tips.slice(0, 3)) {
      lines.push(`• ${escapeHtmlBounded(tip, 300, 400)}`);
    }
  }

  return joinLinesWithinLimit(lines, MAX_TELEGRAM_MSG_LEN);
}

export function formatApplicationDetail(app, offsetHours = 7) {
  const meta = APPLICATION_STATUSES[app.status] || { label: app.status, emoji: '📌' };
  const subtitle = [
    app.company ? escapeHtmlBounded(app.company, 120, 200) : '',
    app.location ? escapeHtmlBounded(app.location, 100, 180) : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const lines = [
    `${meta.emoji} <b>#${app.id} · ${escapeHtmlBounded(app.title, 200, 320)}</b>`,
  ];
  if (subtitle) lines.push(subtitle);

  const pipeline = formatPipelineIndicator(app.status);
  if (pipeline) lines.push('', pipeline);

  const infoLines = [];
  if (app.match_score !== null && app.match_score !== undefined) {
    infoLines.push(`Skor: <code>${formatScoreBar(app.match_score)}</code> <b>${app.match_score}/100</b>`);
  }
  infoLines.push(`Status: <b>${escapeHtml(meta.label)}</b>`);
  infoLines.push(`Apply: ${escapeHtml(formatShortDate(app.applied_at))} · Update: ${escapeHtml(formatCompactDate(app.updated_at, offsetHours))}`);
  lines.push('', ...infoLines);

  if (app.reminder_at && !app.reminder_sent) {
    const note = app.reminder_note ? ` — ${escapeHtmlBounded(app.reminder_note, 150, 250)}` : '';
    lines.push(`⏰ Pengingat: <b>${escapeHtml(formatLocalDateTime(app.reminder_at, offsetHours))}</b>${note}`);
  }
  if (app.notes) {
    lines.push('', `<blockquote>${escapeHtmlBounded(app.notes, 1000, 1400)}</blockquote>`);
  }
  return joinLinesWithinLimit(lines, MAX_TELEGRAM_MSG_LEN);
}

export function formatApplicationList(
  apps,
  statusFilter = null,
  counts = {},
  { page = 1, totalPages = 1, totalCount = null, offsetHours = 7 } = {}
) {
  const countLabel = totalCount !== null ? ` (${totalCount})` : '';
  const title = statusFilter
    ? `📋 <b>Lamaran · ${APPLICATION_STATUSES[statusFilter]?.emoji || ''} ${escapeHtml(APPLICATION_STATUSES[statusFilter]?.label || statusFilter)}${countLabel}</b>`
    : `📋 <b>Daftar Lamaran${countLabel}</b>`;

  const summaryParts = Object.entries(APPLICATION_STATUSES)
    .filter(([key]) => (counts[key] || 0) > 0)
    .map(([key, meta]) => `${meta.emoji} ${counts[key]}`);

  const lines = [title];
  if (summaryParts.length > 0) {
    lines.push(summaryParts.join('  '));
  }
  if (totalPages > 1) {
    lines.push(`<i>Halaman ${page} dari ${totalPages}</i>`);
  }
  lines.push('');

  if (apps.length === 0) {
    lines.push(
      statusFilter
        ? 'Belum ada lamaran dengan status ini.'
        : 'Belum ada lamaran tersimpan. Klik <b>Tandai Applied</b> di notifikasi lowongan, atau ketik:\n<code>/apply Posisi | Perusahaan | URL</code>'
    );
    return lines.join('\n');
  }

  for (const app of apps) {
    const meta = APPLICATION_STATUSES[app.status] || { label: app.status, emoji: '📌' };
    const companyText = app.company ? ` — ${escapeHtmlBounded(app.company, 50, 90)}` : '';
    const remBadge = app.reminder_at && !app.reminder_sent ? ' ⏰' : '';
    lines.push(
      `<b>[${app.id}]</b> ${meta.emoji} ${escapeHtmlBounded(app.title, 70, 120)}${companyText}${remBadge}\n<i>${escapeHtml(meta.label)} · ${escapeHtml(formatCompactDate(app.updated_at, offsetHours))}</i>`
    );
  }

  return joinLinesWithinLimit(lines, MAX_TELEGRAM_MSG_LEN);
}

export function buildMainMenuKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🔎 Scan Lowongan', 'nav:check'),
      Markup.button.callback('📋 Lamaran', 'appspage:all:1'),
    ],
    [
      Markup.button.callback('🌐 URL Sumber', 'nav:sources'),
      Markup.button.callback('🎛️ Filter & Prefs', 'nav:filters'),
    ],
    [
      Markup.button.callback('📊 Status', 'nav:status'),
      Markup.button.callback('⏰ Pengingat', 'nav:reminders'),
    ],
  ]).reply_markup;
}

export function buildApplicationKeyboard(app) {
  const rows = [];
  if (isValidHttpUrl(app.url)) {
    rows.push([Markup.button.url('🔗 Buka Lowongan', app.url)]);
  }

  const makeBtn = (key) => {
    const meta = APPLICATION_STATUSES[key];
    const active = app.status === key;
    return Markup.button.callback(
      active ? `✓ ${meta.label}` : `${meta.emoji} ${meta.label}`,
      `appst:${app.id}:${key}`
    );
  };

  // Compact 3-row mobile-friendly pipeline grid
  rows.push([makeBtn('applied'), makeBtn('screening'), makeBtn('test')]);
  rows.push([makeBtn('interview'), makeBtn('offer')]);
  rows.push([makeBtn('rejected'), makeBtn('withdrawn')]);

  rows.push([
    Markup.button.callback('✍️ Cover Letter', `clapp:${app.id}`),
    Markup.button.callback('✏️ Edit Data', `appedit:${app.id}`),
  ]);
  rows.push([
    Markup.button.callback('⬅️ Daftar', 'appspage:all:1'),
    Markup.button.callback(`🗑️ Hapus #${app.id}`, `appdel:${app.id}`),
  ]);
  return Markup.inlineKeyboard(rows).reply_markup;
}

export function buildDeleteConfirmKeyboard(appId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Ya, Hapus', `appdelconfirm:${appId}`),
      Markup.button.callback('⬅️ Batal', `appback:${appId}`),
    ],
  ]).reply_markup;
}

export function buildAppsListKeyboard(apps, statusFilter, page, totalPages, counts = {}) {
  const rows = [];

  // Status filter chips (wraps cleanly across rows, up to 4 buttons per row, no active statuses hidden)
  const chipKeys = ['applied', 'screening', 'test', 'interview', 'offer', 'rejected', 'withdrawn'].filter(
    (k) => (counts[k] || 0) > 0 || k === statusFilter
  );
  if (chipKeys.length > 0) {
    const allChips = [
      Markup.button.callback(statusFilter ? 'Semua' : '✓ Semua', 'appspage:all:1'),
      ...chipKeys.map((k) => {
        const meta = APPLICATION_STATUSES[k];
        const label = statusFilter === k ? `✓ ${meta.label}` : `${meta.emoji} ${counts[k] || 0}`;
        return Markup.button.callback(label, `appspage:${k}:1`);
      }),
    ];
    for (let i = 0; i < allChips.length; i += 4) {
      rows.push(allChips.slice(i, i + 4));
    }
  }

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

export function buildEditFieldKeyboard(appId) {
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
