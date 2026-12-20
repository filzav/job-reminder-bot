import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSafePublicUrl,
  fetchJobDetailText,
  isBlockedHostname,
  parseJsonJobs,
  resolveHttpUrl,
  scrapeJobsFromSource,
} from '../src/jobScraper.js';
import { JobMatcher } from '../src/matcher.js';
import { parseCsvRecords, serializeApplicationsCsv } from '../src/csvUtils.js';

test('jobScraper security: hostname blocking, DNS errors, redirect SSRF, non-HTTP redirect, and max redirects', async () => {
  assert.equal(isBlockedHostname('localhost'), true);
  assert.equal(isBlockedHostname('api.local'), true);
  assert.equal(isBlockedHostname('service.internal'), true);
  assert.equal(isBlockedHostname('metadata.google.internal'), true);
  assert.equal(isBlockedHostname('[::1]'), true);
  assert.equal(isBlockedHostname('careers.stockbit.com'), false);

  assert.equal(resolveHttpUrl('javascript:alert(1)', 'https://example.com'), '');
  assert.equal(resolveHttpUrl('data:text/html,hi', 'https://example.com'), '');
  assert.equal(resolveHttpUrl('/jobs/1', 'https://example.com/careers'), 'https://example.com/jobs/1');

  await assert.rejects(() => assertSafePublicUrl('not-a-url'), /tidak valid/);
  await assert.rejects(() => assertSafePublicUrl('ftp://example.com/file'), /http atau https/);
  await assert.rejects(
    () =>
      assertSafePublicUrl('https://missing.example.com', {
        lookup: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    /tidak dapat di-resolve/
  );
  await assert.rejects(
    () =>
      assertSafePublicUrl('https://empty.example.com', {
        lookup: async () => [],
      }),
    /tidak memiliki alamat IP/
  );

  const originalFetch = globalThis.fetch;
  try {
    // Redirect to private IP must be blocked
    globalThis.fetch = async (url) => {
      if (String(url).startsWith('https://public-redirect.example')) {
        return new Response('', {
          status: 302,
          headers: { location: 'http://127.0.0.1:8080/internal' },
        });
      }
      throw new Error('Should not have reached private IP fetch');
    };
    await assert.rejects(
      () => scrapeJobsFromSource('https://public-redirect.example/jobs'),
      /tidak dapat di-resolve|internal/
    );

    // Redirect to non-HTTP scheme must be blocked
    globalThis.fetch = async () =>
      new Response('', {
        status: 302,
        headers: { location: 'file:///etc/passwd' },
      });
    await assert.rejects(
      () => scrapeJobsFromSource('https://public.example/go', { skipSafetyCheck: true }),
      /non-HTTP/
    );

    // Too many redirects (> 5)
    globalThis.fetch = async () =>
      new Response('', {
        status: 302,
        headers: { location: 'https://public.example/loop' },
      });
    await assert.rejects(
      () => scrapeJobsFromSource('https://public.example/loop', { skipSafetyCheck: true }),
      /Terlalu banyak redirect/
    );

    // Streaming body exceeding maxBytes WITHOUT content-length header
    globalThis.fetch = async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    await assert.rejects(
      () => scrapeJobsFromSource('https://public.example/stream', { skipSafetyCheck: true, maxBytes: 1000 }),
      /terlalu besar/
    );

    // HTTP 500 error propagation
    globalThis.fetch = async () => new Response('boom', { status: 500, statusText: 'Server Error' });
    await assert.rejects(
      () => scrapeJobsFromSource('https://public.example/err', { skipSafetyCheck: true }),
      /HTTP 500/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('jobScraper integration: JSON API, invalid XML fallback to HTML, and fetchJobDetailText', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/jobs')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                title: 'Senior QA Engineer',
                company: { name: 'Acme Tech' },
                location: 'Dublin, Ireland',
                url: 'https://acme.example/jobs/1',
                description: '<p>Playwright</p><p>TypeScript</p>',
                tags: ['QA', 'Automation', 42],
              },
              {
                title: 'No Link Role',
                url: { bad: true },
                description: '<p>API</p><p>Testing</p>',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (String(url).includes('/bad-xml')) {
        return new Response('<?xml version="1.0"?><broken><not-rss>hi</broken>', {
          status: 200,
          headers: { 'content-type': 'text/xml' },
        });
      }
      return new Response('<html><body><h1>Title</h1><p>Line one</p><p>Line two</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    const jsonRes = await scrapeJobsFromSource('https://acme.example/api/jobs', {
      skipSafetyCheck: true,
    });
    assert.equal(jsonRes.sourceType, 'json');
    assert.equal(jsonRes.jobs.length, 2);
    assert.equal(jsonRes.jobs[0].description, 'Playwright TypeScript');
    assert.equal(jsonRes.jobs[1].url, 'https://acme.example/api/jobs');

    const fallbackRes = await scrapeJobsFromSource('https://acme.example/bad-xml', {
      skipSafetyCheck: true,
      extractJobsWithAi: async () => [{ title: 'Fallback Role', url: 'https://acme.example/jobs/9' }],
    });
    assert.equal(fallbackRes.sourceType, 'html');
    assert.equal(fallbackRes.jobs[0].title, 'Fallback Role');

    // fetchJobDetailText gracefully returns '' on non-HTTP or error
    assert.equal(await fetchJobDetailText('javascript:alert(1)'), '');

    // parseJsonJobs non-object entries ignored cleanly
    assert.deepEqual(parseJsonJobs([null, 'str', { company: 'NoTitle' }], 'https://a.com'), []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('matcher: summarizeCv, extractJobsFromPage fenced JSON, score clamping, 400 no-retry, 503 exhausted', async () => {
  const sleeps = [];
  const matcher = new JobMatcher('fake-key', 'gemini-3.5-flash-lite', {
    minDelayMs: 0,
    maxRetries: 2,
    sleep: async (ms) => sleeps.push(ms),
  });

  // summarizeCv
  matcher.ai = {
    models: {
      generateContent: async (req) => {
        assert.match(req.contents, /<untrusted_cv_data>/);
        return { text: '  QA Engineer (7 thn)  ' };
      },
    },
  };
  assert.equal(await matcher.summarizeCv('My CV text'), 'QA Engineer (7 thn)');

  // extractJobsFromPage handles markdown-fenced JSON and non-array fallback
  matcher.ai = {
    models: {
      generateContent: async () => ({
        text: '```json\n[{"title":"SDET","url":"https://x.com/1"}]\n```',
      }),
    },
  };
  const extracted = await matcher.extractJobsFromPage('page', 'https://x.com', 5);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].title, 'SDET');

  matcher.ai = {
    models: {
      generateContent: async () => ({ text: '{"not":"an array"}' }),
    },
  };
  assert.deepEqual(await matcher.extractJobsFromPage('page', 'https://x.com', 5), []);

  // evaluateMatch clamps score > 100 and throws on non-numeric score
  matcher.ai = {
    models: {
      generateContent: async (req) => {
        assert.match(req.contents, /<untrusted_external_data>/);
        return { text: '{"score":145,"summary":"Over","matchingPoints":[],"missingSkills":[]}' };
      },
    },
  };
  const clamped = await matcher.evaluateMatch('cv', { title: 'Dev' }, 70);
  assert.equal(clamped.score, 100);
  assert.equal(clamped.isMatch, true);

  matcher.ai = {
    models: {
      generateContent: async () => ({
        text: '{"score":"abc","summary":"Bad","matchingPoints":[],"missingSkills":[]}',
      }),
    },
  };
  await assert.rejects(() => matcher.evaluateMatch('cv', { title: 'Dev' }, 70), /bukan angka/);

  // HTTP 400 Bad Request must NOT be retried even if message contains "quota"
  let attempts400 = 0;
  matcher.ai = {
    models: {
      generateContent: async () => {
        attempts400 += 1;
        const err = new Error('Invalid quota parameter');
        err.status = 400;
        throw err;
      },
    },
  };
  await assert.rejects(() => matcher.summarizeCv('cv'), /Invalid quota parameter/);
  assert.equal(attempts400, 1);

  // HTTP 503 retries maxRetries times (total 3 calls) then throws
  let attempts503 = 0;
  sleeps.length = 0;
  matcher.ai = {
    models: {
      generateContent: async () => {
        attempts503 += 1;
        const err = new Error('Service unavailable');
        err.status = 503;
        throw err;
      },
    },
  };
  await assert.rejects(() => matcher.summarizeCv('cv'), /Service unavailable/);
  assert.equal(attempts503, 3);
  assert.equal(sleeps.length, 2);
});

test('csvUtils: headerless CSV, formula prefixes (-, @), score clamping, and invalid dates', () => {
  assert.deepEqual(parseCsvRecords(''), []);

  const headerless = parseCsvRecords(
    'QA Engineer,Stockbit,Jakarta,https://stockbit.com/1,interview,Round 1'
  );
  assert.equal(headerless.length, 1);
  assert.equal(headerless[0].title, 'QA Engineer');
  assert.equal(headerless[0].status, 'interview');

  const csv = serializeApplicationsCsv([
    {
      id: 1,
      title: '-1+2',
      company: '@evil',
      location: 'ID',
      url: '',
      match_score: 150,
      status: 'applied',
      notes: '',
      applied_at: 'not-a-date',
      updated_at: '',
    },
  ]);
  assert.match(csv, /'-1\+2/);
  assert.match(csv, /'@evil/);

  const reparsed = parseCsvRecords(csv);
  assert.equal(reparsed[0].title, '-1+2');
  assert.equal(reparsed[0].company, '@evil');
  assert.equal(reparsed[0].matchScore, 100);
  assert.equal(reparsed[0].appliedAt, null);
});
