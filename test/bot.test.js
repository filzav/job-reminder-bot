import test from 'node:test';
import assert from 'node:assert/strict';
import { BotDatabase } from '../src/db.js';
import { parseCvBuffer } from '../src/cvParser.js';
import { buildJobKey, extractHtmlDigest, parseJsonJobs } from '../src/jobScraper.js';
import { checkUserJobs } from '../src/monitor.js';
import { formatMatchNotification } from '../src/bot.js';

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
  assert.deepEqual(stats, { sourcesCount: 1, seenCount: 1, matchedCount: 1 });

  assert.equal(db.resetSeenJobs('12345'), 1);
  assert.equal(db.isJobSeen('12345', 'job-hash-1'), false);

  assert.equal(db.removeJobSource('12345', add1.source.id), true);
  assert.equal(db.listJobSources('12345').length, 0);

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
