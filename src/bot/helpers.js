import {
  APPLICATION_STATUSES,
  MAX_CV_BYTES,
  MAX_TELEGRAM_MSG_LEN,
  normalizeApplicationStatus,
} from './constants.js';
import { escapeHtml, isValidHttpUrl, truncate } from './formatters.js';

export function isClearToken(value) {
  return ['-', 'clear', 'hapus', 'kosong', 'none'].includes(String(value || '').trim().toLowerCase());
}

export function pruneExpiredPendingEdits(pendingEdits, nowMs = Date.now()) {
  for (const [k, entry] of pendingEdits.entries()) {
    if (entry?.expiresAt && nowMs > entry.expiresAt) {
      pendingEdits.delete(k);
    }
  }
}

export function getPendingEdit(pendingEdits, key) {
  const entry = pendingEdits.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    pendingEdits.delete(key);
    return null;
  }
  return entry;
}

export function applyApplicationFieldEdit(db, chatId, appId, field, rawValue) {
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

export async function sendChatActionSafe(ctx, action = 'typing') {
  try {
    if (ctx?.chat?.id && typeof ctx.sendChatAction === 'function') {
      await ctx.sendChatAction(action);
    }
  } catch {
    // Non-critical micro-interaction; ignore transient failures
  }
}

export async function editMessageIgnoreNotModified(ctx, text, extra, logLabel = 'pesan') {
  try {
    await ctx.editMessageText(text, extra);
  } catch (err) {
    if (!String(err.message).includes('not modified')) {
      console.error(`[Bot] Gagal ${logLabel}:`, err.message);
    }
  }
}

function formatByteLimit(maxBytes) {
  if (maxBytes >= 1024 * 1024) {
    const mb = maxBytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  return `${Math.round(maxBytes / 1024)} KB`;
}

export async function safeEditMessage(ctx, chatId, messageId, text, extra = {}) {
  let safeText = String(text || '');
  if (safeText.length > MAX_TELEGRAM_MSG_LEN) {
    if (extra.parse_mode === 'HTML') {
      // Avoid breaking HTML tags/entities if caller exceeded limit
      safeText = escapeHtml(truncate(safeText.replace(/<[^>]+>/g, ''), Math.floor(MAX_TELEGRAM_MSG_LEN / 2)));
    } else {
      safeText = truncate(safeText, MAX_TELEGRAM_MSG_LEN);
    }
  }
  try {
    await ctx.telegram.editMessageText(chatId, messageId, undefined, safeText, extra);
  } catch (err) {
    if (String(err.message).includes('not modified')) {
      return;
    }
    console.error('[Bot] Gagal edit pesan, mencoba reply baru:', err.message);
    try {
      await ctx.reply(safeText, extra);
    } catch (replyErr) {
      console.error('[Bot] Gagal kirim reply fallback:', replyErr.message);
    }
  }
}

export async function downloadTelegramFile(ctx, fileId, maxBytes = MAX_CV_BYTES, timeoutMs = 20_000) {
  const fileLink = await ctx.telegram.getFileLink(fileId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const limitLabel = formatByteLimit(maxBytes);
  try {
    const response = await fetch(fileLink.href, { signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`Gagal mengunduh file dari Telegram (HTTP ${response.status}).`);
    }
    const declaredLen = Number(response.headers?.get?.('content-length') || 0);
    if (declaredLen > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`Ukuran file terlalu besar (maksimal ${limitLabel}).`);
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error(`Ukuran file terlalu besar (maksimal ${limitLabel}).`);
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
        throw new Error(`Ukuran file terlalu besar (maksimal ${limitLabel}).`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}

export function importBatchItems(db, chatId, records) {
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
}

export function formatImportSummary(stats, heading = 'Import selesai!') {
  const summaryLines = [
    `✅ <b>${heading}</b>`,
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
  return summaryLines.join('\n');
}
