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
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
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

export function formatShortDate(iso) {
  if (!iso) return '-';
  return String(iso).slice(0, 10);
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

export function buildApplicationKeyboard(app) {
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

export function buildDeleteConfirmKeyboard(appId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Ya, Hapus', `appdelconfirm:${appId}`),
      Markup.button.callback('⬅️ Batal', `appback:${appId}`),
    ],
  ]).reply_markup;
}

export function buildAppsListKeyboard(apps, statusFilter, page, totalPages) {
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
