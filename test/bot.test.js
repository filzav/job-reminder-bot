import test from 'node:test';
import assert from 'node:assert/strict';
import { BotDatabase } from '../src/db.js';
import { parseCvBuffer } from '../src/cvParser.js';
import {
  assertSafePublicUrl,
  buildJobKey,
  extractHtmlDigest,
  isBlockedIp,
  parseJsonJobs,
  scrapeJobsFromSource,
  stripHtml,
} from '../src/jobScraper.js';
import {
  checkDueReminders,
  checkUserJobs,
  matchesKeywordFilters,
} from '../src/monitor.js';
import {
  formatApplicationDetail,
  formatApplicationList,
  formatMatchNotification,
  normalizeApplicationEditField,
  normalizeApplicationStatus,
  parseReminderDateTime,
} from '../src/bot.js';
import {
  parseBatchPipeLines,
  parseCsvRecords,
  serializeApplicationsCsv,
} from '../src/csvUtils.js';
import {
  GeminiQuotaExhaustedError,
  JobMatcher,
  parseRetryDelayMs,
} from '../src/matcher.js';

test('BotDatabase: CRUD users, CV, job sources, and seen jobs', () => {
  const db = new BotDatabase(':memory:', 70);

  const user = db.ensureUser('12345');
  assert.equal(user.chat_id, '12345');
  assert.equal(user.match_threshold, 70);

  db.saveUserCv('12345', {
    text: 'Senior Backend Engineer with Node.js, TypeScript, PostgreSQL, and Docker experience.',
    filename: 'resume.pdf',
    summary: 'Backend Engineer (Node.js, TS, Postgres)',
  });
  const updated = db.getUser('12345');
  assert.equal(updated.cv_filename, 'resume.pdf');
  assert.match(updated.cv_text, /Node\.js/);

  const add1 = db.addJobSource('12345', 'https://example.com/careers');
  assert.equal(add1.added, true);
  const addDup = db.addJobSource('12345', 'https://example.com/careers');
  assert.equal(addDup.added, false);
  const addDupSlashHash = db.addJobSource('12345', 'https://EXAMPLE.com/careers/#open');
  assert.equal(addDupSlashHash.added, false);
  assert.equal(addDupSlashHash.source.id, add1.source.id);

  assert.equal(db.listJobSources('12345').length, 1);

  db.markJobSeen('12345', {
    sourceId: add1.source.id,
    jobKey: 'job-hash-1',
    title: 'Backend Engineer',
    company: 'Acme',
    url: 'https://example.com/jobs/1',
    matchScore: 88,
    notified: true,
  });
  assert.equal(db.isJobSeen('12345', 'job-hash-1'), true);
  assert.equal(db.isJobSeen('12345', 'job-hash-2'), false);

  const stats = db.getUserStats('12345');
  assert.deepEqual(stats, {
    sourcesCount: 1,
    seenCount: 1,
    matchedCount: 1,
    applicationsCount: 0,
  });

  assert.equal(db.resetSeenJobs('12345'), 1);
  assert.equal(db.isJobSeen('12345', 'job-hash-1'), false);

  db.markJobSeen('12345', {
    sourceId: add1.source.id,
    jobKey: 'job-hash-cascade',
    title: 'Backend Engineer',
    company: 'Acme',
    url: 'https://example.com/jobs/2',
    matchScore: 80,
    notified: true,
  });
  assert.equal(db.isJobSeen('12345', 'job-hash-cascade'), true);

  assert.equal(db.removeJobSource('12345', add1.source.id), true);
  assert.equal(db.listJobSources('12345').length, 0);
  assert.equal(db.isJobSeen('12345', 'job-hash-cascade'), false);

  db.close();
});

test('parseCvBuffer: parses TXT buffer and rejects unsupported/short input', async () => {
  const validBuf = Buffer.from(
    'Filza - Fullstack Developer. Skills: JavaScript, React, Node.js, SQL, REST APIs.'
  );
  const text = await parseCvBuffer(validBuf, 'my-cv.txt', 'text/plain');
  assert.match(text, /Fullstack Developer/);

  await assert.rejects(
    () => parseCvBuffer(Buffer.from('too short'), 'short.txt', 'text/plain'),
    /terlalu pendek/
  );

  await assert.rejects(
    () => parseCvBuffer(Buffer.from('binary'), 'photo.png', 'image/png'),
    /belum didukung/
  );
});

