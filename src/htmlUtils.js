const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  bull: '•',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
};

const BLOCK_TAGS = new Set([
  'br', 'p', 'div', 'li', 'tr', 'td', 'th',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'section', 'article', 'blockquote', 'dd', 'dt',
  'header', 'footer', 'main', 'nav', 'aside', 'pre', 'hr',
]);

const STRIP_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'svg']);
const DIGEST_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'iframe', 'header', 'footer']);

function decodeHtmlEntities(str) {
  if (!str || !str.includes('&')) return String(str || '');
  return String(str).replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,12});/g, (match, entity) => {
    if (entity[0] === '#') {
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      if (
        Number.isNaN(code) ||
        code < 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      ) {
        return '';
      }
      return String.fromCodePoint(code);
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)
      ? NAMED_ENTITIES[lower]
      : match;
  });
}

function findTagEnd(src, start) {
  let quote = '';
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function extractTagAttr(tagBody, targetAttr) {
  // Scan attributes linearly without catastrophic regex backtracking
  let i = 0;
  const len = tagBody.length;
  // Skip tag name
  while (i < len && !/\s/.test(tagBody[i])) i += 1;

  while (i < len) {
    while (i < len && /\s/.test(tagBody[i])) i += 1;
    if (i >= len || tagBody[i] === '/') break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagBody[i])) i += 1;
    const name = tagBody.slice(nameStart, i).toLowerCase();

    while (i < len && /\s/.test(tagBody[i])) i += 1;
    let value = '';
    if (tagBody[i] === '=') {
      i += 1;
      while (i < len && /\s/.test(tagBody[i])) i += 1;
      if (tagBody[i] === '"' || tagBody[i] === "'") {
        const q = tagBody[i];
        i += 1;
        const valStart = i;
        while (i < len && tagBody[i] !== q) i += 1;
        value = tagBody.slice(valStart, i);
        if (i < len) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(tagBody[i])) i += 1;
        value = tagBody.slice(valStart, i);
      }
    }

    if (name === targetAttr) {
      return decodeHtmlEntities(value).trim();
    }
  }
  return '';
}

function parseTagHeader(tagBody) {
  let i = 0;
  while (i < tagBody.length && /\s/.test(tagBody[i])) i += 1;
  const isClose = tagBody[i] === '/';
  if (isClose) {
    i += 1;
    while (i < tagBody.length && /\s/.test(tagBody[i])) i += 1;
  }
  const nameStart = i;
  while (i < tagBody.length && /[a-zA-Z0-9:-]/.test(tagBody[i])) i += 1;
  const name = tagBody.slice(nameStart, i).toLowerCase();
  const trimmed = tagBody.trimEnd();
  const isSelfClose = !isClose && trimmed.endsWith('/');
  return { name, isClose, isSelfClose };
}

/**
 * Linear O(N) HTML-to-text stripper (no DOM tree, safe against deeply nested HTML DoS).
 */
export function stripHtml(html) {
  if (!html) return '';
  const src = String(html);
  const out = [];
  let i = 0;
  let skipTag = '';
  let skipDepth = 0;

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      if (!skipTag) out.push(src.slice(i));
      break;
    }

    if (lt > i && !skipTag) {
      out.push(src.slice(i, lt));
    }

    // HTML comment <!-- ... -->
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      const inner = end === -1 ? src.slice(lt + 9) : src.slice(lt + 9, end);
      if (!skipTag) out.push(inner);
      i = end === -1 ? src.length : end + 3;
      continue;
    }

    const gt = findTagEnd(src, lt + 1);
    if (gt === -1) {
      if (!skipTag) out.push(src.slice(lt));
      break;
    }

    const body = src.slice(lt + 1, gt);
    const { name, isClose, isSelfClose } = parseTagHeader(body);
    i = gt + 1;

    if (!name) continue;

    if (skipTag) {
      if (name === skipTag) {
        if (isClose) {
          skipDepth -= 1;
          if (skipDepth <= 0) {
            skipTag = '';
            skipDepth = 0;
          }
        } else if (!isSelfClose) {
          skipDepth += 1;
        }
      }
      continue;
    }

    if (!isClose && !isSelfClose && STRIP_SKIP_TAGS.has(name)) {
      skipTag = name;
      skipDepth = 1;
      continue;
    }

    if (BLOCK_TAGS.has(name)) {
      out.push(' ');
    }
  }

  return decodeHtmlEntities(out.join('')).replace(/\s+/g, ' ').trim();
}

