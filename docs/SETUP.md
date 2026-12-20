# 🛠️ Setup & Deployment Guide

Step-by-step instructions to run **Job Matcher Telegram Bot** locally and deploy it 24/7 on **Google Cloud Platform (GCP Free Tier)**.

## 1. Prerequisites

- **Node.js v22+** (required for built-in `node:sqlite`)
- **Telegram Bot Token** — message [@BotFather](https://t.me/BotFather), send `/newbot`, and save the token
- **Gemini API Key** — create one at [Google AI Studio](https://aistudio.google.com/apikey)

## 2. Local Setup

```bash
git clone https://github.com/filzav/job-reminder-bot.git
cd job-reminder-bot
npm install
cp .env.example .env
```

Edit `.env` with your credentials:
```env
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
GEMINI_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_MIN_DELAY_MS=4500
GEMINI_MAX_RETRIES=2
CHECK_INTERVAL_MINUTES=30
DEFAULT_MATCH_THRESHOLD=70
MAX_JOBS_PER_SOURCE=15
TIMEZONE_OFFSET_HOURS=7
AUTO_BACKUP_DAYS=7
MAX_FETCH_BYTES=3145728
ALLOWED_CHAT_IDS=
```

Verify everything works:
```bash
npm run lint
npm test
npm start
```

### Locking Down `ALLOWED_CHAT_IDS`
Once you have sent `/start` to your bot at least once, inspect your `chat_id`:
```bash
node -e "import('./src/db.js').then(m => { const d = new m.BotDatabase('./data/bot.db'); console.log(d.db.prepare('SELECT chat_id FROM users').all()); d.close(); })"
```
Put that ID into `.env` (`ALLOWED_CHAT_IDS=123456789`) and restart the bot so no one else can consume your Gemini quota.

---

## 3. Deploy to GCP Compute Engine (Free Tier `e2-micro`)

A small always-on VM fits long-polling Telegram bots + SQLite + timers much better than serverless scale-to-zero platforms.

### A. Create the VM
In [Google Cloud Console → Compute Engine → VM Instances](https://console.cloud.google.com/compute/instances):
- **Name:** `job-matcher-bot`
- **Region:** `us-central1`, `us-west1`, or `us-east1` *(Free Tier regions)*
- **Machine type:** `e2-micro` (2 vCPU, 1 GB RAM)
- **Boot disk:** Ubuntu 24.04 LTS, **Standard persistent disk**, up to **30 GB**

### B. Install Node.js 22, Clone, and Start with PM2
Open **SSH** on the VM and run:
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git

git clone https://github.com/filzav/job-reminder-bot.git
cd job-reminder-bot
npm install --omit=dev
cp .env.example .env
nano .env
```

Install `pm2` and persist across reboots:
```bash
sudo npm install -g pm2
pm2 start src/index.js --name job-matcher-bot
pm2 save
pm2 startup
```
*(Run the `sudo env PATH=...` command printed by `pm2 startup`.)*

### C. Updating an Existing GCP Deployment
```bash
cd ~/job-reminder-bot
git pull origin main
npm install --omit=dev
npm test
pm2 restart job-matcher-bot --update-env
pm2 logs job-matcher-bot --lines 30
```

> **Note:** Your `.env` and `data/bot.db` are git-ignored and untouched by `git pull`. SQLite schema migrations run automatically on startup.

### D. Saving Git Credentials on Ubuntu (Private Repos)
- **Recommended (SSH Deploy Key):** `ssh-keygen -t ed25519`, add `~/.ssh/id_ed25519.pub` to GitHub → Settings → SSH / Deploy Keys, then run:
  ```bash
  git remote set-url origin git@github.com:filzav/job-reminder-bot.git
  ```
- **Quick (PAT credential store):**
  ```bash
  git config --global credential.helper store
  git pull origin main
  chmod 600 ~/.git-credentials
  ```

---

## 4. Recommended Free-Tier Settings (Save Gemini Quota)

```env
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_MIN_DELAY_MS=4500
GEMINI_MAX_RETRIES=2
MAX_JOBS_PER_SOURCE=5
CHECK_INTERVAL_MINUTES=60
```

Also set keyword pre-filters inside Telegram so irrelevant jobs are skipped before calling Gemini:
```text
/filterinclude qa, sdet, test, automation, quality
/filterexclude intern, sales, designer, marketing
```

Prefer **RSS/JSON feeds** (e.g. `https://euremotejobs.com/feed`, `https://weworkremotely.com/remote-jobs.rss`, `https://remotive.com/api/remote-jobs`) over plain HTML pages — each RSS/JSON feed saves 1 Gemini extraction call per cycle.

---

## 5. Backup & Restore

- **Automatic weekly CSV backup:** By default, the bot sends a CSV backup of your tracked applications to Telegram every 7 days (`AUTO_BACKUP_DAYS=7`, hourly check + startup check) whenever you have at least 1 application. Toggle per chat with `/autobackup on` or `/autobackup off`, or disable globally with `AUTO_BACKUP_DAYS=0`.
- **Manual export & restore:** run `/exportapps` to receive a timestamped `.csv` backup. To restore or migrate, send that `.csv` file back to the bot chat (duplicates are skipped automatically and original timestamps are preserved).
- **Database file backup (VM):** `data/bot.db` runs in WAL mode, so either stop the bot briefly before copying `data/bot.db` (plus `-wal`/`-shm` if present) or use SQLite's online backup API.

---

## 6. Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| `429 You exceeded your current quota` (Gemini) | Free-tier RPM/RPD limit hit. Lower `MAX_JOBS_PER_SOURCE`, raise `CHECK_INTERVAL_MINUTES`, configure `/filterinclude`, and check usage at [Google AI Studio Rate Limits](https://aistudio.google.com/rate-limit). |
| `503 UNAVAILABLE` (Gemini) | Temporary demand spike. Bot auto-retries up to `GEMINI_MAX_RETRIES` times. |
| `404` model not found | Update `GEMINI_MODEL=gemini-3.5-flash-lite` in `.env` and restart. |
| LinkedIn `HTTP 429` / site `HTTP 520` | Site blocks automated datacenter HTTP clients (Cloudflare/anti-bot). Remove with `/delurl <id>` or switch to an RSS/API feed URL (e.g. `https://euremotejobs.com/feed`). |
| Changing `DEFAULT_MATCH_THRESHOLD` didn't affect your Telegram account | `.env` only applies to **new** users. Update existing accounts directly with `/threshold 80` in Telegram. |
| `Process or Namespace job-matcher-bot not found` in PM2 | Process wasn't saved under the current user or VM rebooted before `pm2 save`. Run `cd ~/job-reminder-bot && pm2 start src/index.js --name job-matcher-bot --update-env && pm2 save`. |
| Never run bot on laptop & GCP simultaneously | Telegram only allows one active `getUpdates` long-polling connection per bot token. |
