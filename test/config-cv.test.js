import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { normalizeText, parseCvBuffer } from '../src/cvParser.js';

function buildMinimalPdf(text) {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 50 700 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj',
  ];

  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += `${obj}\n`;
  }
  const xrefStart = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}

async function buildMinimalDocx(text) {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
     <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
       <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
       <Default Extension="xml" ContentType="application/xml"/>
       <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
     </Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
     <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
       <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
     </Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
     <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
       <w:body>
         <w:p><w:r><w:t>${text}</w:t></w:r></w:p>
       </w:body>
     </w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('config: parses env defaults, zero values, clamping, allowedChatIds, and validateConfig', async () => {
  const prevEnv = { ...process.env };
  try {
    // 1. Missing required credentials throws (empty strings prevent dotenv from loading local .env)
    process.env.TELEGRAM_BOT_TOKEN = '';
    process.env.GEMINI_API_KEY = '';
    const modMissing = await import(`../src/config.js?case=missing-${Date.now()}`);
    assert.throws(() => modMissing.validateConfig(), /TELEGRAM_BOT_TOKEN, GEMINI_API_KEY/);

    // 2. Valid credentials, zero values, clamping, and allowlist parsing
    process.env.TELEGRAM_BOT_TOKEN = 'tok-123';
    process.env.GEMINI_API_KEY = 'gem-456';
    process.env.DEFAULT_MATCH_THRESHOLD = '0';
    process.env.GEMINI_MIN_DELAY_MS = '0';
    process.env.GEMINI_MAX_RETRIES = '0';
    process.env.CHECK_INTERVAL_MINUTES = '0';
    process.env.TIMEZONE_OFFSET_HOURS = '99';
    process.env.AUTO_BACKUP_DAYS = '99';
    process.env.MAX_FETCH_BYTES = '1024';
    process.env.ALLOWED_CHAT_IDS = ' 111 , 222 , , 333 ';

    const modCustom = await import(`../src/config.js?case=custom-${Date.now()}`);
    assert.doesNotThrow(() => modCustom.validateConfig());
    assert.equal(modCustom.config.defaultMatchThreshold, 0);
    assert.equal(modCustom.config.geminiMinDelayMs, 0);
    assert.equal(modCustom.config.geminiMaxRetries, 0);
    assert.equal(modCustom.config.checkIntervalMinutes, 1);
    assert.equal(modCustom.config.timezoneOffsetHours, 14);
    assert.equal(modCustom.config.autoBackupDays, 90);
    assert.equal(modCustom.config.maxFetchBytes, 64 * 1024);
    assert.deepEqual([...modCustom.config.allowedChatIds], ['111', '222', '333']);

    // 3. AUTO_BACKUP_DAYS=0 disables weekly backup explicitly & CHECK_INTERVAL_MINUTES clamps to 10080
    process.env.AUTO_BACKUP_DAYS = '0';
    process.env.CHECK_INTERVAL_MINUTES = '999999';
    const modDisabledBackup = await import(`../src/config.js?case=nobackup-${Date.now()}`);
    assert.equal(modDisabledBackup.config.autoBackupDays, 0);
    assert.equal(modDisabledBackup.config.checkIntervalMinutes, 10_080);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
  }
});

test('cvParser: extracts text from real PDF, real DOCX, MD, normalizes whitespace, and caps length', async () => {
  assert.equal(normalizeText('Hello   \t  world\r\n\r\n\r\n\r\nNext'), 'Hello world\n\nNext');

  // Real PDF buffer
  const pdfBuf = buildMinimalPdf(
    'Filza Senior QA Automation Engineer Playwright Selenium TypeScript 7 years experience'
  );
  const pdfText = await parseCvBuffer(pdfBuf, 'resume.pdf', 'application/pdf');
  assert.match(pdfText, /Senior QA Automation Engineer/);
  assert.match(pdfText, /Playwright/);

  // Real DOCX buffer
  const docxBuf = await buildMinimalDocx(
    'Senior SDET with Java Python Kotlin API Testing and CI CD pipeline expertise'
  );
  const docxText = await parseCvBuffer(
    docxBuf,
    'resume.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.match(docxText, /Senior SDET/);
  assert.match(docxText, /API Testing/);

  // Markdown + MAX_CV_CHARS cap (25,000)
  const longMd = Buffer.from(`# Resume\n${'QA '.repeat(12_000)}`);
  const mdText = await parseCvBuffer(longMd, 'resume.md', '');
  assert.equal(mdText.length, 25_000);

  // DOCX zip bomb rejection via Central Directory uncompressed size check
  const fakeBomb = Buffer.from(docxBuf);
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const cdPos = fakeBomb.indexOf(cdSig);
  assert.ok(cdPos >= 0, 'Expected central directory header in DOCX');
  fakeBomb.writeUInt32LE(50 * 1024 * 1024, cdPos + 24);
  await assert.rejects(
    () =>
      parseCvBuffer(
        fakeBomb,
        'bomb.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ),
    /dekompresi terlalu besar/
  );
});