/**
 * Linear O(N) HTML digest builder for LLM job extraction.
 * Preserves anchor URLs inline next to link text without building a DOM tree.
 */
export function buildHtmlDigest(html, baseUrl, resolveHttpUrl, maxChars = 18_000) {
  const src = String(html || '');
  let title = '';
  const bodyChunks = [];
  let i = 0;
  let skipTag = '';
  let skipDepth = 0;
  let inTitle = false;
  const titleParts = [];
  let hasBody = false;
  let inBody = false;
  const preBodyChunks = [];
  let activeAnchorHref = null;
  let anchorParts = [];

  const pushText = (chunk) => {
    if (inTitle) {
      titleParts.push(chunk);
      return;
    }
    if (activeAnchorHref !== null) {
      anchorParts.push(chunk);
      return;
    }
    if (inBody) {
      bodyChunks.push(chunk);
    } else if (!hasBody) {
      preBodyChunks.push(chunk);
    }
  };

  const flushAnchor = () => {
    if (activeAnchorHref === null) return;
    const text = decodeHtmlEntities(anchorParts.join('')).replace(/\s+/g, ' ').trim();
    const href = activeAnchorHref;
    activeAnchorHref = null;
    anchorParts = [];
    if (!text) return;
    const emitted = href ? `${text} (${href})` : text;
    if (inBody) {
      bodyChunks.push(emitted);
    } else if (!hasBody) {
      preBodyChunks.push(emitted);
    }
  };

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      if (!skipTag) pushText(src.slice(i));
      break;
    }

    if (lt > i && !skipTag) {
      pushText(src.slice(i, lt));
    }

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }

    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      const inner = end === -1 ? src.slice(lt + 9) : src.slice(lt + 9, end);
      if (!skipTag) pushText(inner);
      i = end === -1 ? src.length : end + 3;
      continue;
    }

    const gt = findTagEnd(src, lt + 1);
    if (gt === -1) {
      if (!skipTag) pushText(src.slice(lt));
      break;
    }

    const body = src.slice(lt + 1, gt);
    const { name, isClose, isSelfClose } = parseTagHeader(body);
    i = gt + 1;

    if (!name) continue;

    if (skipTag) {
      if (name === skipTag) {
        if (isClose) {
          skipDepth -= 1;
          if (skipDepth <= 0) {
            skipTag = '';
            skipDepth = 0;
          }
        } else if (!isSelfClose) {
          skipDepth += 1;
        }
      }
      continue;
    }

    if (name === 'title') {
      if (!isClose && !isSelfClose) {
        inTitle = true;
      } else if (isClose && inTitle) {
        inTitle = false;
        if (!title) {
          title = decodeHtmlEntities(titleParts.join('')).replace(/\s+/g, ' ').trim();
        }
      }
      continue;
    }

    if (name === 'body') {
      if (!isClose) {
        hasBody = true;
        inBody = true;
      } else {
        flushAnchor();
        inBody = false;
      }
      continue;
    }

    if (!isClose && !isSelfClose && DIGEST_SKIP_TAGS.has(name)) {
      skipTag = name;
      skipDepth = 1;
      continue;
    }

    if (name === 'img') continue;

    if (name === 'a') {
      if (!isClose && !isSelfClose) {
        flushAnchor();
        const rawHref = extractTagAttr(body, 'href');
        const resolved = rawHref ? resolveHttpUrl(rawHref, baseUrl) : '';
        activeAnchorHref = resolved;
        anchorParts = [];
      } else if (isClose) {
        flushAnchor();
      }
      continue;
    }

    if (BLOCK_TAGS.has(name)) {
      pushText(activeAnchorHref !== null ? ' ' : '\n');
    }
  }

  flushAnchor();

  const rawBody = (hasBody ? bodyChunks : preBodyChunks).join('');
  const bodyText = decodeHtmlEntities(rawBody)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const digest = `Page Title: ${title}\nPage URL: ${baseUrl}\n\n${bodyText}`;
  return digest.slice(0, maxChars);
}

