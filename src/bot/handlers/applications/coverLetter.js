import { GeminiQuotaExhaustedError } from '../../../matcher.js';
import { escapeHtml, truncate } from '../../formatters.js';
import { safeEditMessage, sendChatActionSafe } from '../../helpers.js';

export function registerCoverLetterHandlers(bot, { db, matcher }) {
  const inFlightChats = new Set();

  const generateAndReplyCoverLetter = async (ctx, job) => {
    const chatKey = String(ctx.chat.id);
    if (inFlightChats.has(chatKey)) {
      return ctx.reply('⏳ Draft cover letter sebelumnya masih diproses, tunggu sebentar ya.');
    }

    const user = db.ensureUser(ctx.chat.id);
    if (!user.cv_text) {
      return ctx.reply(
        '❌ Upload CV kamu dulu ya (kirim PDF/DOCX/TXT) sebelum membuat draft cover letter.'
      );
    }

    inFlightChats.add(chatKey);
    try {
      await sendChatActionSafe(ctx, 'typing');
      const statusMsg = await ctx.reply(
        `✍️ Membuat draft cover letter untuk <b>${escapeHtml(truncate(job.title, 100))}</b>...`,
        { parse_mode: 'HTML' }
      );

      try {
        const draft = await matcher.draftCoverLetter(user.cv_text, job, user.preferences || '');
        if (!draft) {
          throw new Error('Gemini mengembalikan teks kosong.');
        }
        const headerLines = [`✍️ <b>Draft Cover Letter · ${escapeHtml(truncate(job.title, 100))}</b>`];
        if (job.company) headerLines.push(escapeHtml(truncate(job.company, 80)));
        headerLines.push('', `<blockquote>${escapeHtml(truncate(draft, 3500))}</blockquote>`);
        await safeEditMessage(
          ctx,
          ctx.chat.id,
          statusMsg.message_id,
          headerLines.join('\n'),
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
    } finally {
      inFlightChats.delete(chatKey);
    }
  };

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
}
