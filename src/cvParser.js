import path from 'node:path';
import mammoth from 'mammoth';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Import internal module directly to avoid pdf-parse's ESM self-test bug
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

const MAX_CV_CHARS = 25_000;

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

  let rawText = '';

  if (ext === '.pdf' || mime === 'application/pdf') {
    // Pass a standalone Uint8Array (byteOffset=0) to avoid pdf-parse/PDF.js v1.10 Buffer bugs on Node 22
    const standalonePdf = new Uint8Array(
      buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    );
    const result = await pdfParse(standalonePdf);
    rawText = result.text || '';
  } else if (
    ext === '.docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    const result = await mammoth.extractRawText({ buffer });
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