test('jobScraper helpers: extractHtmlDigest, parseJsonJobs, and buildJobKey', () => {
  const html = `
    <html>
      <head><title>Careers at Acme</title></head>
      <body>
        <script>console.log('ignore me')</script>
        <h1>Open Roles</h1>
        <a href="/jobs/backend">Senior Node.js Engineer</a>
      </body>
    </html>
  `;
  const digest = extractHtmlDigest(html, 'https://acme.com/careers');
  assert.match(digest, /Senior Node\.js Engineer \(https:\/\/acme\.com\/jobs\/backend\)/);
  assert.doesNotMatch(digest, /ignore me/);

  const jsonJobs = parseJsonJobs(
    {
      jobs: [
        {
          title: 'Frontend Engineer',
          company_name: 'Beta Corp',
          candidate_required_location: 'Remote',
          url: 'https://beta.com/jobs/fe',
          description: '<p>Build React apps</p>',
        },
      ],
    },
    'https://beta.com/api/jobs'
  );
  assert.equal(jsonJobs.length, 1);
  assert.equal(jsonJobs[0].title, 'Frontend Engineer');
  assert.equal(jsonJobs[0].description, 'Build React apps');

  const key1 = buildJobKey('https://acme.com/careers', {
    title: 'Backend Engineer',
    url: 'https://acme.com/jobs/1#apply',
  });
  const key2 = buildJobKey('https://acme.com/careers', {
    title: 'Backend Engineer',
    url: 'https://acme.com/jobs/1',
  });
  assert.equal(key1, key2);
});

test('monitor checkUserJobs: notifies only matching unseen jobs and deduplicates on rerun', async () => {
  const db = new BotDatabase(':memory:', 75);
  db.saveUserCv('999', {
    text: 'Experienced Node.js Backend Developer with PostgreSQL and Telegram Bot API experience.',
    filename: 'cv.pdf',
  });
  db.addJobSource('999', 'https://jobs.example.com/feed.rss');

  const fakeScraper = async () => ({
    sourceType: 'rss',
    jobs: [
      {
        title: 'Node.js Backend Developer',
        company: 'Tech ID',
        location: 'Remote',
        url: 'https://jobs.example.com/1',
        description:
          'We are looking for a Node.js Backend Developer experienced in PostgreSQL, REST APIs, and cloud deployments. Minimum 2 years of experience building scalable services.',
      },
      {
        title: 'Graphic Designer',
        company: 'Creative Studio',
        location: 'Jakarta',
        url: 'https://jobs.example.com/2',
        description:
          'Looking for a Graphic Designer skilled in Adobe Illustrator, Photoshop, branding, and social media visual design for our agency clients.',
      },
    ],
  });

  const fakeMatcher = {
    async evaluateMatch(_cv, job, threshold) {
      const score = job.title.includes('Node.js') ? 90 : 25;
      return {
        score,
        isMatch: score >= threshold,
        summary: `Evaluasi untuk ${job.title}`,
        matchingPoints: score >= threshold ? ['Kuat di Node.js & PostgreSQL'] : [],
        missingSkills: score >= threshold ? [] : ['Adobe Illustrator'],
      };
    },
  };

  const notifications = [];
  const fakeNotify = async (chatId, job, evaluation, source) => {
    notifications.push({ chatId, job, evaluation, formatted: formatMatchNotification(job, evaluation, source) });
  };

  // First run: 2 jobs evaluated, 1 match notified
  const run1 = await checkUserJobs('999', {
    db,
    matcher: fakeMatcher,
    notify: fakeNotify,
    scraper: fakeScraper,
  });
  assert.equal(run1.skipped, false);
  assert.equal(run1.newJobsEvaluated, 2);
  assert.equal(run1.matchesFound, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].formatted, /Node\.js Backend Developer/);
  assert.match(notifications[0].formatted, /90\/100/);

  // Second run: both jobs already seen -> 0 new evaluated, 0 new notifications
  const run2 = await checkUserJobs('999', {
    db,
    matcher: fakeMatcher,
    notify: fakeNotify,
    scraper: fakeScraper,
  });
  assert.equal(run2.newJobsEvaluated, 0);
  assert.equal(run2.matchesFound, 0);
  assert.equal(notifications.length, 1);

  db.close();
});

test('parseJsonJobs: extracts nested company and location objects without [object Object]', () => {
  const jobs = parseJsonJobs(
    [
      {
        title: 'QA Engineer',
        company: { name: 'Acme Corp' },
        location: { name: 'Jakarta, ID' },
        url: 'https://acme.com/jobs/qa',
        description: '<p>Test automation</p>',
      },
    ],
    'https://acme.com/api/jobs'
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].company, 'Acme Corp');
  assert.equal(jobs[0].location, 'Jakarta, ID');
});

test('buildJobKey: prevents collisions when sourceUrl redirects to finalUrl', () => {
  const keyA = buildJobKey(
    'https://example.com/careers',
    { title: 'Job A', company: 'Co', url: 'https://www.example.com/careers/' },
    'https://www.example.com/careers/'
  );
  const keyB = buildJobKey(
    'https://example.com/careers',
    { title: 'Job B', company: 'Co', url: 'https://www.example.com/careers/' },
    'https://www.example.com/careers/'
  );
  assert.notEqual(keyA, keyB);
});

