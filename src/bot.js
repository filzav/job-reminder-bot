import { Telegraf, Markup } from 'telegraf';
import { serializeApplicationsCsv } from './csvUtils.js';
import {
  escapeHtml,
  formatLocalDate,
  formatMatchNotification,
  formatShortDate,
  isValidHttpUrl,
  truncate,
} from './bot/formatters.js';
import { registerCoreHandlers } from './bot/handlers/core.js';
import { registerApplicationHandlers } from './bot/handlers/applications.js';
import { registerReviewHandlers } from './bot/handlers/review.js';

export {
  APPLICATION_STATUSES,
  BOT_COMMANDS,
  EDITABLE_FIELDS,
  normalizeApplicationEditField,
  normalizeApplicationStatus,
} from './bot/constants.js';
export {
  formatApplicationDetail,
  formatApplicationList,
  formatMatchNotification,
  parseReminderDateTime,
} from './bot/formatters.js';

export function createTelegramBot({ token, db, matcher, config, probeSource, fetchJobPage }) {
  const bot = new Telegraf(token);
  const pendingEdits = new Map();
  const tzOffset = config.timezoneOffsetHours ?? 7;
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

  const sendWeeklyBackup = async (chatId, apps, nowIso = new Date().toISOString()) => {
    const csv = serializeApplicationsCsv(apps);
    const today = formatLocalDate(nowIso, tzOffset);
    const intervalDays = config.autoBackupDays ?? 7;
    const label =
      intervalDays === 7 ? 'Auto-backup mingguan' : `Auto-backup (${intervalDays} hari)`;
    await bot.telegram.sendDocument(
      chatId,
      { source: Buffer.from(csv, 'utf8'), filename: `applications-backup-${today}.csv` },
      {
        caption: `📦 <b>${label}:</b> ${apps.length} lamaran (${today}).\n<i>Import kembali kapan saja dengan mengirim file ini ke chat · /autobackup off untuk mematikan.</i>`,
        parse_mode: 'HTML',
      }
    );
  };

  registerCoreHandlers(bot, { db, matcher, config, notifyUser, notifySourceError, probeSource });
  registerApplicationHandlers(bot, { db, matcher, pendingEdits, tzOffset, config });
  // Register after application handlers so interactive field edits take priority over bare URL auto-review
  registerReviewHandlers(bot, { db, matcher, config, fetchJobPage });

  return { bot, notifyUser, notifySourceError, notifyReminder, sendWeeklyBackup };
}
