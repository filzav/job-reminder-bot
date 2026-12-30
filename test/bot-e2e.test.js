import test from 'node:test';
import assert from 'node:assert/strict';
import { Telegram } from 'telegraf';
import { BotDatabase } from '../src/db.js';
import { createTelegramBot } from '../src/bot.js';
import {
  buildAppsListKeyboard,
  formatApplicationDetail,
  formatApplicationList,
  formatCompactDate,
  formatMatchNotification,
  truncate,
} from '../src/bot/formatters.js';
import { buildJobKey } from '../src/jobScraper.js';

function createTestHarness({
  allowedChatIds = new Set(),
  matcher = null,
  probeSource = null,
  fetchJobPage = null,
} = {}) {
  const db = new BotDatabase(':memory:', 70);
  const calls = [];
  let nextMsgId = 100;
  let nextUpdateId = 1;

  const defaultMatcher = matcher || {
    summarizeCv: async () => 'Senior QA Engineer | 7 tahun | Playwright, TS',
    extractJobsFromPage: async () => [],
    evaluateMatch: async () => ({
      score: 90,
      isMatch: true,
      summary: 'Sangat cocok',
      matchingPoints: ['Playwright'],
      missingSkills: [],
    }),
    reviewJobLink: async (_cv, page) => ({
      title: page.title || 'Senior SDET',
      company: 'Acme Tech',
      location: 'Dublin, Ireland',
      score: 88,
      recommendation: 'apply',
      summary: 'Kuat di QA automation dan visa sponsorship tersedia.',
      matchingPoints: ['Playwright & TypeScript'],
      missingSkills: ['Kubernetes'],
      tips: ['Highlight framework automation di ringkasan CV'],
    }),
    draftCoverLetter: async () => 'Dear Hiring Team, I bring 7 years of QA automation experience.',
  };

  const { bot, notifyUser, notifySourceError, notifyReminder, sendWeeklyBackup } = createTelegramBot({
    token: '123456:TESTTOKEN',
    db,
    matcher: defaultMatcher,
    ...(probeSource ? { probeSource } : {}),
    ...(fetchJobPage ? { fetchJobPage } : {}),
    config: {
      checkIntervalMinutes: 30,
      maxJobsPerSource: 5,
      maxFetchBytes: 1024 * 1024,
      timezoneOffsetHours: 7,
      autoBackupDays: 7,
      allowedChatIds,
    },
  });

  // Set botInfo so Telegraf does not call Telegram getMe over the network
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'JobMatcher', username: 'job_matcher_test_bot' };

  // Intercept all outbound Telegram API calls across fresh per-context Telegram instances
  const origCallApi = Telegram.prototype.callApi;
  Telegram.prototype.callApi = async function interceptedCallApi(method, payload) {
    calls.push({ method, payload });
    if (method === 'sendMessage') {
      nextMsgId += 1;
      return {
        message_id: nextMsgId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(payload.chat_id), type: 'private' },
        text: payload.text,
      };
    }
    if (method === 'getFile') {
      return { file_id: payload.file_id, file_path: 'documents/test.txt' };
    }
    return true;
  };
  const restore = () => {
    Telegram.prototype.callApi = origCallApi;
  };

  const sendCommand = async (chatId, text) => {
    const update = {
      update_id: nextUpdateId++,
      message: {
        message_id: nextMsgId++,
        from: { id: chatId, is_bot: false, first_name: 'Tester' },
        chat: { id: chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text,
        entities: text.startsWith('/')
          ? [{ offset: 0, length: text.split(/\s/)[0].length, type: 'bot_command' }]
          : undefined,
      },
    };
    await bot.handleUpdate(update);
  };

  const sendCallback = async (chatId, data, messageId = 200) => {
    const update = {
      update_id: nextUpdateId++,
      callback_query: {
        id: `cb-${nextUpdateId}`,
        from: { id: chatId, is_bot: false, first_name: 'Tester' },
        chat_instance: 'ci-1',
        data,
        message: {
          message_id: messageId,
          chat: { id: chatId, type: 'private' },
          date: Math.floor(Date.now() / 1000),
          text: 'orig',
        },
      },
    };
    await bot.handleUpdate(update);
  };

  const sendDocument = async (chatId, { file_name, mime_type, file_size = 100, caption = '' }) => {
    const update = {
      update_id: nextUpdateId++,
      message: {
        message_id: nextMsgId++,
        from: { id: chatId, is_bot: false, first_name: 'Tester' },
        chat: { id: chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        caption,
        document: {
          file_id: `file-${nextUpdateId}`,
          file_unique_id: `uniq-${nextUpdateId}`,
          file_name,
          mime_type,
          file_size,
        },
      },
    };
    await bot.handleUpdate(update);
  };

  const lastText = () => {
    const msgCalls = calls.filter(
      (c) => c.method === 'sendMessage' || c.method === 'editMessageText'
    );
    return msgCalls[msgCalls.length - 1]?.payload?.text || '';
  };

  return {
    db,
    bot,
    calls,
    notifyUser,
    notifySourceError,
    notifyReminder,
    sendWeeklyBackup,
    sendCommand,
    sendCallback,
    sendDocument,
    lastText,
    cleanup: () => {
      restore();
      db.close();
    },
  };
}

test('E2E Telegram: ALLOWED_CHAT_IDS blocks unauthorized messages and callbacks', async (t) => {
  const h = createTestHarness({ allowedChatIds: new Set(['100']) });
  t.after(h.cleanup);
  await h.sendCommand(999, '/start');
  assert.match(h.lastText(), /bersifat privat/);
  assert.equal(h.db.getUser('999'), undefined);

  await h.sendCallback(999, 'appview:1');
  const cbAnswer = h.calls.find((c) => c.method === 'answerCallbackQuery');
  assert.match(cbAnswer.payload.text, /dibatasi/);

  await h.sendCommand(100, '/start');
  assert.match(h.lastText(), /Job Matcher Bot/);
  assert.ok(h.db.getUser('100'));
});

test('E2E Telegram: CV, URL (SSRF block), filters, prefs, threshold, and /check flow', async (t) => {
  const h = createTestHarness();
  t.after(h.cleanup);
  await h.sendCommand(10, '/help');
  assert.match(h.lastText(), /Daftar Perintah/);

  await h.sendCommand(10, '/cv');
  assert.match(h.lastText(), /belum upload CV/);

  await h.sendCommand(10, '/setcv short');
  assert.match(h.lastText(), /terlalu pendek/);

  await h.sendCommand(
    10,
    '/setcv Senior QA Automation Engineer with 7 years experience in Playwright, TypeScript, and Java.'
  );
  assert.match(h.lastText(), /CV teks berhasil disimpan/);
  assert.match(h.lastText(), /Senior QA Engineer/);

  // Threshold strict integer validation (allows 0, rejects 1e2 / 101)
  await h.sendCommand(10, '/threshold 1e2');
  assert.match(h.lastText(), /saat ini/);
  await h.sendCommand(10, '/threshold 0');
  assert.match(h.lastText(), /0\/100/);
  await h.sendCommand(10, '/threshold 80');
  assert.match(h.lastText(), /80\/100/);

  // Filters & prefs & followupdays
  await h.sendCommand(10, '/filterinclude qa, sdet');
  assert.match(h.lastText(), /qa, sdet/);
  await h.sendCommand(10, '/filterexclude intern');
  await h.sendCommand(10, '/prefs Visa sponsorship Europe');
  await h.sendCommand(10, '/followupdays 5');
  await h.sendCommand(10, '/filters');
  assert.match(h.lastText(), /Visa sponsorship Europe/);
  assert.match(h.lastText(), /5 hari/);

  // /addurl blocks SSRF local/metadata URLs
  await h.sendCommand(10, '/addurl http://127.0.0.1:8080/secret');
  assert.match(h.lastText(), /internal/);
  await h.sendCommand(10, '/addurl http://metadata.google.internal/');
  assert.match(h.lastText(), /internal/);

  // Direct DB add + /listurl + /delurl validation
  const { source } = h.db.addJobSource('10', 'https://jobs.example.com/feed.rss');
  await h.sendCommand(10, '/listurl');
  assert.match(h.lastText(), /jobs\.example\.com/);
  await h.sendCommand(10, '/delurl 1abc');
  assert.match(h.lastText(), /Format:/);
  await h.sendCommand(10, `/delurl ${source.id}`);
  assert.match(h.lastText(), /berhasil dihapus/);

  // /check with no sources
  await h.sendCommand(10, '/check');
  assert.match(h.lastText(), /Belum ada URL/);

  // /status
  await h.sendCommand(10, '/status');
  assert.match(h.lastText(), /80\/100/);
});

test('E2E Telegram: application tracker full lifecycle (apply, dedup, pagination, search, edit, cover letter, reminders, delete confirm, CSV)', async (t) => {
  const h = createTestHarness();
  t.after(h.cleanup);
  h.db.saveUserCv('20', {
    text: 'Senior QA Automation Engineer with Playwright, Selenium, and Java.',
    filename: 'cv.pdf',
  });

  // Notify match -> mark applied -> preserves Cover Letter button -> draft cover letter
  const jobKey = buildJobKey('https://example.com/feed', { url: 'https://example.com/j/1' });
  h.db.markJobSeen('20', {
    sourceId: null,
    jobKey,
    title: 'Senior SDET',
    company: 'Fiserv',
    url: 'https://example.com/j/1',
    matchScore: 92,
    notified: true,
  });
  await h.notifyUser(
    '20',
    { title: 'Senior SDET', company: 'Fiserv', url: 'https://example.com/j/1' },
    { score: 92, summary: 'Great fit', matchingPoints: ['Playwright'], missingSkills: [] },
    { label: 'example.com' },
    jobKey
  );
  await h.sendCallback(20, `apply:${jobKey}`);
  const markupCall = h.calls.find((c) => c.method === 'editMessageReplyMarkup');
  const serializedMarkup = JSON.stringify(markupCall.payload.reply_markup);
  assert.match(serializedMarkup, /Kelola \(#1\)/);
  assert.match(serializedMarkup, /cljob:/);

  // Double-tap apply reports already saved
  await h.sendCallback(20, `apply:${jobKey}`);
  const lastCb = h.calls.filter((c) => c.method === 'answerCallbackQuery').pop();
  assert.match(lastCb.payload.text, /Sudah pernah/);

  // Cover letter via notification & via tracked app
  await h.sendCallback(20, `cljob:${jobKey}`);
  assert.match(h.lastText(), /Dear Hiring Team/);
  await h.sendCallback(20, 'clapp:1');
  assert.match(h.lastText(), /Dear Hiring Team/);

  // Manual /apply + duplicate warning
  await h.sendCommand(20, '/apply QA Engineer | Stockbit | https://careers.stockbit.com/jobs/1');
  assert.match(h.lastText(), /Stockbit/);
  await h.sendCommand(20, '/apply QA Engineer | Stockbit | https://careers.stockbit.com/jobs/1/');
  assert.match(h.lastText(), /sudah ada di daftar kamu/);

  // /editapp & /appstatus & /appnote
  await h.sendCommand(20, '/editapp 2 rename Senior QA Engineer');
  assert.match(h.lastText(), /Senior QA Engineer/);
  await h.sendCommand(20, '/appstatus 2 wawancara User interview');
  assert.match(h.lastText(), /Interview/);
  await h.sendCommand(20, '/appnote 2 Lolos HR');
  assert.match(h.lastText(), /Lolos HR/);

  // Interactive inline edit flow + /cancel
  await h.sendCallback(20, 'appedit:2');
  await h.sendCallback(20, 'apppick:2:location');
  await h.sendCommand(20, 'Jakarta Selatan');
  assert.match(h.lastText(), /Jakarta Selatan/);
  await h.sendCallback(20, 'apppick:2:location');
  await h.sendCommand(20, '/cancel');
  assert.match(h.lastText(), /dibatalkan/);

  // Reminders
  await h.sendCommand(20, '/remindapp 2 2026-12-24 14:00 Interview CTO');
  assert.match(h.lastText(), /2026-12-24 14:00 WIB/);
  await h.sendCommand(20, '/reminders');
  assert.match(h.lastText(), /Interview CTO/);
  await h.sendCommand(20, '/remindapp 2 -');
  assert.match(h.lastText(), /dihapus/);

  // Batch /importapps reporting fallback status & dropped URL
  await h.sendCommand(
    20,
    '/importapps\nRole A | Co A | Remote | not-a-url | typostatus | Note\nRole B | Co B\nRole C | Co C\nRole D | Co D\nRole E | Co E\nRole F | Co F\nRole G | Co G\nRole H | Co H\nRole I | Co I\nRole J | Co J'
  );
  assert.match(h.lastText(), /Ditambahkan: <b>10<\/b>/);
  assert.match(h.lastText(), /Status tidak dikenal.*<b>1<\/b>/);
  assert.match(h.lastText(), /URL tidak valid.*<b>1<\/b>/);

  // Pagination (/apps page 1 -> page 2) & /searchapp with escaped '%'
  await h.sendCommand(20, '/apps');
  assert.match(h.lastText(), /Halaman 1 dari 2/);
  await h.sendCallback(20, 'appspage:all:2');
  assert.match(h.lastText(), /Halaman 2 dari 2/);
  await h.sendCommand(20, '/searchapp %');
  assert.match(h.lastText(), /Tidak ada lamaran/);
  await h.sendCommand(20, '/searchapp Stockbit');
  assert.match(h.lastText(), /Senior QA Engineer/);

  // /exportapps sends CSV document
  await h.sendCommand(20, '/exportapps');
  const docCall = h.calls.find((c) => c.method === 'sendDocument');
  assert.ok(docCall, 'Expected sendDocument call for /exportapps');
  assert.match(docCall.payload.document.filename, /^applications-.*\.csv$/);

  // /autobackup toggle & status + weekly backup document helper
  await h.sendCommand(20, '/autobackup');
  assert.match(h.lastText(), /Aktif \(setiap <b>7 hari<\/b>\)/);
  await h.sendCommand(20, '/autobackup invalid');
  assert.match(h.lastText(), /Format:/);
  await h.sendCommand(20, '/autobackup off');
  assert.match(h.lastText(), /dinonaktifkan/);
  assert.equal(h.db.getUser('20').auto_backup_enabled, 0);
  await h.sendCommand(20, '/autobackup on');
  assert.match(h.lastText(), /diaktifkan/);
  assert.equal(h.db.getUser('20').auto_backup_enabled, 1);

  const allApps = h.db.listApplications('20', null, 100, 0);
  await h.sendWeeklyBackup('20', allApps, '2026-12-19T18:00:00.000Z'); // 2026-12-20 01:00 WIB
  const backupCall = h.calls.filter((c) => c.method === 'sendDocument').pop();
  assert.equal(backupCall.payload.document.filename, 'applications-backup-2026-12-20.csv');
  assert.match(backupCall.payload.caption, /Auto-backup mingguan/);

  // Delete confirmation via /delapp -> cancel -> confirm
  await h.sendCommand(20, '/delapp 2');
  assert.match(h.lastText(), /Yakin mau hapus Lamaran #2/);
  await h.sendCallback(20, 'appback:2');
  assert.match(h.lastText(), /Senior QA Engineer/);
  await h.sendCallback(20, 'appdel:2');
  assert.match(h.lastText(), /Yakin mau hapus/);
  await h.sendCallback(20, 'appdelconfirm:2');
  assert.match(h.lastText(), /berhasil dihapus/);
  assert.equal(h.db.getApplicationById('20', 2), undefined);
});

test('E2E Telegram: document uploads (oversized, CSV import, CV TXT) and notifications', async (t) => {
  const h = createTestHarness();
  t.after(h.cleanup);
  const originalFetch = globalThis.fetch;
  try {
    // Oversized file rejected before download
    await h.sendDocument(30, {
      file_name: 'huge.pdf',
      mime_type: 'application/pdf',
      file_size: 11 * 1024 * 1024,
    });
    assert.match(h.lastText(), /terlalu besar/);

    // Binary PDF with /importapps caption must be rejected instead of parsed as CSV
    await h.sendDocument(30, {
      file_name: 'resume.pdf',
      mime_type: 'application/pdf',
      file_size: 500,
      caption: '/importapps',
    });
    assert.match(h.lastText(), /harus berupa/);
    assert.equal(h.db.countApplications('30'), 0);

    // CSV document upload routes to batch importer
    globalThis.fetch = async () =>
      new Response('title,company,status\nQA Lead,Acme,interview\n', {
        status: 200,
        headers: { 'content-type': 'text/csv' },
      });
    await h.sendDocument(30, { file_name: 'apps.csv', mime_type: 'text/csv', file_size: 200 });
    assert.match(h.lastText(), /Import CSV selesai/);
    assert.equal(h.db.countApplications('30'), 1);

    // TXT document upload routes to CV parser
    globalThis.fetch = async () =>
      new Response('Senior QA Automation Engineer with Playwright, Cypress, and SQL skills.', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    await h.sendDocument(30, { file_name: 'cv.txt', mime_type: 'text/plain', file_size: 200 });
    assert.match(h.lastText(), /CV berhasil disimpan/);

    // Helper notifications (source error alert & reminder)
    await h.notifySourceError('30', { id: 1, url: 'https://bad.example', consecutive_errors: 3 }, 'HTTP 520');
    assert.match(h.lastText(), /3× berturut-turut/);
    await h.notifyReminder('30', { id: 1, title: 'QA Lead', company: 'Acme', applied_at: '2026-12-01T00:00:00.000Z' }, 'followup');
    assert.match(h.lastText(), /Follow-up/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('UI formatters: timezone-aware formatCompactDate and wrapped filter chips', () => {
  // 2026-12-20 00:30 WIB == 2026-12-19 17:30 UTC
  const nowMs = Date.parse('2026-12-19T17:30:00.000Z');
  assert.equal(formatCompactDate('2026-12-19T17:10:00.000Z', 7, nowMs), 'Hari ini');
  assert.equal(formatCompactDate('2026-12-19T16:59:00.000Z', 7, nowMs), 'Kemarin'); // 23:59 WIB previous day
  assert.equal(formatCompactDate('2026-12-19T16:59:00.000Z', 0, nowMs), 'Hari ini'); // same UTC day

  // All 5 active statuses + "Semua" must be rendered across 2 rows (max 4 per row)
  const keyboard = buildAppsListKeyboard([], null, 1, 1, {
    applied: 10,
    screening: 2,
    test: 1,
    interview: 3,
    rejected: 6,
  });
  const chipRows = keyboard.inline_keyboard;
  assert.equal(chipRows.length, 2);
  assert.equal(chipRows[0].length, 4);
  assert.equal(chipRows[1].length, 2);
  assert.equal(chipRows[1][1].callback_data, 'appspage:rejected:1');

  // Unicode surrogate-safe truncate (never leaves lone high surrogate)
  const emojiTrunc = truncate('🔥🔥🔥🔥', 3);
  assert.equal(emojiTrunc, '🔥🔥…');
  for (let i = 0; i < emojiTrunc.length; i += 1) {
    const code = emojiTrunc.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = emojiTrunc.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'Unexpected lone high surrogate');
    }
  }

  // Adversarial HTML-escaped inputs must stay <= 4000 chars with balanced HTML tags
  const bad = '<>&"'.repeat(400);
  const matchMsg = formatMatchNotification(
    { title: bad, company: bad, location: bad },
    { score: 90, summary: bad, matchingPoints: [bad, bad, bad], missingSkills: [bad, bad, bad] },
    { label: bad }
  );
  assert.ok(matchMsg.length <= 4000);
  assert.equal((matchMsg.match(/<blockquote>/g) || []).length, (matchMsg.match(/<\/blockquote>/g) || []).length);
  assert.equal((matchMsg.match(/<b>/g) || []).length, (matchMsg.match(/<\/b>/g) || []).length);

  const appMsg = formatApplicationDetail({
    id: 1,
    title: bad,
    company: bad,
    location: bad,
    status: 'applied',
    notes: bad,
    applied_at: '2026-01-01',
    updated_at: '2026-01-01',
  });
  assert.ok(appMsg.length <= 4000);
  assert.equal((appMsg.match(/<blockquote>/g) || []).length, (appMsg.match(/<\/blockquote>/g) || []).length);

  const listApps = Array.from({ length: 10 }, (_, idx) => ({
    id: idx + 1,
    title: bad,
    company: bad,
    status: 'interview',
    updated_at: '2026-12-01',
  }));
  const listMsg = formatApplicationList(listApps, null, { interview: 10 }, { page: 1, totalPages: 2, totalCount: 15 });
  assert.ok(listMsg.length <= 4000);
  assert.equal((listMsg.match(/<b>/g) || []).length, (listMsg.match(/<\/b>/g) || []).length);
  assert.equal((listMsg.match(/<i>/g) || []).length, (listMsg.match(/<\/i>/g) || []).length);
});

test('E2E Telegram: instant link recommendation (/review + bare URL) and smart /addurl feed swap', async (t) => {
  const h = createTestHarness({
    fetchJobPage: async (url) => ({
      finalUrl: url,
      title: 'Senior SDET',
      company: 'Acme Tech',
      location: 'Dublin',
      content: 'Senior SDET role with Playwright, TypeScript, and visa sponsorship.',
    }),
    probeSource: async (url) => {
      if (url.includes('/careers')) {
        return {
          reachable: true,
          sourceType: 'html',
          finalUrl: url,
          itemCount: null,
          discoveredFeeds: [{ url: 'https://93.184.216.34/feed.rss', title: 'RSS', type: 'application/rss+xml' }],
          error: null,
        };
      }
      return {
        reachable: false,
        sourceType: null,
        finalUrl: url,
        itemCount: null,
        discoveredFeeds: [],
        error: 'HTTP 403 Forbidden',
      };
    },
  });
  t.after(h.cleanup);

  // /review requires CV first & blocks SSRF
  await h.sendCommand(40, '/review https://93.184.216.34/jobs/1');
  assert.match(h.lastText(), /Upload CV kamu dulu/);

  h.db.saveUserCv('40', { text: 'Senior QA Automation Engineer with Playwright and TypeScript.', filename: 'cv.pdf' });
  await h.sendCommand(40, '/review http://127.0.0.1/secret');
  assert.match(h.lastText(), /internal/);

  // Pasting a bare URL directly in chat triggers instant review with verdict, tips, and Apply button
  await h.sendCommand(40, 'https://93.184.216.34/jobs/sdet');
  assert.match(h.lastText(), /Rekomendasi: Layak Apply!/);
  assert.match(h.lastText(), /88\/100/);
  assert.match(h.lastText(), /Tips Melamar/);

  const reviewEdit = h.calls.filter((c) => c.method === 'editMessageText').pop();
  const applyBtn = reviewEdit.payload.reply_markup.inline_keyboard
    .flat()
    .find((b) => b.callback_data?.startsWith('apply:'));
  assert.ok(applyBtn, 'Expected Mark Applied button on review result');

  // Tapping Mark Applied saves the reviewed job directly into applications
  await h.sendCallback(40, applyBtn.callback_data);
  assert.equal(h.db.countApplications('40'), 1);

  // Re-reviewing the same URL shows Kelola (#1) instead of Tandai Applied
  await h.sendCommand(40, '/review https://93.184.216.34/jobs/sdet');
  const secondEdit = h.calls.filter((c) => c.method === 'editMessageText').pop();
  assert.match(JSON.stringify(secondEdit.payload.reply_markup), /appview:1/);

  // Active inline URL edit takes priority over bare URL auto-review
  await h.sendCallback(40, 'apppick:1:url');
  await h.sendCommand(40, 'https://93.184.216.34/jobs/updated-url');
  assert.match(h.lastText(), /URL lamaran #1 diperbarui/);
  assert.equal(h.db.getApplicationById('40', 1).url, 'https://93.184.216.34/jobs/updated-url');

  // Smart /addurl probes site, recommends RSS feed, and swaps in 1 tap via swapfeed:<id>
  await h.sendCommand(40, '/addurl https://93.184.216.34/careers');
  assert.match(h.lastText(), /Rekomendasi:.*RSS\/Atom feed/);
  const addCall = h.calls.filter((c) => c.method === 'sendMessage').pop();
  const swapBtn = addCall.payload.reply_markup.inline_keyboard
    .flat()
    .find((b) => b.callback_data?.startsWith('swapfeed:'));
  assert.ok(swapBtn, 'Expected swapfeed inline button');
  await h.sendCallback(40, swapBtn.callback_data);
  assert.match(h.lastText(), /diganti ke RSS\/Atom Feed/);
  assert.equal(h.db.listJobSources('40')[0].url, 'https://93.184.216.34/feed.rss');

  // /review with URL + pasted JD text works for client-side SPAs without scraping
  await h.sendCommand(
    40,
    '/review https://93.184.216.34/job-detail/spa-1\nSenior QA Automation Engineer at Acme Berlin. Required: Playwright, TypeScript, CI/CD, API testing, visa sponsorship included.'
  );
  assert.match(h.lastText(), /Rekomendasi: Layak Apply!/);
  const spaEdit = h.calls.filter((c) => c.method === 'editMessageText').pop();
  assert.match(JSON.stringify(spaEdit.payload.reply_markup), /job-detail\/spa-1/);

  // Unreachable /addurl warns immediately
  await h.sendCommand(40, '/addurl https://93.184.216.34/blocked');
  assert.match(h.lastText(), /Peringatan tes awal.*HTTP 403/);
});
