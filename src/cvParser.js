import path from 'node:path';
import mammoth from 'mammoth';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Import internal module directly to avoid pdf-parse's ESM self-test bug
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

const MAX_CV_CHARS = 25_000;
const MAX_DOCX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
const CV_PARSE_TIMEOUT_MS = 15_000;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Reads ZIP Central Directory entries directly from the buffer to reject DOCX zip bombs
 * before passing the archive to mammoth / JSZip.
 */
function assertSafeDocxArchive(buffer, maxUncompressedBytes = MAX_DOCX_UNCOMPRESSED_BYTES) {
  // Locate End of Central Directory record (0x06054b50) within last 64 KB + 22 bytes
  const minPos = Math.max(0, buffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minPos; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return;

  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buffer.length) return;

  let pos = cdOffset;
  let totalUncompressed = 0;
  let entries = 0;
  const maxEntries = 2_000;

  while (pos + 46 <= cdOffset + cdSize) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
    entries += 1;
    if (entries > maxEntries) {
      throw new Error('File DOCX memiliki terlalu banyak entri arsip.');
    }
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxUncompressedBytes) {
      throw new Error('Ukuran isi DOCX setelah dekompresi terlalu besar (maksimal 25 MB).');
    }
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

export function normalizeText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function parseCvBuffer(buffer, filename = 'cv.txt', mimeType = '') {
  const ext = path.extname(filename || '').toLowerCase();
  const mime = (mimeType || '').toLowerCase();

  let rawText;

  if (ext === '.pdf' || mime === 'application/pdf') {
    // Pass a standalone Uint8Array (byteOffset=0) to avoid pdf-parse/PDF.js v1.10 Buffer bugs on Node 22
    const standalonePdf = new Uint8Array(
      buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    );
    const result = await withTimeout(
      pdfParse(standalonePdf),
      CV_PARSE_TIMEOUT_MS,
      'Waktu membaca file PDF habis (file terlalu kompleks).'
    );
    rawText = result.text || '';
  } else if (
    ext === '.docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    assertSafeDocxArchive(buffer);
    const result = await withTimeout(
      mammoth.extractRawText({ buffer }),
      CV_PARSE_TIMEOUT_MS,
      'Waktu membaca file DOCX habis (file terlalu kompleks).'
    );
    rawText = result.value || '';
  } else if (ext === '.txt' || ext === '.md' || mime.startsWith('text/')) {
    rawText = buffer.toString('utf8');
  } else {
    throw new Error(
      `Format file "${ext || mime || 'tidak dikenal'}" belum didukung. Silakan upload PDF, DOCX, atau TXT.`
    );
  }

  const cleaned = normalizeText(rawText);
  if (cleaned.length < 30) {
    throw new Error(
      'Teks CV tidak terbaca atau terlalu pendek. Pastikan PDF bukan hasil scan gambar (harus bisa di-select teksnya).'
    );
  }

  return cleaned.slice(0, MAX_CV_CHARS);
}
