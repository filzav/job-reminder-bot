export const MAX_CV_BYTES = 10 * 1024 * 1024;
export const MAX_TELEGRAM_MSG_LEN = 4000;
export const APPS_PAGE_SIZE = 10;
export const PENDING_EDIT_TTL_MS = 15 * 60_000;

export const BOT_COMMANDS = [
  { command: 'start', description: 'Mulai & panduan singkat bot' },
  { command: 'check', description: 'Scan & cocokkan lowongan sekarang' },
  { command: 'review', description: 'Analisis & rekomendasi 1 link lowongan' },
  { command: 'status', description: 'Status & statistik bot' },
  { command: 'cv', description: 'Lihat ringkasan CV tersimpan' },
  { command: 'addurl', description: 'Tambah URL job board / RSS / API' },
  { command: 'listurl', description: 'Lihat daftar URL dipantau' },
  { command: 'delurl', description: 'Hapus URL berdasarkan ID' },
  { command: 'filters', description: 'Lihat filter keyword & preferensi' },
  { command: 'filterinclude', description: 'Atur keyword wajib (pisahkan koma)' },
  { command: 'filterexclude', description: 'Atur keyword diabaikan (pisahkan koma)' },
  { command: 'prefs', description: 'Atur preferensi lokasi/visa/remote' },
  { command: 'threshold', description: 'Atur skor minimal notif (0-100)' },
  { command: 'apply', description: 'Catat lamaran manual' },
  { command: 'apps', description: 'Daftar lamaran (halaman & filter)' },
  { command: 'app', description: 'Detail & kelola 1 lamaran' },
  { command: 'searchapp', description: 'Cari lamaran tersimpan' },
  { command: 'editapp', description: 'Edit field lamaran' },
  { command: 'appstatus', description: 'Update status lamaran' },
  { command: 'appnote', description: 'Update catatan lamaran' },
  { command: 'remindapp', description: 'Atur pengingat interview/follow-up' },
  { command: 'reminders', description: 'Lihat daftar pengingat aktif' },
  { command: 'followupdays', description: 'Atur hari auto follow-up (0=mati)' },
  { command: 'importapps', description: 'Import batch lamaran (teks/CSV)' },
  { command: 'exportapps', description: 'Export semua lamaran ke CSV' },
  { command: 'autobackup', description: 'Atur auto-backup CSV mingguan' },
  { command: 'delapp', description: 'Hapus lamaran berdasarkan ID' },
  { command: 'help', description: 'Lihat panduan lengkap semua perintah' },
];

export const APPLICATION_STATUSES = {
  applied: { label: 'Applied', emoji: '📨' },
  screening: { label: 'Screening', emoji: '📞' },
  test: { label: 'Test', emoji: '🧪' },
  interview: { label: 'Interview', emoji: '🗣️' },
  offer: { label: 'Offer', emoji: '🎉' },
  rejected: { label: 'Rejected', emoji: '❌' },
  withdrawn: { label: 'Withdrawn', emoji: '🚫' },
};

const STATUS_ALIASES = {
  applied: 'applied',
  apply: 'applied',
  melamar: 'applied',
  screening: 'screening',
  hr: 'screening',
  review: 'screening',
  test: 'test',
  assessment: 'test',
  technical: 'test',
  takehome: 'test',
  interview: 'interview',
  intv: 'interview',
  wawancara: 'interview',
  offer: 'offer',
  offering: 'offer',
  accepted: 'offer',
  rejected: 'rejected',
  reject: 'rejected',
  ditolak: 'rejected',
  failed: 'rejected',
  withdrawn: 'withdrawn',
  withdraw: 'withdrawn',
  batal: 'withdrawn',
  mundur: 'withdrawn',
  cancel: 'withdrawn',
};

export function normalizeApplicationStatus(input) {
  const key = String(input || '').trim().toLowerCase();
  return STATUS_ALIASES[key] || null;
}

export const EDITABLE_FIELDS = {
  title: { label: 'Posisi', optional: false },
  company: { label: 'Perusahaan', optional: true },
  location: { label: 'Lokasi', optional: true },
  url: { label: 'URL', optional: true },
  notes: { label: 'Catatan', optional: true },
  matchScore: { label: 'Skor', optional: true },
  status: { label: 'Status', optional: false },
};

const EDIT_FIELD_ALIASES = {
  title: 'title',
  judul: 'title',
  posisi: 'title',
  role: 'title',
  name: 'title',
  nama: 'title',
  rename: 'title',
  company: 'company',
  perusahaan: 'company',
  pt: 'company',
  location: 'location',
  lokasi: 'location',
  loc: 'location',
  url: 'url',
  link: 'url',
  notes: 'notes',
  note: 'notes',
  catatan: 'notes',
  score: 'matchScore',
  skor: 'matchScore',
  matchscore: 'matchScore',
  status: 'status',
};

export function normalizeApplicationEditField(input) {
  const key = String(input || '').trim().toLowerCase();
  return EDIT_FIELD_ALIASES[key] || null;
}
