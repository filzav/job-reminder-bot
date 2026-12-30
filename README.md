# 🤖 Job Matcher Telegram Bot

An automated Telegram bot that monitors career pages, RSS feeds, and JSON job APIs, evaluates new listings against your CV using **Gemini AI**, notifies you immediately on matches, and helps you track every job application end-to-end inside Telegram.

## 📚 Documentation

- **[Setup & GCP Deployment Guide](docs/SETUP.md)** — local setup, `ALLOWED_CHAT_IDS`, GCP Free Tier (`e2-micro` + `pm2`), updates, backups, and troubleshooting
- **[Architecture & Diagrams](docs/ARCHITECTURE.md)** — component diagram, matching sequence diagram, application lifecycle, SQLite ER diagram, and security notes
- **[API & Command Reference](docs/API.md)** — env vars, all Telegram commands, inline `callback_data` protocol, CSV schema, and internal module exports

## 🏗️ High-Level Architecture

```mermaid
flowchart LR
    User["Telegram User"] <-->|"Commands / CV / Buttons"| Bot["src/bot.js & src/bot/*"]
    Bot <--> DB["src/db.js (SQLite WAL)"]
    Bot --> Monitor["src/monitor.js"]
    Monitor --> Scraper["src/jobScraper.js (RSS / JSON / HTML)"]
    Monitor --> Matcher["src/matcher.js (Gemini AI)"]
    Bot -->|"CV Summary & Cover Letter"| Matcher
    Scraper --> Web["Career Pages / Feeds"]
    Matcher --> Gemini["Google Gemini API"]
```

## ✨ Key Features

- **CV Parsing (`PDF`, `DOCX`, `TXT`, `MD`)** — upload your CV directly in Telegram with AI profile summary (`pdf-parse` + `mammoth`).
- **Multi-Source Monitoring & Smart Feed Discovery** — supports RSS/Atom feeds, JSON job APIs, and public HTML career pages with SSRF protection, instant `/addurl` accessibility checks, and 1-tap swap when an RSS/Atom feed is detected.
- **Instant Link Recommendations (`/review` or paste URL)** — send any job posting URL directly in chat to get an AI match score, verdict (`Layak Apply` / `Pertimbangkan` / `Skip`), skill gaps, tailored application tips, and 1-tap Apply / Cover Letter buttons.
- **Quota-Friendly AI Matching** — keyword pre-filters before Gemini, rate-limit pacing, retry/backoff on transient `429`/`503`, priority queue for interactive actions, and clean stop on daily quota exhaustion.
- **Application Tracker** — one-tap **Mark Applied**, duplicate detection, paginated `/apps`, search, inline edit/status updates, delete confirmation, custom & auto follow-up reminders, formula-safe CSV import/export, and automatic weekly CSV backup to Telegram (`/autobackup`).
- **On-Demand Cover Letters** — tap **Draft Cover Letter** on any match notification or tracked application.
- **Hardened & Tested** — optional `ALLOWED_CHAT_IDS` allowlist, IP-pinned SSRF protection, prompt-injection delimiters, broken source error alerts, `setMyCommands` autocomplete, **0 production `npm audit` vulnerabilities**, **ESLint**, and **44 unit / integration / E2E tests**.

## 🚀 Quick Start

```bash
git clone https://github.com/filzav/job-reminder-bot.git
cd job-reminder-bot
npm install
cp .env.example .env   # Fill in TELEGRAM_BOT_TOKEN, GEMINI_API_KEY, and ALLOWED_CHAT_IDS
npm run lint
npm test
npm start
```

See **[docs/SETUP.md](docs/SETUP.md)** for full local and GCP deployment instructions.

## 📁 Project Structure

