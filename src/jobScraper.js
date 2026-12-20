import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import Parser from 'rss-parser';

const rssParser = new Parser({
  timeout: 20_000,
  headers: {
    'User-Agent': 'JobMatcherBot/1.0 (+https://t.me)',
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
  },
});

const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
};

export function stripHtml(html) {
  if (!html) return '';
  const $ = cheerio.load(String(html));
  $('script, style, noscript, svg').remove();
  return $.text().replace(/\s+/g, ' ').trim();
}

export function resolveUrl(href, baseUrl) {
  if (!href) return '';
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return '';
  }
}

export function normalizeUrlForCompare(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/#.*$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
    return `${parsed.origin}${pathname}${parsed.search}`.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function buildJobKey(sourceUrl, job, finalUrl = '') {
  const normalizedJobUrl = normalizeUrlForCompare(job.url);
  const normalizedSourceUrl = normalizeUrlForCompare(sourceUrl);
  const normalizedFinalUrl = normalizeUrlForCompare(finalUrl);
  const hasUniqueJobUrl =
    Boolean(normalizedJobUrl) &&
    normalizedJobUrl !== normalizedSourceUrl &&
    (!normalizedFinalUrl || normalizedJobUrl !== normalizedFinalUrl);
  const base = hasUniqueJobUrl
    ? normalizedJobUrl
    : `${normalizedSourceUrl}::${(job.title || '').trim().toLowerCase()}::${(job.company || '').trim().toLowerCase()}`;
  return crypto.createHash('sha256').update(base).digest('hex').slice(0, 32);
}

export function extractHtmlDigest(html, baseUrl, maxChars = 18_000) {
  const $ = cheerio.load(html);
  $('script, style, noscript, svg, iframe, img, header, footer').remove();

  // Preserve hrefs inline next to anchor text so the LLM can capture job URLs accurately
  $('a[href]').each((_, el) => {
    const $el = $(el);
    const text = $el.text().replace(/\s+/g, ' ').trim();
    const href = resolveUrl($el.attr('href'), baseUrl);
    if (text && href && /^https?:\/\//i.test(href)) {
      $el.text(`${text} (${href})`);
    }
  });

  const title = $('title').text().trim();
  const bodyText = $('body')
    .text()
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const digest = `Page Title: ${title}\nPage URL: ${baseUrl}\n\n${bodyText}`;
  return digest.slice(0, maxChars);
}

function extractStringField(value, ...nestedKeys) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    for (const key of nestedKeys) {
      if (typeof value[key] === 'string' && value[key].trim()) {
        return value[key].trim();
      }
    }
  }
  return '';
}

export function parseJsonJobs(jsonData, baseUrl) {
  let items = [];
  if (Array.isArray(jsonData)) {
    items = jsonData;
  } else if (jsonData && typeof jsonData === 'object') {
    const candidateKeys = ['jobs', 'data', 'results', 'postings', 'positions', 'items', 'openings'];
    for (const key of candidateKeys) {
      if (Array.isArray(jsonData[key])) {
        items = jsonData[key];
        break;
      }
    }
  }

  return items
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title =
        extractStringField(item.title, 'name', 'text') ||
        extractStringField(item.name) ||
        extractStringField(item.position) ||
        extractStringField(item.job_title) ||
        extractStringField(item.role) ||
        extractStringField(item.text);
      if (!title) return null;

      const company =
        extractStringField(item.company_name) ||
        extractStringField(item.company, 'name', 'title') ||
        extractStringField(item.organization, 'name', 'title');
      const location =
        extractStringField(item.candidate_required_location) ||
        extractStringField(item.location, 'name', 'text', 'label') ||
        extractStringField(item.categories?.location);
      const rawUrl =
        item.url || item.absolute_url || item.hostedUrl || item.apply_url || item.link || '';
      const url = resolveUrl(rawUrl, baseUrl) || baseUrl;
      const rawDesc =
        item.description ||
        item.descriptionPlain ||
        item.content ||
        item.summary ||
        (Array.isArray(item.tags) ? `Tags: ${item.tags.join(', ')}` : '');
      const description = stripHtml(rawDesc).slice(0, 6_000);

      return {
        title,
        company,
        location,
        url,
        description,
      };
    })
    .filter(Boolean);
}