test('scrapeJobsFromSource: ignores non-URL RSS guid and handles XHTML fallback', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (url.includes('rss')) {
        return new Response(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><item><title>Dev</title><guid isPermaLink="false">job-123</guid><description>Desc</description></item></channel></rss>`,
          { status: 200, headers: { 'content-type': 'application/rss+xml' } }
        );
      }
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE html><html><head><title>Careers</title></head><body><a href="/jobs/1">Backend Dev</a></body></html>`,
        { status: 200, headers: { 'content-type': 'application/xhtml+xml' } }
      );
    };

    const rssRes = await scrapeJobsFromSource('https://example.com/feed.rss', {
      skipSafetyCheck: true,
    });
    assert.equal(rssRes.sourceType, 'rss');
    assert.equal(rssRes.jobs[0].url, 'https://example.com/feed.rss');

    const xhtmlRes = await scrapeJobsFromSource('https://example.com/careers', {
      skipSafetyCheck: true,
      extractJobsWithAi: async () => [{ title: 'Backend Dev', url: 'https://example.com/jobs/1' }],
    });
    assert.equal(xhtmlRes.sourceType, 'html');
    assert.equal(xhtmlRes.jobs.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('monitor checkUserJobs: retries notification on failure, avoids aborting loop, and skips refetching finalUrl', async () => {
  const db = new BotDatabase(':memory:', 70);
  db.saveUserCv('777', { text: 'Backend Node.js Developer CV with sufficient length.', filename: 'cv.pdf' });
  db.addJobSource('777', 'https://example.com/careers');

  let detailFetches = 0;
  const fakeScraper = async () => ({
    sourceType: 'html',
    finalUrl: 'https://www.example.com/careers/',
    jobs: [
      { title: 'Job One', company: 'Co', url: 'https://www.example.com/careers/', description: 'Short' },
      { title: 'Job Two', company: 'Co', url: 'https://www.example.com/careers/', description: 'Short' },
    ],
  });
  const fakeDetailFetcher = async () => {
    detailFetches += 1;
    return 'Should not fetch listing page';
  };
  const fakeMatcher = {
    async evaluateMatch(_cv, job) {
      return { score: 90, isMatch: true, summary: job.title, matchingPoints: [], missingSkills: [] };
    },
  };

  let failFirst = true;
  const sent = [];
  const fakeNotify = async (_chatId, job) => {
    if (failFirst && job.title === 'Job One') {
      failFirst = false;
      throw new Error('Telegram 429');
    }
    sent.push(job.title);
  };

  const run1 = await checkUserJobs('777', {
    db,
    matcher: fakeMatcher,
    notify: fakeNotify,
    scraper: fakeScraper,
    detailFetcher: fakeDetailFetcher,
  });
  assert.equal(detailFetches, 0);
  assert.equal(run1.notifyErrors.length, 1);
  assert.equal(run1.matchesFound, 1);
  assert.deepEqual(sent, ['Job Two']);

  // Job One was NOT marked seen, so second run retries and delivers it
  const run2 = await checkUserJobs('777', {
    db,
    matcher: fakeMatcher,
    notify: fakeNotify,
    scraper: fakeScraper,
    detailFetcher: fakeDetailFetcher,
  });
  assert.equal(run2.matchesFound, 1);
  assert.deepEqual(sent, ['Job Two', 'Job One']);

  db.close();
});

test('JobMatcher.evaluateMatch: throws on malformed JSON response', async () => {
  const matcher = new JobMatcher('fake-key');
  matcher.ai = {
    models: {
      generateContent: async () => ({ text: 'not valid json at all' }),
    },
  };
  await assert.rejects(
    () => matcher.evaluateMatch('cv text', { title: 'Dev', description: 'desc' }, 70),
    /tidak valid/
  );
});

test('formatMatchNotification: truncates oversized fields to stay within Telegram limit', () => {
  const huge = 'A'.repeat(5000);
  const msg = formatMatchNotification(
    { title: huge, company: huge, location: huge },
    { score: 92, summary: huge, matchingPoints: [huge, huge, huge], missingSkills: [huge, huge, huge] },
    { label: huge }
  );
  assert.ok(msg.length <= 4000, `Expected <= 4000, got ${msg.length}`);
});

test('parseRetryDelayMs: parses Gemini retry delays and clamps range', () => {
  assert.equal(parseRetryDelayMs(new Error('{"retryDelay":"7s"}')), 7000);
  assert.equal(parseRetryDelayMs(new Error('Please retry in 12.5s.')), 12500);
  assert.equal(parseRetryDelayMs(new Error('retry in 500ms')), 1000);
  assert.equal(parseRetryDelayMs(new Error('{"retryDelay":"120s"}')), 60000);
  assert.equal(parseRetryDelayMs(new Error('generic error')), null);
});

test('JobMatcher: retries transient 429/503 with retryDelay and paces sequential calls', async () => {
  const sleeps = [];
  const matcher = new JobMatcher('fake-key', 'gemini-3.5-flash-lite', {
    minDelayMs: 4000,
    maxRetries: 2,
    sleep: async (ms) => sleeps.push(ms),
  });

  let attempts = 0;
  matcher.ai = {
    models: {
      generateContent: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('{"error":{"code":429,"message":"Rate limit. Please retry in 6s"}}');
        }
        return { text: '{"score":82,"summary":"Cocok","matchingPoints":["JS"],"missingSkills":[]}' };
      },
    },
  };

  const res1 = await matcher.evaluateMatch('cv', { title: 'Dev', description: 'JS' }, 70);
  assert.equal(res1.score, 82);
  assert.equal(attempts, 2);
  assert.equal(sleeps[0], 6000);

  // Second call immediately after should trigger pacing sleep
  const sleepsBeforeSecond = sleeps.length;
  await matcher.evaluateMatch('cv', { title: 'Dev 2', description: 'JS' }, 70);
  assert.ok(sleeps.length > sleepsBeforeSecond, 'Expected pacing sleep before second call');
  assert.ok(sleeps[sleepsBeforeSecond] > 0 && sleeps[sleepsBeforeSecond] <= 4000);
});

