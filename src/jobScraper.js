import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import * as cheerio from 'cheerio';
import Parser from 'rss-parser';

const DEFAULT_MAX_FETCH_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_STRUCTURED_CANDIDATES = 100;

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

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isBlockedIp(address) {
  const raw = String(address || '').trim().toLowerCase();
  if (!raw) return true;
  const ipVersion = net.isIP(raw);
  if (ipVersion === 4) {
    return isPrivateIpv4(raw);
  }
  if (ipVersion === 6) {
    if (raw === '::' || raw === '::1') return true;
    const v4Mapped = raw.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4Mapped) return isPrivateIpv4(v4Mapped[1]);
    if (/^f[cd][0-9a-f]{2}:/i.test(raw)) return true; // Unique local fc00::/7
    if (/^fe[89ab][0-9a-f]:/i.test(raw)) return true; // Link-local fe80::/10
    if (/^ff[0-9a-f]{2}:/i.test(raw)) return true; // Multicast
    return false;
  }
  return true;
}

export function isBlockedHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    return true;
  }
  if (net.isIP(host)) {
    return isBlockedIp(host);
  }
  return false;
}

export async function assertSafePublicUrl(rawUrl, { lookup = dns.lookup } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('URL tidak valid.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Protocol URL harus http atau https.');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(host)) {
    throw new Error('URL internal/lokal tidak diizinkan demi keamanan.');
  }

  if (!net.isIP(host)) {
    let records;
    try {
      records = await lookup(host, { all: true, verbatim: true });
    } catch {
      throw new Error(`Hostname "${host}" tidak dapat di-resolve.`);
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`Hostname "${host}" tidak memiliki alamat IP.`);
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        throw new Error('URL mengarah ke alamat IP internal/privat yang tidak diizinkan.');
      }
    }
  }

  return parsed.toString();
}

export function stripHtml(html) {
  if (!html) return '';
  const $ = cheerio.load(String(html));
  $('script, style, noscript, svg').remove();
  // Insert spaces around block/break elements so adjacent paragraphs do not merge ("HelloWorld")
  $('br, p, div, li, tr, td, th, h1, h2, h3, h4, h5, h6, section, article, blockquote, dd, dt').each(
    (_, el) => {
      $(el).prepend(' ').append(' ');
    }
  );
  return $.text().replace(/\s+/g, ' ').trim();
}

export function resolveUrl(href, baseUrl) {
  if (!href || typeof href !== 'string') return '';
  try {
    return new URL(href.trim(), baseUrl).toString();
  } catch {
    return '';
  }
}

export function resolveHttpUrl(href, baseUrl) {
  const resolved = resolveUrl(href, baseUrl);
  if (!resolved) return '';
  try {
    const parsed = new URL(resolved);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : '';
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
    const href = resolveHttpUrl($el.attr('href'), baseUrl);
    if (text && href) {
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
        extractStringField(item.url) ||
        extractStringField(item.absolute_url) ||
        extractStringField(item.hostedUrl) ||
        extractStringField(item.apply_url) ||
        extractStringField(item.link);
      const url = resolveHttpUrl(rawUrl, baseUrl) || resolveHttpUrl(baseUrl, baseUrl) || baseUrl;
      const rawDesc =
        extractStringField(item.description) ||
        extractStringField(item.descriptionPlain) ||
        extractStringField(item.content) ||
        extractStringField(item.summary) ||
        (Array.isArray(item.tags)
          ? `Tags: ${item.tags.filter((t) => typeof t === 'string').join(', ')}`
          : '');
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

async function readResponseTextWithLimit(response, maxBytes = DEFAULT_MAX_FETCH_BYTES) {
  const declaredLen = Number(response.headers?.get?.('content-length') || 0);
  if (declaredLen > maxBytes) {
    throw new Error(`Respons halaman terlalu besar (melebihi batas ${Math.round(maxBytes / 1024)} KB).`);
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Respons halaman terlalu besar (melebihi batas ${Math.round(maxBytes / 1024)} KB).`);
    }
    return text;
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
      throw new Error(`Respons halaman terlalu besar (melebihi batas ${Math.round(maxBytes / 1024)} KB).`);
    }
    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks).toString('utf8');
}

async function fetchWithTimeout(
  url,
  { timeoutMs = 20_000, maxBytes = DEFAULT_MAX_FETCH_BYTES, skipSafetyCheck = false } = {}
) {
  let currentUrl = url;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (!skipSafetyCheck) {
      currentUrl = await assertSafePublicUrl(currentUrl);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(currentUrl, {
        headers: FETCH_HEADERS,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`HTTP ${response.status} redirect tanpa header Location.`);
        }
        if (redirects === MAX_REDIRECTS) {
          throw new Error(`Terlalu banyak redirect (maksimal ${MAX_REDIRECTS}).`);
        }
        currentUrl = resolveHttpUrl(location, currentUrl);
        if (!currentUrl) {
          throw new Error('Redirect mengarah ke URL non-HTTP yang tidak diizinkan.');
        }
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const text = await readResponseTextWithLimit(response, maxBytes);
      return { text, contentType, finalUrl: response.url || currentUrl };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(`Terlalu banyak redirect (maksimal ${MAX_REDIRECTS}).`);
}

export async function fetchJobDetailText(
  jobUrl,
  maxChars = 6_000,
  maxBytes = DEFAULT_MAX_FETCH_BYTES
) {
  if (!jobUrl || !/^https?:\/\//i.test(jobUrl)) return '';
  try {
    const { text, contentType } = await fetchWithTimeout(jobUrl, { timeoutMs: 12_000, maxBytes });
    if (contentType.includes('html') || text.trim().startsWith('<')) {
      return stripHtml(text).slice(0, maxChars);
    }
    return text.slice(0, maxChars);
  } catch {
    return '';
  }
}

export async function scrapeJobsFromSource(
  sourceUrl,
  {
    extractJobsWithAi,
    maxJobs = 15,
    maxBytes = DEFAULT_MAX_FETCH_BYTES,
    skipSafetyCheck = false,
  } = {}
) {
  const { text, contentType, finalUrl } = await fetchWithTimeout(sourceUrl, {
    maxBytes,
    skipSafetyCheck,
  });
  const trimmed = text.trim();
  // Return a wider candidate window for structured RSS/JSON feeds so monitor.js can skip
  // previously seen items before applying maxJobs to newly evaluated listings.
  const structuredCap = Math.min(MAX_STRUCTURED_CANDIDATES, Math.max(maxJobs * 5, 50));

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
      const jobs = (feed.items || []).slice(0, structuredCap).map((item) => {
        const candidateUrl =
          typeof item.link === 'string' && item.link.trim()
            ? item.link.trim()
            : typeof item.guid === 'string' && /^https?:\/\//i.test(item.guid.trim())
            ? item.guid.trim()
            : '';
        return {
          title: (item.title || 'Untitled Role').trim(),
          company: (item.creator || item.author || feed.title || '').trim(),
          location: '',
          url: resolveHttpUrl(candidateUrl, finalUrl) || finalUrl,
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
      const jobs = parseJsonJobs(parsed, finalUrl).slice(0, structuredCap);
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
      url: resolveHttpUrl(j.url, finalUrl) || finalUrl,
      description: String(j.description || '').trim().slice(0, 6_000),
    }));

  return { sourceType: 'html', finalUrl, jobs };
}
