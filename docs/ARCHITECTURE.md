# 🏗️ Architecture

This document explains how **Job Matcher Telegram Bot** is structured so you can quickly understand data flow, security boundaries, and database design when returning to the project.

## 1. System Architecture

```mermaid
flowchart LR
    User["Telegram User"] <-->|"Commands, CV, Inline Buttons"| TG["Telegram Bot API"]
    TG <-->|"Long Polling (telegraf)"| Entry["src/index.js"]

    subgraph BotApp["Job Matcher Bot (Node.js 22+)"]
        Entry --> BotCore["src/bot.js (Allowlist + Notifiers)"]
        BotCore --> CoreH["src/bot/handlers/core.js"]
        BotCore --> ReviewH["src/bot/handlers/review.js"]
        BotCore --> AppH["src/bot/handlers/applications.js"]
        AppH --> AppSub["applications/{crud,editor,data,reminders,coverLetter}.js"]
        CoreH --> Formatters["src/bot/formatters.js & helpers.js"]
        ReviewH --> Formatters
        AppSub --> Formatters
        CoreH --> CvParser["src/cvParser.js (PDF / DOCX / TXT)"]
        AppSub --> CsvUtils["src/csvUtils.js (RFC 4180 CSV)"]

        Entry -->|"Periodic Timers"| Monitor["src/monitor.js"]
        CoreH -->|"/check"| Monitor
        CoreH -->|"/addurl probe"| Scraper["src/jobScraper.js (SSRF + Stream Cap)"]
        ReviewH -->|"/review / paste URL"| Scraper
        Monitor --> Scraper
        Monitor --> Matcher["src/matcher.js (Priority Queue + Retry)"]
        ReviewH -->|"Link Review (Priority)"| Matcher
        AppSub -->|"Cover Letter (Priority)"| Matcher
        CoreH -->|"CV Summary (Priority)"| Matcher

        BotCore --> DB["src/db.js (BotDatabase Composer)"]
        DB --> DBSub["src/db/{schema,users,sources,applications,reminders}.js"]
        Monitor --> DB
        CoreH --> DB
        ReviewH --> DB
        AppSub --> DB
    end

    Scraper -->|"HTTPS (Public IPs Only)"| Sources["RSS / JSON APIs / HTML Career Pages"]
    Matcher -->|"HTTPS"| Gemini["Google Gemini API"]
    DB <--> SQLiteFile["data/bot.db (0600)"]
```

## 2. Job Scan & Matching Flow

Key guarantees:
- **Keyword pre-filter runs before Gemini** (`exclude` checks title only; `include` checks title + description + location) to save free-tier quota.
- **`MAX_JOBS_PER_SOURCE` applies after deduplication** for RSS/JSON feeds so previously seen items do not starve newer entries.
- **Notifications are delivered before `markJobSeen()`** so failed Telegram deliveries are retried next cycle without aborting the loop.
- **Daily Gemini quota exhaustion stops the cycle immediately** without blaming job source websites (`last_error` / `consecutive_errors` remain untouched).

```mermaid
sequenceDiagram
    participant Sched as Scheduler / /check
    participant Mon as monitor.js
    participant DB as db.js (SQLite)
    participant Scrap as jobScraper.js
    participant AI as matcher.js (Gemini)
    participant TG as Telegram User

    Sched->>Mon: checkUserJobs(chatId)
    Mon->>DB: getUser + listJobSources
    loop Each job source
        Mon->>Scrap: scrapeJobsFromSource(url)
        Scrap-->>Mon: { sourceType, finalUrl, jobs }
        alt Source fetch fails
            Mon->>DB: updateSourceStatus(error)
            opt consecutive_errors >= 3 and not alerted
                Mon->>TG: notifySourceError()
                Mon->>DB: markSourceErrorAlerted()
            end
        else Source OK
            Mon->>DB: updateSourceStatus(error=null)
            loop Each job (until evaluated == maxJobsPerSource)
                Mon->>DB: isJobSeen(chatId, jobKey)
                alt Unseen and passes keyword filters
                    opt Short description and unique detail URL
                        Mon->>Scrap: fetchJobDetailText(job.url)
                    end
                    Mon->>AI: evaluateMatch(cv, job, threshold, prefs)
                    alt Daily quota exhausted
                        AI-->>Mon: GeminiQuotaExhaustedError
                        Mon-->>Sched: Abort cycle (quotaExhausted=true)
                    else Match (score >= threshold)
                        Mon->>TG: notifyUser(job, eval, jobKey)
                        Mon->>DB: markJobSeen(notified=true)
                    else Below threshold
                        Mon->>DB: markJobSeen(notified=false)
                    end
                else Filtered out
                    Mon->>DB: markJobSeen(matchScore=null, notified=false)
                end
            end
        end
    end
```

## 3. Application Tracker Lifecycle

Statuses are normalized through `normalizeApplicationStatus()` (English and Indonesian aliases). Moving an application back to `applied` resets `followup_reminded_at` so follow-up nudges resume cleanly.