async function fetchWithTimeout(url, timeoutMs = 20_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: FETCH_HEADERS,
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const text = await response.text();
    return { text, contentType, finalUrl: response.url || url };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJobDetailText(jobUrl, maxChars = 6_000) {
  if (!jobUrl || !/^https?:\/\//i.test(jobUrl)) return '';
  try {
    const { text, contentType } = await fetchWithTimeout(jobUrl, 12_000);
    if (contentType.includes('html') || text.trim().startsWith('<')) {
      const $ = cheerio.load(text);
      $('script, style, noscript, svg, nav, footer, header').remove();
      return $('body').text().replace(/\s+/g, ' ').trim().slice(0, maxChars);
    }
    return text.slice(0, maxChars);
  } catch {
    return '';
  }
}

export async function scrapeJobsFromSource(sourceUrl, { extractJobsWithAi, maxJobs = 15 } = {}) {
  const { text, contentType, finalUrl } = await fetchWithTimeout(sourceUrl);
  const trimmed = text.trim();

  // 1. RSS / Atom Feed (avoid misclassifying XHTML pages as feeds)
  const looksLikeHtmlDoc =
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml+xml') ||
    /<!doctype\s+html/i.test(trimmed.slice(0, 500)) ||
    /<html[\s>]/i.test(trimmed.slice(0, 500));

  const looksLikeFeed =
    !looksLikeHtmlDoc &&
    (contentType.includes('rss') ||
      contentType.includes('atom') ||
      contentType.includes('xml') ||
      /^<\?xml/i.test(trimmed) ||
      /^<rss[\s>]/i.test(trimmed) ||
      /^<feed[\s>]/i.test(trimmed));

  if (looksLikeFeed) {
    try {
      const feed = await rssParser.parseString(text);
      const jobs = (feed.items || []).slice(0, maxJobs).map((item) => {
        const candidateUrl =
          item.link ||
          (typeof item.guid === 'string' && /^https?:\/\//i.test(item.guid.trim())
            ? item.guid.trim()
            : '');
        return {
          title: (item.title || 'Untitled Role').trim(),
          company: (item.creator || item.author || feed.title || '').trim(),
          location: '',
          url: resolveUrl(candidateUrl, finalUrl) || finalUrl,
          description: stripHtml(
            item['content:encoded'] || item.content || item.contentSnippet || item.summary || ''
          ).slice(0, 6_000),
        };
      });
      return { sourceType: 'rss', finalUrl, jobs };
    } catch {
      // Fall through to JSON/HTML parsing if XML wasn't a valid RSS/Atom feed
    }
  }

  // 2. JSON Job API (e.g., Remotive, Arbeitnow, Greenhouse, Lever)
  const looksLikeJson =
    contentType.includes('application/json') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[');

  if (looksLikeJson) {
    try {
      const parsed = JSON.parse(text);
      const jobs = parseJsonJobs(parsed, finalUrl).slice(0, maxJobs);
      return { sourceType: 'json', finalUrl, jobs };
    } catch {
      // Fall through to HTML parsing if JSON parse fails
    }
  }

  // 3. Regular HTML Career Page / Job Board -> Cheerio digest + Gemini structured extraction
  const digest = extractHtmlDigest(text, finalUrl);
  if (typeof extractJobsWithAi !== 'function') {
    return { sourceType: 'html', finalUrl, jobs: [] };
  }

  const extracted = await extractJobsWithAi(digest, finalUrl, maxJobs);
  const jobs = (extracted || [])
    .filter((j) => j && j.title)
    .slice(0, maxJobs)
    .map((j) => ({
      title: String(j.title).trim(),
      company: String(j.company || '').trim(),
      location: String(j.location || '').trim(),
      url: resolveUrl(j.url, finalUrl) || finalUrl,
      description: String(j.description || '').trim().slice(0, 6_000),
    }));

  return { sourceType: 'html', finalUrl, jobs };
}
