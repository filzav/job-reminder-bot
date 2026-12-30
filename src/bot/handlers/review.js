import { Markup } from 'telegraf';
import {
  assertSafePublicUrl,
  buildJobKey,
  fetchSingleJobPage,
} from '../../jobScraper.js';
import { GeminiQuotaExhaustedError } from '../../matcher.js';
import {
  escapeHtml,
  formatJobReview,
  isValidHttpUrl,
  truncate,
} from '../formatters.js';
import { safeEditMessage, sendChatActionSafe } from '../helpers.js';

const BARE_URL_REGEX = /^https?:\/\/\S+$/i;

export function registerReviewHandlers(
  bot,
  { db, matcher, config, fetchJobPage = fetchSingleJobPage }
) {
  const inFlightReviews = new Set();

  const runReviewFlow = async (ctx, rawUrl) => {
    const chatKey = String(ctx.chat.id);
    if (inFlightReviews.has(chatKey)) {
      return ctx.reply('⏳ Analisis link lowongan sebelumnya masih diproses, tunggu sebentar ya.');
    }

    const user = db.ensureUser(ctx.chat.id);
    if (!user.cv_text) {
      return ctx.reply(
        '❌ Upload CV kamu dulu ya (kirim PDF/DOCX/TXT atau <code>/setcv</code>) supaya aku bisa kasih rekomendasi dari link ini.',
        { parse_mode: 'HTML' }
      );
    }

    let safeUrl;
    try {
      safeUrl = await assertSafePublicUrl(rawUrl);
    } catch (err) {
      return ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }

    inFlightReviews.add(chatKey);
    try {
      await sendChatActionSafe(ctx, 'typing');
      const statusMsg = await ctx.reply(
        `🔎 Membaca & menganalisis lowongan...\n<code>${escapeHtml(truncate(safeUrl, 200))}</code>`,
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );

      try {
        const page = await fetchJobPage(safeUrl, { maxBytes: config.maxFetchBytes });
        const review = await matcher.reviewJobLink(
          user.cv_text,
          page,
          user.match_threshold,
          user.preferences || ''
        );

        const finalUrl = page.finalUrl || safeUrl;
        const jobKey = buildJobKey(
          finalUrl,
          { title: review.title, company: review.company, url: finalUrl },
          finalUrl
        );
        db.markJobSeen(ctx.chat.id, {
          sourceId: null,
          jobKey,
          title: review.title,
          company: review.company,
          url: finalUrl,
          matchScore: review.score,
          notified: true,
        });

        const existingApp = db.findDuplicateApplication(ctx.chat.id, {
          jobKey,
          title: review.title,
          company: review.company,
          url: finalUrl,
        });

        const buttons = [];
        if (isValidHttpUrl(finalUrl)) {
          buttons.push([Markup.button.url('🔗 Buka Lowongan', finalUrl)]);
        }
        const actionRow = [];
        if (existingApp) {
          actionRow.push(
            Markup.button.callback(`📌 Kelola (#${existingApp.id})`, `appview:${existingApp.id}`)
          );
        } else if (jobKey && `apply:${jobKey}`.length <= 64) {
          actionRow.push(Markup.button.callback('✅ Tandai Applied', `apply:${jobKey}`));
        }
        if (jobKey && `cljob:${jobKey}`.length <= 64) {
          actionRow.push(Markup.button.callback('✍️ Cover Letter', `cljob:${jobKey}`));
        }
        if (actionRow.length > 0) buttons.push(actionRow);

        await safeEditMessage(
          ctx,
          ctx.chat.id,
          statusMsg.message_id,
          formatJobReview(review, finalUrl, user.match_threshold),
          {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            ...(buttons.length > 0 ? { reply_markup: Markup.inlineKeyboard(buttons).reply_markup } : {}),
          }
        );
      } catch (err) {
        const msg =
          err instanceof GeminiQuotaExhaustedError
            ? err.message
            : `Gagal menganalisis link: ${err.message}`;
        await safeEditMessage(ctx, ctx.chat.id, statusMsg.message_id, `❌ ${escapeHtml(msg)}`, {
          parse_mode: 'HTML',
        });
      }
    } finally {
      inFlightReviews.delete(chatKey);
    }
  };

  bot.command('review', async (ctx) => {
    const arg = ctx.message.text.replace(/^\/review(@\w+)?\s*/i, '').trim();
    if (!arg) {
      return ctx.reply(
        [
          '🔍 <b>Analisis & Rekomendasi 1 Link Lowongan</b>',
          '',
          'Kirim <code>/review https://contoh.com/jobs/123</code> atau cukup <b>paste langsung link lowongannya</b> di chat ini.',
          '<i>Bot akan menilai kecocokan dengan CV & preferensimu lalu memberi rekomendasi (Layak Apply / Pertimbangkan / Skip) beserta tips melamar.</i>',
        ].join('\n'),
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    }
    await runReviewFlow(ctx, arg);
  });

  // Auto-review when user pastes a single bare http(s) URL (only if not inside a pending inline edit)
  bot.on('text', async (ctx, next) => {
    const text = String(ctx.message?.text || '').trim();
    if (!BARE_URL_REGEX.test(text)) {
      return next();
    }
    await runReviewFlow(ctx, text);
  });
}