```mermaid
stateDiagram-v2
    [*] --> applied: /apply, /importapps, or Mark Applied
    applied --> screening: /appstatus or inline button
    applied --> test
    applied --> interview
    applied --> rejected
    applied --> withdrawn
    screening --> test
    screening --> interview
    screening --> rejected
    screening --> withdrawn
    test --> interview
    test --> offer
    test --> rejected
    test --> withdrawn
    interview --> offer
    interview --> rejected
    interview --> withdrawn
    offer --> withdrawn
    rejected --> applied: Re-opened (resets followup_reminded_at)
    withdrawn --> applied: Re-opened (resets followup_reminded_at)
```

## 4. Database Schema (SQLite)

Initialized via `src/db/schema.js` (`BotDatabase` in `src/db.js`) with `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, `PRAGMA journal_mode = WAL` (file DBs), and additive `addColumnIfMissing()` migrations so existing `data/bot.db` files upgrade safely on startup.

```mermaid
erDiagram
    USERS ||--o{ JOB_SOURCES : "monitors"
    USERS ||--o{ SEEN_JOBS : "tracks"
    JOB_SOURCES ||--o{ SEEN_JOBS : "discovered_from (ON DELETE CASCADE)"
    USERS ||--o{ APPLICATIONS : "owns"

    USERS {
        text chat_id PK
        text cv_text
        text cv_filename
        text cv_summary
        text cv_updated_at
        int match_threshold
        text include_keywords
        text exclude_keywords
        text preferences
        int followup_days
        int auto_backup_enabled
        text last_backup_at
        text created_at
    }

    JOB_SOURCES {
        int id PK
        text chat_id FK
        text url
        text label
        text source_type
        text last_checked_at
        text last_error
        int consecutive_errors
        int error_alerted
        text created_at
    }

    SEEN_JOBS {
        int id PK
        text chat_id FK
        int source_id FK
        text job_key
        text title
        text company
        text url
        int match_score
        int notified
        text created_at
    }

    APPLICATIONS {
        int id PK
        text chat_id FK
        text job_key
        text title
        text company
        text location
        text url
        int match_score
        text status
        text notes
        text reminder_at
        text reminder_note
        int reminder_sent
        text followup_reminded_at
        text applied_at
        text updated_at
    }
```

### Indexes
- `idx_apps_chat_status_updated` — `applications(chat_id, status, updated_at DESC, id DESC)`
- `idx_apps_chat_updated` — `applications(chat_id, updated_at DESC, id DESC)`
- `idx_apps_reminder_due` — `applications(reminder_sent, reminder_at)`
- `idx_apps_followup_due` — `applications(status, followup_reminded_at)`
- `idx_seen_jobs_source` — `seen_jobs(source_id)`

## 5. Security & Reliability Design

- **Access Control:** Optional `ALLOWED_CHAT_IDS` middleware in `src/bot.js` rejects unauthorized messages and callbacks before hitting any handler.
- **SSRF Protection:** `assertSafePublicUrl()` and `pinnedHttpRequest()` in `src/jobScraper.js` block private/loopback/link-local/metadata/CGNAT/RFC 2544/NAT64/Teredo/6to4/hex IPv4-mapped IPv6 addresses, strip trailing hostname dots, validate every manual redirect hop (max 5), and pin the validated IP on outbound HTTP(S) sockets to prevent DNS rebinding (TOCTOU).
- **Resource Limits:** Streaming byte caps (both compressed & decompressed) protect the 1 GB `e2-micro` VM on external scrapes (`MAX_FETCH_BYTES`, default 3 MB), Telegram downloads (10 MB max), DOCX archive decompression (25 MB uncompressed cap + 15 s parser timeout), CSV imports (5,000 rows max), and linear `O(N)` HTML parsing in `src/htmlUtils.js` (zero DOM-tree DoS exposure).
- **Prompt Injection Defense:** External web/job text and CV text are wrapped in `<untrusted_external_data>` / `<untrusted_cv_data>` delimiters with closing-tag neutralization so untrusted input cannot break out of prompt boundaries.
- **CSV Formula Injection Defense:** `serializeApplicationsCsv()` neutralizes cells starting with optional whitespace + `=`, `+`, `-`, `@`, `\t`, or `\r` with a leading `'` (automatically reversed on re-import).
- **Gemini Priority Queue:** Interactive requests (`summarizeCv`, `draftCoverLetter`) preempt background `/check` evaluations while preserving `GEMINI_MIN_DELAY_MS` spacing, a 60 s per-request timeout (preventing queue deadlock), max queue depth, and per-chat cover-letter deduplication.
- **Concurrency & Shutdown:** Overlap locks guard `checkUserJobs()` (per user), `checkDueReminders()`, `checkDueBackups()`, and `runAutoCheck()`; `SIGINT`/`SIGTERM` wait up to 5 seconds for in-flight work before closing SQLite.
- **PDF Parsing Compatibility:** `src/cvParser.js` copies PDF input to a standalone `Uint8Array` (`byteOffset = 0`) to avoid `pdf-parse` / PDF.js v1.10 `bad XRef entry` errors on pooled Node 22 `Buffer` slices.
