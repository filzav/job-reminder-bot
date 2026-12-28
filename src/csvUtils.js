const APPLICATION_CSV_HEADERS = [
  'id',
  'title',
  'company',
  'location',
  'url',
  'match_score',
  'status',
  'notes',
  'applied_at',
  'updated_at',
];

const MAX_CSV_IMPORT_ROWS = 5_000;

function neutralizeCsvFormula(str) {
  // Prevent spreadsheet formula injection (DDE) in Excel / LibreOffice / Google Sheets,
  // including cells with leading whitespace before formula characters.
  if (/^\s*[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function escapeCsvCell(value) {
  const safe = neutralizeCsvFormula(String(value ?? ''));
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function serializeApplicationsCsv(applications) {
  const rows = [APPLICATION_CSV_HEADERS.join(',')];
  for (const app of applications || []) {
    rows.push(
      APPLICATION_CSV_HEADERS.map((key) => escapeCsvCell(app[key] ?? '')).join(',')
    );
  }
  // Prefix UTF-8 BOM for better compatibility with Excel / Google Sheets
  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

function stripFormulaGuard(value) {
  // Reverse leading quote inserted during export only for formula-like prefixes
  const str = String(value ?? '');
  if (/^'\s*[=+\-@\t\r]/.test(str)) {
    return str.slice(1);
  }
  return str;
}

function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells.map((c) => stripFormulaGuard(c.trim()).trim());
}

function parseValidIso(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function parseCsvRecords(csvText) {
  const cleaned = String(csvText || '').replace(/^\uFEFF/, '');
  const rawLines = [];
  let buffer = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      buffer += ch;
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && cleaned[i + 1] === '\n') i += 1;
      if (buffer.trim()) rawLines.push(buffer);
      buffer = '';
    } else {
      buffer += ch;
    }
  }
  if (buffer.trim()) rawLines.push(buffer);

  if (rawLines.length === 0) return [];
  if (rawLines.length > MAX_CSV_IMPORT_ROWS + 1) {
    throw new Error(`File CSV terlalu besar (maksimal ${MAX_CSV_IMPORT_ROWS} baris per import).`);
  }
  const headerCells = parseCsvLine(rawLines[0]).map((h) => h.toLowerCase());
  const looksLikeHeader =
    headerCells.includes('title') ||
    headerCells.includes('posisi') ||
    headerCells.includes('company') ||
    headerCells.includes('perusahaan');

  if (!looksLikeHeader) {
    return rawLines.map((line) => {
      const cells = parseCsvLine(line);
      return {
        title: cells[0] || '',
        company: cells[1] || '',
        location: cells[2] || '',
        url: cells[3] || '',
        status: cells[4] || 'applied',
        notes: cells[5] || '',
      };
    });
  }

  const colIndex = (aliases) => {
    for (const alias of aliases) {
      const idx = headerCells.indexOf(alias);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const idxTitle = colIndex(['title', 'posisi', 'role', 'position']);
  const idxCompany = colIndex(['company', 'perusahaan', 'pt']);
  const idxLocation = colIndex(['location', 'lokasi']);
  const idxUrl = colIndex(['url', 'link']);
  const idxStatus = colIndex(['status']);
  const idxNotes = colIndex(['notes', 'note', 'catatan']);
  const idxScore = colIndex(['match_score', 'score', 'skor']);
  const idxAppliedAt = colIndex(['applied_at', 'tanggal_apply']);
  const idxUpdatedAt = colIndex(['updated_at', 'terakhir_update']);

  return rawLines.slice(1).map((line) => {
    const cells = parseCsvLine(line);
    const rawScore = idxScore !== -1 ? cells[idxScore] : '';
    const parsedScore =
      rawScore !== '' && !Number.isNaN(Number(rawScore))
        ? Math.min(100, Math.max(0, Math.round(Number(rawScore))))
        : null;
    return {
      title: idxTitle !== -1 ? cells[idxTitle] || '' : '',
      company: idxCompany !== -1 ? cells[idxCompany] || '' : '',
      location: idxLocation !== -1 ? cells[idxLocation] || '' : '',
      url: idxUrl !== -1 ? cells[idxUrl] || '' : '',
      status: idxStatus !== -1 ? cells[idxStatus] || 'applied' : 'applied',
      notes: idxNotes !== -1 ? cells[idxNotes] || '' : '',
      matchScore: parsedScore,
      appliedAt: idxAppliedAt !== -1 ? parseValidIso(cells[idxAppliedAt]) : null,
      updatedAt: idxUpdatedAt !== -1 ? parseValidIso(cells[idxUpdatedAt]) : null,
    };
  });
}

export function parseBatchPipeLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const parts = line.split('|').map((p) => p.trim());
      return {
        title: parts[0] || '',
        company: parts[1] || '',
        location: parts[2] || '',
        url: parts[3] || '',
        status: parts[4] || 'applied',
        notes: parts[5] || '',
      };
    });
}
