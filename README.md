# 🤖 Job Matcher Telegram Bot

An automated Telegram bot that monitors your chosen career pages, job boards, RSS feeds, or JSON job APIs, compares every new job posting against your CV/resume using **Gemini AI**, and sends you an instant Telegram notification whenever a match is found.

## ✨ How It Works

1. **Upload Your CV** — Send your CV/resume (`PDF`, `DOCX`, or `TXT`) directly to the Telegram bot (or use `/setcv`).
2. **Add Job Sources** — Register career page URLs, job boards, RSS/Atom feeds, or JSON job APIs using `/addurl <url>`.
3. **Auto-Search & Compare** — The bot periodically (every 30 minutes by default, or manually via `/check`) fetches the latest job listings, deduplicates previously seen jobs, and evaluates each new job against your CV using Gemini AI.
4. **Instant Notification** — If the match score meets or exceeds your threshold (default `70/100`), the bot immediately notifies you with the match score, summary, matching points, skill gaps, and a direct link to the job posting.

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
| `/setcv <text>` | Save your CV from plain text |
| `/cv` | View your current CV status and AI-generated profile summary |
| `/addurl <url>` | Add a career page, job board, RSS feed, or JSON API URL |
| `/listurl` | List all monitored job source URLs |
| `/delurl <id>` | Remove a job source by its ID |
| `/check` | Scan and match jobs immediately |
| `/threshold <0-100>` | Set the minimum match score for notifications (default `70`) |
| `/status` | View bot status and statistics |
| `/resetseen` | Clear seen job history so all jobs are re-evaluated on the next check |
| `/apply <title> \| <company> \| <url>` | Track a job application manually (or tap **Mark Applied** on any match notification) |
| `/apps [status]` | List saved applications (optionally filter by status) |
| `/app <id>` | View application details and update status/fields via inline buttons |
| `/appstatus <id> <status> [notes]` | Update application status (`applied`, `screening`, `test`, `interview`, `offer`, `rejected`, `withdrawn`) |
| `/editapp <id> <field> <value>` | Edit any field (`title`, `company`, `location`, `url`, `notes`, `score`, `status`); use `-` to clear optional fields |
| `/appnote <id> <notes>` | Add or update notes on an application |
| `/delapp <id>` | Delete a tracked application |

## 💡 Supported URL Types
- **RSS / Atom Feeds**: e.g. `https://weworkremotely.com/remote-jobs.rss`
- **JSON Job APIs**: e.g. `https://remotive.com/api/remote-jobs`, `https://www.arbeitnow.com/api/job-board-api`
- **HTML Career Pages**: Any public career page or job board that allows standard HTTP requests (extracted automatically via Cheerio + Gemini AI).
