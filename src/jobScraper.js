import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import Parser from 'rss-parser';
import {
  buildHtmlDigest,
  extractFeedLinks,
  extractJsonLdJobPosting,
  stripHtml,
} from './htmlUtils.js';

export { stripHtml };

const DEFAULT_MAX_FETCH_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_STRUCTURED_CANDIDATES = 100;
const NATIVE_FETCH = globalThis.fetch;

const rssParser = new Parser();

const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  'Accept-Encoding': 'gzip, deflate, br',
};

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments (192.0.0.0/24)
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking (198.18.0.0/15)
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseIpv6Hextets(raw) {
  // Strip optional zone ID (e.g. fe80::1%eth0)
  const clean = raw.split('%')[0].toLowerCase();
  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parseSide = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = tok.split('.').map(Number);
        if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(halves[1]);
  if (!right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function ipv4FromHextets(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIp(address) {
  const raw = String(address || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  const withoutZone = raw.split('%')[0];
  const ipVersion = net.isIP(withoutZone);
  if (ipVersion === 4) {
    return isPrivateIpv4(withoutZone);
  }
  if (ipVersion === 6) {
    const h = parseIpv6Hextets(withoutZone);
    if (!h) return true;

    const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    // Unspecified :: and loopback ::1 and deprecated IPv4-compatible ::/96
    if (allZeroPrefix6 && h[5] === 0) return true;
    // IPv4-mapped IPv6 ::ffff:0:0/96 (both dotted and hex forms e.g. ::ffff:7f00:1 / ::ffff:a9fe:a9fe)
    if (allZeroPrefix6 && h[5] === 0xffff) {
      return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
    }
    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 1) return true;
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
      }
    }
    // Discard-only 100::/64
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // Teredo 2001::/32 and Documentation 2001:db8::/32
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
    // 6to4 2002::/16 (embeds IPv4 in h[1], h[2])
    if (h[0] === 0x2002) {
      return isPrivateIpv4(ipv4FromHextets(h[1], h[2]));
    }
    // Unique local fc00::/7
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((h[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export function isBlockedHostname(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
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
  if (net.isIP(host.split('%')[0])) {
    return isBlockedIp(host);
  }
  return false;
}

async function resolveAndValidatePublicUrl(rawUrl, { lookup = dns.lookup } = {}) {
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

  const ipFamily = net.isIP(host.split('%')[0]);
  if (ipFamily) {
    return { url: parsed.toString(), address: host, family: ipFamily };
  }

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

  const primary = records[0];
  return {
    url: parsed.toString(),
    address: primary.address,
    family: primary.family || net.isIP(primary.address),
  };
}

export async function assertSafePublicUrl(rawUrl, options = {}) {
  const { url } = await resolveAndValidatePublicUrl(rawUrl, options);
  return url;
}

function resolveUrl(href, baseUrl) {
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
  return buildHtmlDigest(html, baseUrl, resolveHttpUrl, maxChars);
}

function extractStringField(value, ...nestedKeys) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    for (const entry of value) {
      const extracted = extractStringField(entry, ...nestedKeys);
      if (extracted) return extracted;
    }
    return '';
  }
  if (value && typeof value === 'object') {
    for (const key of nestedKeys) {
      if (typeof value[key] === 'string' && value[key].trim()) {
        return value[key].trim();
      }
      if (Array.isArray(value[key])) {
        const extracted = extractStringField(value[key]);
        if (extracted) return extracted;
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

/**
 * Performs an HTTP(S) request pinned strictly to the pre-validated IP address
 * to eliminate DNS rebinding (TOCTOU) SSRF while preserving TLS SNI & Host verification.
 */
export function pinnedHttpRequest(
  url,
  pinnedAddress,
  pinnedFamily,
  { timeoutMs = 20_000, maxBytes = DEFAULT_MAX_FETCH_BYTES } = {}
) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    const reqOptions = {
      protocol: parsed.protocol,
      hostname: rawHost,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: FETCH_HEADERS,
      lookup: (_hostname, opts, cb) => {
        if (typeof opts === 'function') {
          opts(null, pinnedAddress, pinnedFamily);
          return;
        }
        if (opts && opts.all) {
          cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
          return;
        }
        cb(null, pinnedAddress, pinnedFamily);
      },
      ...(isHttps && !net.isIP(rawHost) ? { servername: rawHost } : {}),
    };

    const req = transport.request(reqOptions, (res) => {
      const status = res.statusCode || 0;
      const statusText = res.statusMessage || '';
      const locationHeader = Array.isArray(res.headers.location)
        ? res.headers.location[0]
        : res.headers.location;
      const contentType = String(res.headers['content-type'] || '').toLowerCase();

      if (status >= 300 && status < 400) {
        res.resume();
        res.destroy();
        finish(null, { status, statusText, location: locationHeader || '', contentType, text: '' });
        return;
      }

      if (status < 200 || status >= 300) {
        res.resume();
        res.destroy();
        finish(new Error(`HTTP ${status} ${statusText}`.trim()));
        return;
      }

      const declaredLen = Number(res.headers['content-length'] || 0);
      if (declaredLen > maxBytes) {
        res.destroy();
        finish(
          new Error(`Respons halaman terlalu besar (melebihi batas ${Math.round(maxBytes / 1024)} KB).`)
        );
        return;
      }

      const encoding = String(res.headers['content-encoding'] || '').toLowerCase().trim();
      let stream = res;
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        stream = res.pipe(zlib.createGunzip());
      } else if (encoding === 'deflate') {
        stream = res.pipe(zlib.createInflate());
      } else if (encoding === 'br') {
        stream = res.pipe(zlib.createBrotliDecompress());
      }

      const chunks = [];
      let rawBytes = 0;
      let decodedBytes = 0;

      res.on('data', (chunk) => {
        rawBytes += chunk.byteLength;
        if (rawBytes > maxBytes) {
          res.destroy();
          if (stream !== res) stream.destroy();
          finish(
            new Error(`Respons halaman terlalu besar (melebihi batas ${Math.round(maxBytes / 1024)} KB).`)
          );
        }
      });

      stream.on('data', (chunk) => {
        decodedBytes += chunk.byteLength;
        if (decodedBytes > maxBytes) {
          res.destroy();
          if (stream !== res) stream.destroy();
          finish(
            new Error(`Respons halaman terlalu besar (melebihi batas ${Math.round(maxBytes / 1024)} KB).`)
          );
          return;
        }
        chunks.push(Buffer.from(chunk));
      });

      stream.on('error', (err) => {
        res.destroy();
        finish(err);
      });

      stream.on('end', () => {
        finish(null, {
          status,
          statusText,
          location: '',
          contentType,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Timeout mengambil halaman (${Math.round(timeoutMs / 1000)}s).`));
    }, timeoutMs);

    req.on('error', (err) => finish(err));
    req.end();
  });
}

async function readResponseTextWithLimit(response, maxBytes = DEFAULT_MAX_FETCH_BYTES) {
  const declaredLen = Number(response.headers?.get?.('content-length') || 0);
  if (declaredLen > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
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
  const usePinnedTransport = !skipSafetyCheck && globalThis.fetch === NATIVE_FETCH;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    let validated = null;
    if (!skipSafetyCheck) {
      validated = await resolveAndValidatePublicUrl(currentUrl);
      currentUrl = validated.url;
    }

    if (usePinnedTransport && validated) {
      const res = await pinnedHttpRequest(currentUrl, validated.address, validated.family, {
        timeoutMs,
        maxBytes,
      });

      if (res.status >= 300 && res.status < 400) {
        if (!res.location) {
          throw new Error(`HTTP ${res.status} redirect tanpa header Location.`);
        }
        if (redirects === MAX_REDIRECTS) {
          throw new Error(`Terlalu banyak redirect (maksimal ${MAX_REDIRECTS}).`);
        }
        currentUrl = resolveHttpUrl(res.location, currentUrl);
        if (!currentUrl) {
          throw new Error('Redirect mengarah ke URL non-HTTP yang tidak diizinkan.');
        }
        continue;
      }

      return { text: res.text, contentType: res.contentType, finalUrl: currentUrl };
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
        await response.body?.cancel?.().catch(() => {});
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
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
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

/**
 * Fetches and extracts readable content from a single job posting link for instant AI review.
 */
export async function fetchSingleJobPage(
  jobUrl,
  { timeoutMs = 15_000, maxBytes = DEFAULT_MAX_FETCH_BYTES, skipSafetyCheck = false } = {}
) {
  const { text, contentType, finalUrl } = await fetchWithTimeout(jobUrl, {
    timeoutMs,
    maxBytes,
    skipSafetyCheck,
  });
  const trimmed = text.trim();

  if (contentType.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const jobs = parseJsonJobs(Array.isArray(parsed) ? parsed : [parsed], finalUrl);
      if (jobs.length > 0) {
        return {
          finalUrl,
          title: jobs[0].title,
          company: jobs[0].company,
          location: jobs[0].location,
          content: jobs[0].description || JSON.stringify(parsed).slice(0, 8_000),
        };
      }
      return {
        finalUrl,
        title: '',
        company: '',
        location: '',
        content: JSON.stringify(parsed).slice(0, 10_000),
      };
    } catch {
      // Fall through to HTML/text parsing
    }
  }

  const isHtml = contentType.includes('html') || trimmed.startsWith('<');
  if (isHtml) {
    const ldJob = extractJsonLdJobPosting(text);
    if (ldJob && ldJob.description.length >= 80) {
      const extraParts = [
        ldJob.employmentType ? `Tipe: ${ldJob.employmentType}` : '',
        ldJob.description,
      ].filter(Boolean);
      return {
        finalUrl,
        title: ldJob.title,
        company: ldJob.company,
        location: ldJob.location,
        content: extraParts.join('\n\n').slice(0, 12_000),
      };
    }
  }

  const content = isHtml
    ? extractHtmlDigest(text, finalUrl, 12_000)
    : trimmed.slice(0, 12_000);

  const titleMatch = isHtml ? content.match(/^Page Title:\s*(.+)$/m) : null;
  const pageTitle = titleMatch ? titleMatch[1].trim() : '';
  const bodyOnly = isHtml ? content.replace(/^Page Title:.*\nPage URL:.*\n*/i, '').trim() : content;

  const looksLikeClientSpa =
    isHtml &&
    (/blazor\.webassembly|_framework\/dotnet|<div\s+id=["'](?:root|app|__next)["'][^>]*>\s*<\/div>/i.test(
      text
    ) ||
      /loading\.{0,3}\s*0%|enable javascript to run this app/i.test(bodyOnly));

  if (bodyOnly.length < 80 || (looksLikeClientSpa && bodyOnly.length < 300)) {
    if (looksLikeClientSpa) {
      throw new Error(
        'Halaman ini memakai JavaScript/WebAssembly (SPA) sehingga teks lowongannya tidak tersedia di HTML mentah. Copy-paste teks JD-nya dengan /review <teks JD> (atau /review <url> diikuti baris baru + teks JD).'
      );
    }
    throw new Error(
      'Konten lowongan terlalu sedikit atau halaman memerlukan login. Kamu bisa copy-paste teks JD-nya langsung dengan /review <teks JD>.'
    );
  }

  return {
    finalUrl,
    title: pageTitle,
    company: '',
    location: '',
    content,
  };
}

/**
 * Probes a newly added job source URL to detect RSS/JSON/HTML type, discover alternate
 * RSS/Atom feeds, or warn immediately if the site blocks bots.
 */
export async function probeJobSource(
  sourceUrl,
  { timeoutMs = 8_000, maxBytes = DEFAULT_MAX_FETCH_BYTES, skipSafetyCheck = false } = {}
) {
  try {
    const { text, contentType, finalUrl } = await fetchWithTimeout(sourceUrl, {
      timeoutMs,
      maxBytes,
      skipSafetyCheck,
    });
    const trimmed = text.trim();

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
        return {
          reachable: true,
          sourceType: 'rss',
          finalUrl,
          itemCount: (feed.items || []).length,
          discoveredFeeds: [],
          error: null,
        };
      } catch {
        // Fall through
      }
    }

    const looksLikeJson =
      contentType.includes('application/json') ||
      trimmed.startsWith('{') ||
      trimmed.startsWith('[');

    if (looksLikeJson) {
      try {
        const parsed = JSON.parse(text);
        const jobs = parseJsonJobs(parsed, finalUrl);
        return {
          reachable: true,
          sourceType: 'json',
          finalUrl,
          itemCount: jobs.length,
          discoveredFeeds: [],
          error: null,
        };
      } catch {
        // Fall through
      }
    }

    const normalizedSource = normalizeUrlForCompare(sourceUrl);
    const normalizedFinal = normalizeUrlForCompare(finalUrl);
    const discoveredFeeds = extractFeedLinks(text, finalUrl, resolveHttpUrl).filter((f) => {
      const norm = normalizeUrlForCompare(f.url);
      return norm && norm !== normalizedSource && norm !== normalizedFinal;
    });

    return {
      reachable: true,
      sourceType: 'html',
      finalUrl,
      itemCount: null,
      discoveredFeeds,
      error: null,
    };
  } catch (err) {
    return {
      reachable: false,
      sourceType: null,
      finalUrl: sourceUrl,
      itemCount: null,
      discoveredFeeds: [],
      error: err?.message || String(err),
    };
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
        const rawLink = extractStringField(item.link, 'href', '$');
        const rawGuid = extractStringField(item.guid, '_');
        const candidateUrl = rawLink || (/^https?:\/\//i.test(rawGuid) ? rawGuid : '');
        const title = extractStringField(item.title, '_', 'name') || 'Untitled Role';
        const company =
          extractStringField(item.creator, 'name', '_') ||
          extractStringField(item.author, 'name', '_') ||
          extractStringField(feed.title, '_');
        const rawDesc =
          extractStringField(item['content:encoded'], '_') ||
          extractStringField(item.content, '_') ||
          extractStringField(item.contentSnippet, '_') ||
          extractStringField(item.summary, '_');
        return {
          title,
          company,
          location: '',
          url: resolveHttpUrl(candidateUrl, finalUrl) || finalUrl,
          description: stripHtml(rawDesc).slice(0, 6_000),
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
    let parsed;
    let jsonValid = false;
    try {
      parsed = JSON.parse(text);
      jsonValid = true;
    } catch {
      // Fall through to HTML parsing if JSON parse fails
    }

    if (jsonValid) {
      const jobs = parseJsonJobs(parsed, finalUrl).slice(0, structuredCap);
      if (jobs.length === 0 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const apiErr =
          extractStringField(parsed.error, 'message', 'detail') ||
          (parsed.ok === false || parsed.status === 'error'
            ? extractStringField(parsed.message, 'text') || 'Respons API menandakan error'
            : '');
        if (apiErr) {
          throw new Error(`JSON API error: ${apiErr.slice(0, 200)}`);
        }
      }
      return { sourceType: 'json', finalUrl, jobs };
    }
  }

  // 3. Regular HTML Career Page / Job Board -> Linear HTML digest + Gemini structured extraction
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