/**
 * Extracts <link rel="alternate" type="application/rss+xml|atom+xml"> feed URLs in O(N).
 */
export function extractFeedLinks(html, baseUrl, resolveHttpUrl) {
  const src = String(html || '');
  const found = [];
  const seen = new Set();
  let i = 0;

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }

    const gt = findTagEnd(src, lt + 1);
    if (gt === -1) break;

    const body = src.slice(lt + 1, gt);
    const { name, isClose } = parseTagHeader(body);
    i = gt + 1;

    if (isClose || name !== 'link') continue;
    const rel = extractTagAttr(body, 'rel').toLowerCase().split(/\s+/);
    if (!rel.includes('alternate')) continue;

    const type = extractTagAttr(body, 'type').toLowerCase();
    if (!type.includes('rss') && !type.includes('atom') && !type.includes('feed+json')) {
      continue;
    }

    const rawHref = extractTagAttr(body, 'href');
    const resolved = rawHref ? resolveHttpUrl(rawHref, baseUrl) : '';
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      found.push({
        url: resolved,
        title: extractTagAttr(body, 'title'),
        type,
      });
      if (found.length >= 3) break;
    }
  }

  return found;
}

function collectJobPostings(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectJobPostings(item, out);
    return;
  }
  const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
  if (types.some((t) => String(t || '').toLowerCase() === 'jobposting')) {
    out.push(node);
    return;
  }
  if (Array.isArray(node['@graph'])) {
    collectJobPostings(node['@graph'], out);
  }
}

function formatJsonLdLocation(loc) {
  if (!loc) return '';
  if (typeof loc === 'string') return loc.trim();
  if (Array.isArray(loc)) {
    return loc.map(formatJsonLdLocation).filter(Boolean).join('; ');
  }
  if (typeof loc === 'object') {
    const addr = loc.address;
    if (typeof addr === 'string') return addr.trim();
    if (addr && typeof addr === 'object') {
      return [addr.addressLocality, addr.addressRegion, addr.addressCountry]
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v) => v.trim())
        .join(', ');
    }
    if (typeof loc.name === 'string') return loc.name.trim();
  }
  return '';
}

/**
 * Extracts Schema.org JobPosting JSON-LD embedded in <script type="application/ld+json">
 * tags so JS-heavy job boards that publish SEO structured data work without a browser.
 */
export function extractJsonLdJobPosting(html) {
  const src = String(html || '');
  const matches = src.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  );
  const postings = [];

  for (const match of matches) {
    const rawJson = (match[1] || '').trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      collectJobPostings(parsed, postings);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  if (postings.length === 0) return null;
  const jp = postings[0];
  const title = typeof jp.title === 'string' ? jp.title.trim() : '';
  const company =
    typeof jp.hiringOrganization === 'string'
      ? jp.hiringOrganization.trim()
      : typeof jp.hiringOrganization?.name === 'string'
      ? jp.hiringOrganization.name.trim()
      : '';
  const location =
    formatJsonLdLocation(jp.jobLocation) ||
    (String(jp.jobLocationType || '').toUpperCase() === 'TELECOMMUTE' ? 'Remote' : '');
  const description = stripHtml(jp.description || '').slice(0, 10_000);

  if (!title && description.length < 40) return null;
  return {
    title,
    company,
    location,
    description,
    employmentType: Array.isArray(jp.employmentType)
      ? jp.employmentType.join(', ')
      : String(jp.employmentType || '').trim(),
  };
}