test('JobMatcher: throws GeminiQuotaExhaustedError immediately on daily quota without retrying', async () => {
  const sleeps = [];
  const matcher = new JobMatcher('fake-key', 'gemini-3.5-flash-lite', {
    minDelayMs: 4000,
    maxRetries: 3,
    sleep: async (ms) => sleeps.push(ms),
  });

  let attempts = 0;
  matcher.ai = {
    models: {
      generateContent: async () => {
        attempts += 1;
        throw new Error(
          '{"error":{"code":429,"message":"Quota exceeded for GenerateRequestsPerDayPerProjectPerModel-FreeTier"}}'
        );
      },
    },
  };

  await assert.rejects(
    () => matcher.evaluateMatch('cv', { title: 'Dev', description: 'JS' }, 70),
    GeminiQuotaExhaustedError
  );
  assert.equal(attempts, 1);
  assert.equal(sleeps.length, 0);
});

test('monitor checkUserJobs: stops immediately on GeminiQuotaExhaustedError without blaming site', async () => {
  const db = new BotDatabase(':memory:', 70);
  db.saveUserCv('555', { text: 'Backend Node.js Developer CV with sufficient length.', filename: 'cv.pdf' });
  db.addJobSource('555', 'https://site-a.example.com/careers');
  db.addJobSource('555', 'https://site-b.example.com/careers');

  let scrapedCount = 0;
  const fakeScraper = async () => {
    scrapedCount += 1;
    throw new GeminiQuotaExhaustedError('Kuota harian Gemini API habis (429).');
  };

  const result = await checkUserJobs('555', {
    db,
    matcher: {},
    notify: async () => {},
    scraper: fakeScraper,
  });

  assert.equal(result.quotaExhausted, true);
  assert.equal(scrapedCount, 1);
  assert.equal(result.sourceErrors.length, 1);
  assert.equal(result.sourceErrors[0].url, 'Gemini API');
  const sources = db.listJobSources('555');
  assert.equal(sources[0].last_error, null);

  db.close();
});

test('BotDatabase applications: CRUD, idempotency on jobKey, filters, and survives source removal', () => {
  const db = new BotDatabase(':memory:', 70);
  const { source } = db.addJobSource('321', 'https://jobs.example.com/feed.rss');

  // Create from notified job (idempotent on jobKey)
  const first = db.createApplication('321', {
    jobKey: 'abc123def456',
    title: 'Senior QA Engineer',
    company: 'Acme',
    url: 'https://jobs.example.com/1',
    matchScore: 88,
  });
  assert.equal(first.created, true);
  assert.equal(first.application.status, 'applied');

  const dup = db.createApplication('321', {
    jobKey: 'abc123def456',
    title: 'Senior QA Engineer',
    company: 'Acme',
  });
  assert.equal(dup.created, false);
  assert.equal(dup.application.id, first.application.id);

  // Manual applications with null jobKey should not collide when distinct,
  // but duplicates by URL or (company + title) must be rejected
  const manual1 = db.createApplication('321', {
    title: 'SDET',
    company: 'Beta',
    url: 'https://beta.com/jobs/1',
  });
  const manualDupUrl = db.createApplication('321', {
    title: 'SDET (Updated Title)',
    company: 'Beta Corp',
    url: 'https://BETA.com/jobs/1/#apply',
  });
  const manualDupName = db.createApplication('321', {
    title: '  sdet  ',
    company: 'beta',
    url: '',
  });
  const manual2 = db.createApplication('321', { title: 'Backend Dev', company: 'Gamma' });
  assert.equal(manual1.created, true);
  assert.equal(manualDupUrl.created, false);
  assert.equal(manualDupUrl.application.id, manual1.application.id);
  assert.equal(manualDupName.created, false);
  assert.equal(manualDupName.application.id, manual1.application.id);
  assert.equal(manual2.created, true);

  // Deleting job source must NOT delete tracked applications
  assert.equal(db.removeJobSource('321', source.id), true);
  assert.equal(db.listApplications('321').length, 3);

  // Update status and notes
  const updated = db.updateApplicationStatus(
    '321',
    first.application.id,
    'interview',
    'User interview Selasa 14:00'
  );
  assert.equal(updated.status, 'interview');
  assert.equal(updated.notes, 'User interview Selasa 14:00');

  const updatedNote = db.updateApplicationNotes('321', first.application.id, 'Final round Jumat');
  assert.equal(updatedNote.notes, 'Final round Jumat');
  assert.equal(updatedNote.status, 'interview');

  // Edit multiple fields including rename and clearing optional URL
  const edited = db.updateApplication('321', first.application.id, {
    title: 'Lead QA Engineer',
    company: 'Acme Global',
    location: 'Remote EU',
    url: '',
    matchScore: 95,
  });
  assert.equal(edited.title, 'Lead QA Engineer');
  assert.equal(edited.company, 'Acme Global');
  assert.equal(edited.location, 'Remote EU');
  assert.equal(edited.url, '');
  assert.equal(edited.match_score, 95);
  assert.equal(edited.notes, 'Final round Jumat');
  assert.throws(() => db.updateApplication('321', first.application.id, { title: '   ' }), /kosong/);
  assert.equal(db.updateApplication('321', 99999, { title: 'Ghost' }), null);

  assert.equal(normalizeApplicationEditField('rename'), 'title');
  assert.equal(normalizeApplicationEditField('perusahaan'), 'company');
  assert.equal(normalizeApplicationEditField('lokasi'), 'location');
  assert.equal(normalizeApplicationEditField('link'), 'url');
  assert.equal(normalizeApplicationEditField('catatan'), 'notes');
  assert.equal(normalizeApplicationEditField('skor'), 'matchScore');
  assert.equal(normalizeApplicationEditField('status'), 'status');
  assert.equal(normalizeApplicationEditField('invalid'), null);

  assert.equal(db.listApplications('321', 'interview').length, 1);
  assert.equal(db.listApplications('321', 'applied').length, 2);
  assert.deepEqual(db.getApplicationCountsByStatus('321'), { interview: 1, applied: 2 });
  assert.equal(db.getUserStats('321').applicationsCount, 3);

  // Formatting & alias checks
  assert.equal(normalizeApplicationStatus('wawancara'), 'interview');
  assert.equal(normalizeApplicationStatus('ditolak'), 'rejected');
  assert.equal(normalizeApplicationStatus('unknown'), null);
  assert.match(formatApplicationDetail(updatedNote), /Final round Jumat/);
  assert.match(
    formatApplicationList(db.listApplications('321'), null, db.getApplicationCountsByStatus('321')),
    /Lead QA Engineer/
  );

  // Delete application
  assert.equal(db.removeApplication('321', manual1.application.id), true);
  assert.equal(db.removeApplication('321', manual1.application.id), false);
  assert.equal(db.listApplications('321').length, 2);

  db.close();
});

