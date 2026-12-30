import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BotDatabase } from '../src/db.js';
import {
  checkDueBackups,
  checkDueReminders,
  checkUserJobs,
  runScheduledCheckAllUsers,
} from '../src/monitor.js';
import { GeminiQuotaExhaustedError } from '../src/matcher.js';

test('db migration: upgrades legacy SQLite file DB to WAL mode without losing existing rows', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-bot-mig-'));
  const dbFile = path.join(tmpDir, 'legacy.db');

  try {
    // Seed a legacy schema lacking the newer filter, error-alert, and reminder columns
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      CREATE TABLE users (
        chat_id TEXT PRIMARY KEY,
        cv_text TEXT,
        cv_filename TEXT,
        cv_summary TEXT,
        cv_updated_at TEXT,
        match_threshold INTEGER NOT NULL DEFAULT 70,
        created_at TEXT NOT NULL
      );
      CREATE TABLE job_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        url TEXT NOT NULL,
        label TEXT,
        source_type TEXT DEFAULT 'auto',
        last_checked_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(chat_id, url)
      );
      CREATE TABLE applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        job_key TEXT,
        title TEXT NOT NULL,
        company TEXT DEFAULT '',
        location TEXT DEFAULT '',
        url TEXT DEFAULT '',
        match_score INTEGER,
        status TEXT NOT NULL DEFAULT 'applied',
        notes TEXT DEFAULT '',
        applied_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO users (chat_id, cv_text, match_threshold, created_at)
        VALUES ('1001', 'Legacy QA CV text with enough characters', 80, '2026-01-01T00:00:00.000Z');
      INSERT INTO job_sources (chat_id, url, label, created_at)
        VALUES ('1001', 'https://legacy.example.com/feed.rss', 'legacy.example.com', '2026-01-01T00:00:00.000Z');
      INSERT INTO applications (chat_id, title, company, status, applied_at, updated_at)
        VALUES ('1001', 'QA Engineer', 'Stockbit', 'interview', '2026-01-05T00:00:00.000Z', '2026-01-10T00:00:00.000Z');
    `);
    raw.close();

    // Open with BotDatabase -> triggers additive migrations + WAL + indexes
    const db = new BotDatabase(dbFile, 70);
    const mode = db.db.prepare('PRAGMA journal_mode').get().journal_mode;
    assert.equal(String(mode).toLowerCase(), 'wal');

    const user = db.getUser('1001');
    assert.equal(user.match_threshold, 80);
    assert.equal(user.include_keywords, '');
    assert.equal(user.followup_days, 7);
    assert.equal(user.auto_backup_enabled, 1);
    assert.equal(user.last_backup_at, null);

    const sources = db.listJobSources('1001');
    assert.equal(sources.length, 1);
    assert.equal(sources[0].consecutive_errors, 0);

    const apps = db.listApplications('1001');
    assert.equal(apps.length, 1);
    assert.equal(apps[0].title, 'QA Engineer');
    assert.equal(apps[0].reminder_sent, 0);

    // Ensure duplicate empty-company check works properly without collapsing distinct companies
    const dupEmpty1 = db.createApplication('1001', { title: 'SDET', company: '' });
    const dupEmpty2 = db.createApplication('1001', { title: 'sdet', company: '' });
    const distinctCompany = db.createApplication('1001', { title: 'SDET', company: 'Fiserv' });
    assert.equal(dupEmpty1.created, true);
    assert.equal(dupEmpty2.created, false);
    assert.equal(distinctCompany.created, true);

    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('monitor: skip reasons, detail enrichment, evaluation error tolerance, and multi-user scheduler stop', async () => {
  const db = new BotDatabase(':memory:', 70);

  // no_cv
  assert.deepEqual(
    await checkUserJobs('u1', { db, matcher: {}, notify: async () => {} }),
    { skipped: true, reason: 'no_cv' }
  );

  // no_sources
  db.saveUserCv('u1', { text: 'Senior QA Engineer CV with enough text.', filename: 'cv.pdf' });
  assert.deepEqual(
    await checkUserJobs('u1', { db, matcher: {}, notify: async () => {} }),
    { skipped: true, reason: 'no_sources' }
  );

  db.addJobSource('u1', 'https://jobs.example.com/list');

  // detailFetcher enriches short description; transient eval error skips job without marking seen
  let seenDesc = '';
  let evalAttempts = 0;
  const res = await checkUserJobs('u1', {
    db,
    scraper: async () => ({
      sourceType: 'rss',
      finalUrl: 'https://jobs.example.com/list',
      jobs: [
        { title: 'Job Detail', url: 'https://jobs.example.com/detail/1', description: 'Short' },
        { title: 'Job Fail', url: 'https://jobs.example.com/detail/2', description: 'Long enough '.repeat(25) },
      ],
    }),
    detailFetcher: async () => 'Full detailed description with Playwright, TypeScript, and CI/CD.',
    matcher: {
      evaluateMatch: async (_cv, job) => {
        evalAttempts += 1;
        if (job.title === 'Job Fail') {
          throw new Error('Temporary Gemini glitch');
        }
        seenDesc = job.description;
        return { score: 85, isMatch: true, summary: 'Match', matchingPoints: [], missingSkills: [] };
      },
    },
    notify: async () => {},
  });
  assert.match(seenDesc, /Playwright, TypeScript/);
  assert.equal(evalAttempts, 2);
  assert.equal(res.newJobsEvaluated, 1);
  assert.equal(res.matchesFound, 1);
  assert.equal(db.getUserStats('u1').seenCount, 1);

  // Multi-user runScheduledCheckAllUsers stops remaining users on GeminiQuotaExhaustedError
  db.saveUserCv('u2', { text: 'Second user CV with enough text.', filename: 'cv2.pdf' });
  db.addJobSource('u2', 'https://jobs2.example.com/feed.rss');
  const origCheck = await runScheduledCheckAllUsers({
    db,
    maxJobsPerSource: 2,
    scraper: async () => {
      throw new GeminiQuotaExhaustedError('Daily limit reached');
    },
    matcher: {},
    notify: async () => {},
  });
  assert.equal(origCheck.length, 1);
  assert.equal(origCheck[0].quotaExhausted, true);

  db.close();
});

test('checkDueReminders: isolates send errors and retries failed reminder next run', async () => {
  const db = new BotDatabase(':memory:', 70);
  const { application: a1 } = db.createApplication('901', { title: 'Role A', company: 'Co A' });
  const { application: a2 } = db.createApplication('901', { title: 'Role B', company: 'Co B' });
  db.setApplicationReminder('901', a1.id, '2026-12-01T00:00:00.000Z', 'First');
  db.setApplicationReminder('901', a2.id, '2026-12-02T00:00:00.000Z', 'Second');

  const delivered = [];
  const res1 = await checkDueReminders({
    db,
    nowIso: '2026-12-20T00:00:00.000Z',
    notifyReminder: async (_chatId, app) => {
      if (app.id === a1.id) throw new Error('Network error');
      delivered.push(app.id);
    },
  });
  assert.deepEqual(res1, { customSent: 1, followupSent: 0, errors: 1 });
  assert.deepEqual(delivered, [a2.id]);
  assert.equal(db.getApplicationById('901', a1.id).reminder_sent, 0);
  assert.equal(db.getApplicationById('901', a2.id).reminder_sent, 1);

  const res2 = await checkDueReminders({
    db,
    nowIso: '2026-12-20T01:00:00.000Z',
    notifyReminder: async (_chatId, app) => delivered.push(app.id),
  });
  assert.deepEqual(res2, { customSent: 1, followupSent: 0, errors: 0 });
  assert.deepEqual(delivered, [a2.id, a1.id]);
  db.close();
});

test('checkDueBackups: respects disable flags, empty accounts, interval pacing, and error isolation', async () => {
  const db = new BotDatabase(':memory:', 70);

  // Disabled globally (backupDays = 0)
  const disabledRes = await checkDueBackups({
    db,
    backupDays: 0,
    sendBackup: async () => {
      throw new Error('Should not be called');
    },
  });
  assert.deepEqual(disabledRes, { skipped: true, reason: 'disabled', sent: 0, errors: 0 });

  // u_empty has no applications; u_off opted out; u_fail fails first time; u_ok succeeds
  db.ensureUser('u_empty');
  db.createApplication('u_off', { title: 'Opted Out QA', company: 'Co' });
  db.setUserAutoBackup('u_off', false);
  db.createApplication('u_fail', { title: 'Fail First QA', company: 'Co1' });
  db.createApplication('u_ok', { title: 'OK QA', company: 'Co2' });

  const sentTo = [];
  const res1 = await checkDueBackups({
    db,
    backupDays: 7,
    nowIso: '2026-12-01T00:00:00.000Z',
    sendBackup: async (chatId, apps) => {
      if (chatId === 'u_fail') throw new Error('Telegram timeout');
      sentTo.push({ chatId, count: apps.length });
    },
  });
  assert.deepEqual(res1, { sent: 1, errors: 1 });
  assert.deepEqual(sentTo, [{ chatId: 'u_ok', count: 1 }]);
  assert.equal(db.getUser('u_ok').last_backup_at, '2026-12-01T00:00:00.000Z');
  assert.equal(db.getUser('u_fail').last_backup_at, null);

  // 3 days later: u_fail retries and succeeds; u_ok is not due yet
  const res2 = await checkDueBackups({
    db,
    backupDays: 7,
    nowIso: '2026-12-04T00:00:00.000Z',
    sendBackup: async (chatId, apps) => {
      sentTo.push({ chatId, count: apps.length });
    },
  });
  assert.deepEqual(res2, { sent: 1, errors: 0 });
  assert.deepEqual(sentTo, [
    { chatId: 'u_ok', count: 1 },
    { chatId: 'u_fail', count: 1 },
  ]);

  // 7 days after u_ok's first backup: u_ok is due again; u_fail is not yet due (only 4 days)
  const res3 = await checkDueBackups({
    db,
    backupDays: 7,
    nowIso: '2026-12-08T00:00:00.000Z',
    sendBackup: async (chatId, apps) => {
      sentTo.push({ chatId, count: apps.length });
    },
  });
  assert.deepEqual(res3, { sent: 1, errors: 0 });
  assert.equal(sentTo[2].chatId, 'u_ok');

  // Corrupted non-ISO last_backup_at self-heals instead of stalling backups forever
  db.db.prepare(`UPDATE users SET last_backup_at = 'not-a-date' WHERE chat_id = ?`).run('u_fail');
  const res4 = await checkDueBackups({
    db,
    backupDays: 7,
    nowIso: '2026-12-09T00:00:00.000Z',
    sendBackup: async (chatId) => {
      sentTo.push({ chatId, count: 1 });
    },
  });
  assert.deepEqual(res4, { sent: 1, errors: 0 });
  assert.equal(db.getUser('u_fail').last_backup_at, '2026-12-09T00:00:00.000Z');

  // DB validation: empty title on createApplication, score clamp & NaN rejection on updateApplication
  assert.throws(() => db.createApplication('u_ok', { title: '   ' }), /kosong/);
  const existingApp = db.listApplications('u_ok', null, 1, 0)[0];
  const clampedApp = db.updateApplication('u_ok', existingApp.id, { matchScore: 150 });
  assert.equal(clampedApp.match_score, 100);
  assert.throws(() => db.updateApplication('u_ok', existingApp.id, { matchScore: 'abc' }), /angka/);

  // Monitor caps failed evaluation attempts at maxJobsPerSource
  db.saveUserCv('u_cap', { text: 'Senior QA Engineer CV with enough characters.', filename: 'cv.pdf' });
  db.addJobSource('u_cap', 'https://cap.example.com/feed.rss');
  let failCalls = 0;
  await checkUserJobs('u_cap', {
    db,
    maxJobsPerSource: 2,
    scraper: async () => ({
      sourceType: 'rss',
      finalUrl: 'https://cap.example.com/feed.rss',
      jobs: Array.from({ length: 10 }, (_, idx) => ({
        title: `Role ${idx}`,
        url: `https://cap.example.com/j/${idx}`,
        description: 'Long description '.repeat(20),
      })),
    }),
    matcher: {
      evaluateMatch: async () => {
        failCalls += 1;
        throw new Error('Transient error');
      },
    },
    notify: async () => {},
  });
  assert.equal(failCalls, 2);

  // replaceJobSourceUrl updates URL, resets error state, and blocks duplicates
  const s1 = db.addJobSource('u_cap', 'https://board.example.com/jobs').source;
  const s2 = db.addJobSource('u_cap', 'https://other.example.com/feed.rss').source;
  db.updateSourceStatus(s1.id, { error: 'HTTP 520' });
  const dupSwap = db.replaceJobSourceUrl('u_cap', s1.id, 'https://other.example.com/feed.rss/');
  assert.equal(dupSwap.updated, false);
  assert.equal(dupSwap.reason, 'duplicate');

  const okSwap = db.replaceJobSourceUrl('u_cap', s1.id, 'https://board.example.com/feed.rss');
  assert.equal(okSwap.updated, true);
  assert.equal(okSwap.source.url, 'https://board.example.com/feed.rss');
  assert.equal(okSwap.source.consecutive_errors, 0);
  assert.equal(db.replaceJobSourceUrl('u_cap', 99999, 'https://x.example.com').reason, 'not_found');
  assert.ok(s2.id > 0);

  db.close();
});
