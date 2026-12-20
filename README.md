# 🤖 Job Matcher Telegram Bot

An automated Telegram bot that monitors your chosen career pages, job boards, RSS feeds, or JSON job APIs, compares every new job posting against your CV/resume using **Gemini AI**, sends instant notifications when matches are found, and lets you track your entire job application pipeline right inside Telegram.

## ✨ Features

- **CV Parsing (`PDF`, `DOCX`, `TXT`)** — Upload your CV directly to Telegram for automatic extraction and AI profile summary.
- **Multi-Source Job Monitoring** — Supports RSS/Atom feeds, JSON job APIs, and public HTML career pages (via Cheerio + Gemini AI).
- **Keyword Pre-Filter & AI Preferences** — Filter out irrelevant jobs before spending Gemini quota, and customize AI scoring with location/visa/remote preferences.
- **Rate-Limit Pacing & Retry** — Serialized Gemini queue with configurable delay, automatic retry/backoff on transient `429`/`503`, and clean stop on daily quota exhaustion.
- **Broken Source Alerts** — Notifies you once if a source fails 3 times in a row (and resets automatically when it recovers).
- **Job Application Tracker** — One-tap **Mark Applied** button on match notifications, duplicate detection (by `jobKey`, normalized URL, or company + title), paginated `/apps`, search, inline field/status editing, delete confirmation, and CSV import/export.
- **On-Demand Cover Letter Drafts** — Tap **Draft Cover Letter** on any matched job or tracked application to generate a tailored draft using Gemini AI.
- **Follow-up & Interview Reminders** — Custom date/time reminders (WIB) and automatic follow-up nudges for `applied` roles.
- **Telegram Command Autocomplete** — Automatically registers commands via `setMyCommands` on startup.

## 🚀 Setup & Running

### 1. Prerequisites
- **Node.js v22+** (uses built-in `node:sqlite`, no native compilation required)
- **Telegram Bot Token** — create a free bot via [@BotFather](https://t.me/BotFather) (`/newbot`)
- **Gemini API Key** — get one at [Google AI Studio](https://aistudio.google.com/apikey)

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure `.env`
Copy `.env.example` to `.env` and fill in your credentials:
```bash
cp .env.example .env
```
Edit `.env`:
```env
TELEGRAM_BOT_TOKEN=123456:ABC-DEF...
GEMINI_API_KEY=AIzaSy...
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_MIN_DELAY_MS=4500
GEMINI_MAX_RETRIES=2
CHECK_INTERVAL_MINUTES=30
DEFAULT_MATCH_THRESHOLD=70
ALLOWED_CHAT_IDS=123456789
TIMEZONE_OFFSET_HOURS=7
MAX_FETCH_BYTES=3145728
```

### 4. Start the Bot
```bash
npm start
```

### 5. Run Tests
```bash
npm test
```

## 📱 Telegram Commands

| Command | Description |
|---|---|
| *(Upload PDF/DOCX/TXT)* | Upload and extract text from your CV automatically |
| *(Upload `.csv` file)* | Batch import job applications from CSV |
| `/setcv <text>` | Save your CV from plain text |
| `/cv` | View your current CV status and AI-generated profile summary |
| `/addurl <url>` | Add a career page, job board, RSS feed, or JSON API URL |
| `/listurl` | List all monitored job source URLs |
| `/delurl <id>` | Remove a job source by its ID |
| `/check` | Scan and match jobs immediately |
| `/threshold <0-100>` | Set the minimum match score for notifications (default `70`) |
| `/filters` | View active keyword filters, AI preferences, and follow-up interval |
| `/filterinclude <kw1, kw2>` | Require at least one keyword before calling Gemini (`-` to clear) |
| `/filterexclude <kw1, kw2>` | Ignore jobs whose title contains any excluded keyword (`-` to clear) |
| `/prefs <text>` | Set location/visa/remote/seniority preferences for AI scoring (`-` to clear) |
| `/status` | View bot status and statistics |
| `/resetseen` | Clear seen job history so all jobs are re-evaluated on the next check |
| `/apply <title> \| <company> \| <url>` | Track a job application manually (or tap **Mark Applied** on any match notification) |
| `/apps [status]` | List saved applications with pagination and optional status filter |
| `/searchapp <query>` | Search saved applications by title, company, location, URL, or notes |
| `/app <id>` | View application details, update status/fields, or draft a cover letter |
| `/appstatus <id> <status> [notes]` | Update application status (`applied`, `screening`, `test`, `interview`, `offer`, `rejected`, `withdrawn`) |
| `/editapp <id> <field> <value>` | Edit any field (`title`, `company`, `location`, `url`, `notes`, `score`, `status`); use `-` to clear optional fields |
| `/appnote <id> <notes>` | Add or update notes on an application |
| `/remindapp <id> <YYYY-MM-DD [HH:MM]> [note]` | Set a custom reminder in WIB (`-` to clear) |
| `/reminders` | List upcoming custom reminders |
| `/followupdays <days>` | Set days before auto follow-up reminder for `applied` status (`0` to disable) |
| `/importapps` | Batch import applications via multi-line pipe text or `.csv` upload |
| `/exportapps` | Export all tracked applications as a `.csv` file |
| `/delapp <id>` | Delete a tracked application |

## 💡 Supported URL Types
- **RSS / Atom Feeds**: e.g. `https://weworkremotely.com/remote-jobs.rss`, `https://euremotejobs.com/feed`
- **JSON Job APIs**: e.g. `https://remotive.com/api/remote-jobs`, `https://www.arbeitnow.com/api/job-board-api`
- **HTML Career Pages**: Any public career page or job board that allows standard HTTP requests (extracted automatically via Cheerio + Gemini AI).