test('monitor checkUserJobs: passes jobKey to notify callback', async () => {
  const db = new BotDatabase(':memory:', 70);
  db.saveUserCv('444', { text: 'Backend Node.js Engineer CV with enough text.', filename: 'cv.pdf' });
  db.addJobSource('444', 'https://jobs.example.com/feed.rss');

  let receivedJobKey = null;
  await checkUserJobs('444', {
    db,
    matcher: {
      evaluateMatch: async () => ({
        score: 85,
        isMatch: true,
        summary: 'Match',
        matchingPoints: [],
        missingSkills: [],
      }),
    },
    scraper: async () => ({
      sourceType: 'rss',
      finalUrl: 'https://jobs.example.com/feed.rss',
      jobs: [{ title: 'Node Dev', company: 'Co', url: 'https://jobs.example.com/99', description: 'Node.js '.repeat(40) }],
    }),
    notify: async (_chatId, _job, _eval, _source, jobKey) => {
      receivedJobKey = jobKey;
    },
  });

  assert.match(receivedJobKey, /^[a-f0-9]{32}$/);
  assert.ok(db.getSeenJobByKey('444', receivedJobKey));
  db.close();
});

test('csvUtils: serializes and parses CSV with quotes, commas, BOM, and pipe batch lines', () => {
  const sample = [
    {
      id: 1,
      title: 'QA Engineer, Senior',
      company: 'Acme "Global"',
      location: 'Dublin, Ireland',
      url: 'https://acme.com/jobs/1',
      match_score: 88,
      status: 'interview',
      notes: 'Round 1\nPassed HR',
      applied_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-05T00:00:00.000Z',
    },
  ];
  const csv = serializeApplicationsCsv(sample);
  const parsed = parseCsvRecords(csv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, 'QA Engineer, Senior');
  assert.equal(parsed[0].company, 'Acme "Global"');
  assert.equal(parsed[0].matchScore, 88);
  assert.equal(parsed[0].notes, 'Round 1\nPassed HR');

  const pipe = parseBatchPipeLines(
    '# comment\nSDET | Fiserv | Dublin | https://example.com | applied | Priority\nQA | Stockbit'
  );
  assert.equal(pipe.length, 2);
  assert.equal(pipe[0].company, 'Fiserv');
  assert.equal(pipe[1].status, 'applied');
});