```text
job-matcher-bot/
├── docs/
│   ├── API.md                # Env vars, commands, callback protocol, module API
│   ├── ARCHITECTURE.md       # Mermaid diagrams & security/reliability notes
│   └── SETUP.md              # Local setup, GCP e2-micro deploy, backups, troubleshooting
├── src/
│   ├── index.js              # Entry point, timers, setMyCommands, graceful shutdown
│   ├── config.js             # Environment config & validation
│   ├── db.js                 # BotDatabase composer (SQLite WAL, chmod 0600)
│   ├── db/
│   │   ├── schema.js         # DDL, WAL setup, additive migrations, indexes
│   │   ├── users.js          # Users, filters, preferences, backup schedule, stats
│   │   ├── sources.js        # Job sources & seen_jobs repository
│   │   ├── applications.js   # Application CRUD, dedup, batch import, search
│   │   └── reminders.js      # Custom & auto follow-up reminder queries
│   ├── cvParser.js           # PDF / DOCX / TXT / MD extraction
│   ├── csvUtils.js           # Formula-safe RFC 4180 CSV & pipe batch parser
│   ├── htmlUtils.js          # Linear O(N) HTML stripper, entity decoder, and digest builder
│   ├── jobScraper.js         # IP-pinned SSRF-safe HTTP fetcher, RSS/JSON/HTML parser
│   ├── matcher.js            # Gemini AI client, priority queue, retry/backoff
│   ├── monitor.js            # Job scan loop, pre-filter, error alerts, reminders, backups
│   ├── bot.js                # Bot setup, allowlist middleware, notifiers, re-exports
│   └── bot/
│       ├── constants.js      # Commands, statuses, editable fields, aliases
│       ├── formatters.js     # HTML escaping, date/tz utils, message & keyboard builders
│       ├── helpers.js        # File download, safe edits, pending edit TTL, batch import
│       └── handlers/
│           ├── core.js       # CV, smart /addurl probe, filter, prefs, threshold, status, /check
│           ├── review.js     # /review & bare-URL instant AI recommendation handler
│           ├── applications.js # Application handler composer
│           └── applications/
│               ├── crud.js         # /apply, /apps, /searchapp, /app, /delapp, pagination
│               ├── editor.js       # /appstatus, /appnote, /editapp, /cancel, inline editor
│               ├── data.js         # /exportapps, /importapps, /autobackup
│               ├── reminders.js    # /remindapp, /reminders, /followupdays
│               └── coverLetter.js  # On-demand AI cover letter actions
├── test/
│   ├── bot.test.js           # Core unit & security/regression tests
│   ├── config-cv.test.js     # Config & real PDF/DOCX/MD parser tests
│   ├── scraper-matcher.test.js # Scraper SSRF/stream/fallback & matcher/CSV tests
│   ├── monitor-db.test.js    # Legacy SQLite migration & monitor integration tests
│   └── bot-e2e.test.js       # Offline E2E Telegram handler tests
├── eslint.config.js          # ESLint flat config
├── .env.example              # Environment variable template
└── package.json
```

## 📱 Essential Commands

| Command | Purpose |
|---|---|
| *(Upload PDF/DOCX/TXT)* | Upload & parse your CV |
| `/addurl <url>` | Add an RSS, JSON API, or HTML career page URL (with instant probe & feed suggestion) |
| `/review <url>` *(or paste URL)* | Get instant AI match verdict, skill gaps & tips for a single job link |
| `/filterinclude <kw1, kw2>` | Pre-filter jobs before calling Gemini |
| `/check` | Scan sources and notify matching roles immediately |
| `/apps [status]` | Browse tracked applications with pagination & status filters |
| `/apply <title> \| <company> \| <url>` | Add an application manually |
| `/remindapp <id> <YYYY-MM-DD [HH:MM]> [note]` | Schedule an interview or follow-up reminder |
| `/exportapps` | Export all tracked applications as a `.csv` backup |
| `/autobackup [on\|off]` | Check status or toggle automatic weekly CSV backups |
| `/help` | Full command list inside Telegram |

Full command and callback reference: **[docs/API.md](docs/API.md)**.
