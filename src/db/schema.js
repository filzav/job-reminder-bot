export function addColumnIfMissing(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  const exists = cols.some((c) => c.name === column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function initializeSchema(db, { isMemory = false } = {}) {
  db.exec(`PRAGMA busy_timeout = 5000;`);
  if (!isMemory) {
    db.exec(`PRAGMA journal_mode = WAL;`);
  }
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      chat_id TEXT PRIMARY KEY,
      cv_text TEXT,
      cv_filename TEXT,
      cv_summary TEXT,
      cv_updated_at TEXT,
      match_threshold INTEGER NOT NULL DEFAULT 70,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS job_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      url TEXT NOT NULL,
      label TEXT,
      source_type TEXT DEFAULT 'auto',
      last_checked_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(chat_id, url),
      FOREIGN KEY (chat_id) REFERENCES users(chat_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS seen_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      source_id INTEGER,
      job_key TEXT NOT NULL,
      title TEXT,
      company TEXT,
      url TEXT,
      match_score INTEGER,
      notified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(chat_id, job_key),
      FOREIGN KEY (chat_id) REFERENCES users(chat_id) ON DELETE CASCADE,
      FOREIGN KEY (source_id) REFERENCES job_sources(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      job_key TEXT,
      title TEXT NOT NULL,
      company TEXT DEFAULT '',
      location TEXT DEFAULT '',
      url TEXT DEFAULT '',
      match_score INTEGER,
      status TEXT NOT NULL DEFAULT 'applied',
      notes TEXT DEFAULT '',
      applied_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(chat_id, job_key),
      FOREIGN KEY (chat_id) REFERENCES users(chat_id) ON DELETE CASCADE
    );
  `);

  // Safe additive migrations for existing databases
  addColumnIfMissing(db, 'users', 'include_keywords', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'users', 'exclude_keywords', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'users', 'preferences', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'users', 'followup_days', 'INTEGER NOT NULL DEFAULT 7');
  addColumnIfMissing(db, 'users', 'auto_backup_enabled', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'users', 'last_backup_at', 'TEXT');

  addColumnIfMissing(db, 'job_sources', 'consecutive_errors', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'job_sources', 'error_alerted', 'INTEGER NOT NULL DEFAULT 0');

  addColumnIfMissing(db, 'applications', 'reminder_at', 'TEXT');
  addColumnIfMissing(db, 'applications', 'reminder_note', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'applications', 'reminder_sent', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'applications', 'followup_reminded_at', 'TEXT');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_apps_chat_status_updated
      ON applications(chat_id, status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_apps_chat_updated
      ON applications(chat_id, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_apps_reminder_due
      ON applications(reminder_sent, reminder_at);
    CREATE INDEX IF NOT EXISTS idx_apps_followup_due
      ON applications(status, followup_reminded_at);
    CREATE INDEX IF NOT EXISTS idx_seen_jobs_source
      ON seen_jobs(source_id);
  `);
}