test('matchesKeywordFilters & checkUserJobs: skips Gemini on filtered-out jobs', async () => {
  assert.equal(
    matchesKeywordFilters(
      { title: 'Senior QA Engineer', description: 'Work closely with designers and sales team' },
      'qa, sdet',
      'designer, sales'
    ).allowed,
    true
  );
  assert.equal(
    matchesKeywordFilters(
      { title: 'UI/UX Designer', description: 'QA mindset' },
      'qa, sdet',
      'designer, sales'
    ).allowed,
    false
  );
  assert.equal(
    matchesKeywordFilters(
      { title: 'Account Executive', description: 'B2B SaaS sales' },
      'qa, sdet',
      ''
    ).allowed,
    false
  );

  const db = new BotDatabase(':memory:', 70);
  db.saveUserCv('888', { text: 'QA Automation Engineer CV with enough text.', filename: 'cv.pdf' });
  db.setUserFilters('888', { includeKeywords: 'qa, sdet', excludeKeywords: 'intern' });
  db.addJobSource('888', 'https://jobs.example.com/feed.rss');

  let evalCount = 0;
  const result = await checkUserJobs('888', {
    db,
    scraper: async () => ({
      sourceType: 'rss',
      finalUrl: 'https://jobs.example.com/feed.rss',
      jobs: [
        { title: 'Senior SDET', company: 'A', url: 'https://jobs.example.com/1', description: 'Automation '.repeat(30) },
        { title: 'QA Intern', company: 'B', url: 'https://jobs.example.com/2', description: 'Internship '.repeat(30) },
        { title: 'Marketing Manager', company: 'C', url: 'https://jobs.example.com/3', description: 'SEO '.repeat(30) },
      ],
    }),
    matcher: {
      evaluateMatch: async (_cv, _job, _threshold, prefs) => {
        evalCount += 1;
        assert.equal(prefs, '');
        return { score: 85, isMatch: true, summary: 'Cocok', matchingPoints: [], missingSkills: [] };
      },
    },
    notify: async () => {},
  });

  assert.equal(evalCount, 1);
  assert.equal(result.newJobsEvaluated, 1);
  assert.equal(result.filteredOutCount, 2);
  assert.equal(result.matchesFound, 1);
  db.close();
});

test('checkUserJobs: alerts once after 3 consecutive source errors and resets on recovery', async () => {
  const db = new BotDatabase(':memory:', 70);
  db.saveUserCv('666', { text: 'Senior QA Engineer CV with enough text.', filename: 'cv.pdf' });
  db.addJobSource('666', 'https://flaky.example.com/careers');

  let alerts = 0;
  const failScraper = async () => {
    throw new Error('HTTP 520');
  };
  const notifySourceError = async () => {
    alerts += 1;
  };

  for (let i = 0; i < 4; i += 1) {
    await checkUserJobs('666', { db, matcher: {}, notify: async () => {}, notifySourceError, scraper: failScraper });
  }
  assert.equal(alerts, 1);
  assert.equal(db.listJobSources('666')[0].consecutive_errors, 4);

  // Recovery resets consecutive_errors and error_alerted
  await checkUserJobs('666', {
    db,
    matcher: {},
    notify: async () => {},
    notifySourceError,
    scraper: async () => ({ sourceType: 'rss', finalUrl: 'https://flaky.example.com/careers', jobs: [] }),
  });
  const recovered = db.listJobSources('666')[0];
  assert.equal(recovered.consecutive_errors, 0);
  assert.equal(recovered.error_alerted, 0);
  db.close();
});

test('db pagination, search, reminders, parseReminderDateTime, and checkDueReminders', async () => {
  assert.equal(parseReminderDateTime('2026-12-24 14:30'), '2026-12-24T07:30:00.000Z');
  assert.equal(parseReminderDateTime('2026-12-24'), '2026-12-24T02:00:00.000Z');
  assert.equal(parseReminderDateTime('2026-02-31'), null);
  assert.equal(parseReminderDateTime('not-a-date'), null);

  const db = new BotDatabase(':memory:', 70);
  db.setUserFollowupDays('222', 7);
  const { application: a1 } = db.createApplication('222', {
    title: 'SDET',
    company: 'Fiserv',
    location: 'Dublin, Ireland',
  });
  const { application: a2 } = db.createApplication('222', {
    title: 'QA Engineer',
    company: 'Stockbit',
    location: 'Jakarta',
    status: 'interview',
  });

  // Backdate a1 applied_at by 10 days to trigger auto follow-up
  db.db
    .prepare(`UPDATE applications SET applied_at = ? WHERE id = ?`)
    .run('2026-12-01T00:00:00.000Z', a1.id);
  db.setApplicationReminder('222', a2.id, '2026-12-10T07:00:00.000Z', 'Interview HR');

  assert.equal(db.countApplications('222'), 2);
  assert.equal(db.listApplications('222', null, 1, 0).length, 1);
  assert.equal(db.listApplications('222', null, 1, 1).length, 1);
  assert.equal(db.searchApplications('222', 'ireland').length, 1);
  assert.equal(db.listUpcomingReminders('222').length, 1);

  const sent = [];
  const res1 = await checkDueReminders({
    db,
    nowIso: '2026-12-20T08:00:00.000Z',
    notifyReminder: async (_chatId, app, kind) => sent.push({ id: app.id, kind }),
  });
  assert.deepEqual(res1, { customSent: 1, followupSent: 1, errors: 0 });
  assert.deepEqual(sent, [
    { id: a2.id, kind: 'custom' },
    { id: a1.id, kind: 'followup' },
  ]);

  // Second run sends nothing
  const res2 = await checkDueReminders({
    db,
    nowIso: '2026-12-20T09:00:00.000Z',
    notifyReminder: async () => {
      throw new Error('Should not re-send');
    },
  });
  assert.deepEqual(res2, { customSent: 0, followupSent: 0, errors: 0 });
  db.close();
});

test('JobMatcher: passes preferences to evaluateMatch and drafts cover letter', async () => {
  const prompts = [];
  const matcher = new JobMatcher('fake-key', 'gemini-3.5-flash-lite', {
    minDelayMs: 0,
    maxRetries: 0,
  });
  matcher.ai = {
    models: {
      generateContent: async (req) => {
        prompts.push(req.contents);
        if (prompts.length === 1) {
          return { text: '{"score":90,"summary":"Cocok","matchingPoints":[],"missingSkills":[]}' };
        }
        return { text: 'Dear Hiring Manager, I am excited to apply.' };
      },
    },
  };

  const match = await matcher.evaluateMatch(
    'QA Engineer CV',
    { title: 'Senior SDET', description: 'Selenium' },
    70,
    'Wajib visa sponsorship Europe'
  );
  assert.equal(match.score, 90);
  assert.match(prompts[0], /Wajib visa sponsorship Europe/);

  const draft = await matcher.draftCoverLetter(
    'QA Engineer CV',
    { title: 'Senior SDET', company: 'Fiserv' },
    'Visa sponsorship'
  );
  assert.match(draft, /Dear Hiring Manager/);
});

test('security: SSRF protection blocks private IPs, metadata, and unsafe redirects', async () => {
  assert.equal(isBlockedIp('127.0.0.1'), true);
  assert.equal(isBlockedIp('169.254.169.254'), true);
  assert.equal(isBlockedIp('10.0.0.5'), true);
  assert.equal(isBlockedIp('172.16.0.1'), true);
  assert.equal(isBlockedIp('192.168.1.10'), true);
  assert.equal(isBlockedIp('::1'), true);
  assert.equal(isBlockedIp('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedIp('93.184.216.34'), false);

  await assert.rejects(() => assertSafePublicUrl('http://localhost:3000/secret'), /internal/);
  await assert.rejects(() => assertSafePublicUrl('http://metadata.google.internal/'), /internal/);
  await assert.rejects(
    () =>
      assertSafePublicUrl('https://evil.example.com', {
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    /IP internal/
  );
  const okUrl = await assertSafePublicUrl('https://public.example.com/jobs', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(okUrl, 'https://public.example.com/jobs');

  // stripHtml spacing & non-HTTP URL filtering
  assert.equal(stripHtml('<p>Hello</p><p>World</p>'), 'Hello World');
  const sanitized = parseJsonJobs(
    [{ title: 'Role', url: 'javascript:alert(1)' }],
    'https://public.example.com/api'
  );
  assert.equal(sanitized[0].url, 'https://public.example.com/api');
});

test('security & edge cases: CSV formula neutralization, timestamp round-trip, and response size cap', async () => {
  const csv = serializeApplicationsCsv([
    {
      id: 1,
      title: '=HYPERLINK("http://evil")',
      company: 'Acme',
      location: 'Remote',
      url: 'https://acme.com/1',
      match_score: 80,
      status: 'applied',
      notes: '+SUM(A1:A2)',
      applied_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    },
  ]);
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /'\+SUM/);

  const reparsed = parseCsvRecords(csv);
  assert.equal(reparsed[0].title, '=HYPERLINK("http://evil")');
  assert.equal(reparsed[0].notes, '+SUM(A1:A2)');
  assert.equal(reparsed[0].appliedAt, '2026-12-01T10:00:00.000Z');
  assert.equal(reparsed[0].updatedAt, '2026-12-02T10:00:00.000Z');

  // Response size cap in scrapeJobsFromSource
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response('X'.repeat(5000), {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-length': '5000' },
      });
    await assert.rejects(
      () => scrapeJobsFromSource('https://public.example.com/big', { skipSafetyCheck: true, maxBytes: 1000 }),
      /terlalu besar/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('db hardening: LIKE escaping, O(N+M) batch import, reminder preserves updated_at, status resets followup', () => {
  const db = new BotDatabase(':memory:', 70);
  const batch1 = db.createApplicationsBatch('101', [
    { title: 'QA Engineer', company: 'Stockbit', url: 'https://stockbit.com/1', appliedAt: '2026-11-01T00:00:00.000Z' },
    { title: 'QA Engineer', company: 'Stockbit', url: 'https://stockbit.com/1/' }, // intra-batch dup
    { title: '', company: 'Bad' }, // invalid empty title
    { title: 'SDET_Lead', company: 'Acme', url: 'https://acme.com/2' },
  ]);
  assert.deepEqual(batch1, { added: 2, skipped: 1, failed: 1 });

  // SQL LIKE wildcard escaping
  assert.equal(db.searchApplications('101', '%').length, 0);
  assert.equal(db.searchApplications('101', '_').length, 1);

  const [sdet] = db.searchApplications('101', 'SDET_Lead');
  const originalUpdatedAt = sdet.updated_at;
  const withReminder = db.setApplicationReminder('101', sdet.id, '2026-12-30T02:00:00.000Z', 'Call HR');
  assert.equal(withReminder.updated_at, originalUpdatedAt);

  // Returning status to applied resets followup_reminded_at
  db.markFollowupReminded(sdet.id, '2026-12-10T00:00:00.000Z');
  db.updateApplicationStatus('101', sdet.id, 'interview');
  const backToApplied = db.updateApplicationStatus('101', sdet.id, 'applied');
  assert.equal(backToApplied.followup_reminded_at, null);

  db.close();
});

test('concurrency & limits: unseen maxJobs cap, reminder overlap lock, and priority Gemini queue', async () => {
  // 1. maxJobsPerSource applies after skipping seen jobs
  const db = new BotDatabase(':memory:', 70);
  db.saveUserCv('303', { text: 'Senior QA Engineer CV with sufficient length.', filename: 'cv.pdf' });
  const { source } = db.addJobSource('303', 'https://jobs.example.com/feed.rss');
  const seenKey = buildJobKey('https://jobs.example.com/feed.rss', { url: 'https://jobs.example.com/1' });
  db.markJobSeen('303', { sourceId: source.id, jobKey: seenKey, title: 'Old Job', url: 'https://jobs.example.com/1', notified: false });

  const evaluated = [];
  const res = await checkUserJobs('303', {
    db,
    maxJobsPerSource: 1,
    scraper: async () => ({
      sourceType: 'rss',
      finalUrl: 'https://jobs.example.com/feed.rss',
      jobs: [
        { title: 'Old Job', url: 'https://jobs.example.com/1', description: 'QA '.repeat(80) },
        { title: 'New Job A', url: 'https://jobs.example.com/2', description: 'QA '.repeat(80) },
        { title: 'New Job B', url: 'https://jobs.example.com/3', description: 'QA '.repeat(80) },
      ],
    }),
    matcher: {
      evaluateMatch: async (_cv, job) => {
        evaluated.push(job.title);
        return { score: 60, isMatch: false, summary: '', matchingPoints: [], missingSkills: [] };
      },
    },
    notify: async () => {},
  });
  assert.deepEqual(evaluated, ['New Job A']);
  assert.equal(res.newJobsEvaluated, 1);

  // 2. checkDueReminders overlap guard prevents double-sending
  const { application: remApp } = db.createApplication('303', { title: 'QA', company: 'Co' });
  db.setApplicationReminder('303', remApp.id, '2026-12-01T00:00:00.000Z', 'Ping');
  let resolveSend;
  let sendCount = 0;
  const firstRun = checkDueReminders({
    db,
    nowIso: '2026-12-20T00:00:00.000Z',
    notifyReminder: () =>
      new Promise((resolve) => {
        sendCount += 1;
        resolveSend = resolve;
      }),
  });
  const overlapRun = await checkDueReminders({
    db,
    nowIso: '2026-12-20T00:00:00.000Z',
    notifyReminder: async () => {
      sendCount += 1;
    },
  });
  assert.equal(overlapRun.skipped, true);
  resolveSend();
  await firstRun;
  assert.equal(sendCount, 1);

  // 3. Priority queue runs cover letter ahead of queued background evaluateMatch calls
  const order = [];
  const matcher = new JobMatcher('fake-key', 'gemini-3.5-flash-lite', {
    minDelayMs: 0,
    maxRetries: 0,
  });
  let releaseFirst;
  matcher.ai = {
    models: {
      generateContent: (req) => {
        if (order.length === 0) {
          order.push('bg1');
          return new Promise((resolve) => {
            releaseFirst = () => resolve({ text: '{"score":50,"summary":"ok","matchingPoints":[],"missingSkills":[]}' });
          });
        }
        const tag = req.contents.includes('cover letter') ? 'priority-cl' : 'bg2';
        order.push(tag);
        if (tag === 'priority-cl') {
          return Promise.resolve({ text: 'Draft cover letter' });
        }
        return Promise.resolve({ text: '{"score":50,"summary":"ok","matchingPoints":[],"missingSkills":[]}' });
      },
    },
  };
  const p1 = matcher.evaluateMatch('cv', { title: 'Job 1', description: 'd' }, 70);
  const p2 = matcher.evaluateMatch('cv', { title: 'Job 2', description: 'd' }, 70);
  const p3 = matcher.draftCoverLetter('cv', { title: 'Job 3' });
  releaseFirst();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(order, ['bg1', 'priority-cl', 'bg2']);

  // 4. Timezone offset & 24:00 rollover rejection
  assert.equal(parseReminderDateTime('2026-12-24 24:00', 7), null);
  assert.equal(parseReminderDateTime('2026-12-24 14:30', 0), '2026-12-24T14:30:00.000Z');

  db.close();
});
