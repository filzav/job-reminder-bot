# 📘 API & Command Reference

Complete reference for environment variables, Telegram commands, inline callback payloads, supported job feed formats, and internal module exports.

## 1. Environment Variables (`.env`)

| Variable | Required | Default | Description |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Yes | — | Bot token from [@BotFather](https://t.me/BotFather). |
| `GEMINI_API_KEY` | Yes | — | API key from [Google AI Studio](https://aistudio.google.com/apikey). |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Gemini model ID used for extraction, matching, summaries, and cover letters. |
| `GEMINI_MIN_DELAY_MS` | No | `4500` | Minimum delay (ms) between consecutive Gemini calls (`0` allowed). |
| `GEMINI_MAX_RETRIES` | No | `2` | Retries for transient `429` / `503` Gemini errors (`0` allowed). |
| `CHECK_INTERVAL_MINUTES` | No | `30` | Auto-scan interval in minutes (`1–10080`, max 7 days to prevent 32-bit timer overflow). |
| `DEFAULT_MATCH_THRESHOLD` | No | `70` | Default score (`0–100`) assigned to newly created users (`0` allowed). Existing users update via `/threshold`. |
| `DB_PATH` | No | `./data/bot.db` | SQLite database file path (or `:memory:` for tests). |
| `MAX_JOBS_PER_SOURCE` | No | `15` | Max unseen jobs evaluated per source per cycle (minimum `1`). |
| `MAX_FETCH_BYTES` | No | `3145728` | Max bytes read per scraped HTTP response (minimum `65536` = 64 KB). |
| `TIMEZONE_OFFSET_HOURS` | No | `7` | Offset (`-12` to `14`) used to parse & display reminder and backup dates (`7` = WIB, `8` = WITA, `9` = WIT). |
| `AUTO_BACKUP_DAYS` | No | `7` | Interval in days (`0–90`) for automatic CSV backup delivery to Telegram (`0` disables globally). |
| `ALLOWED_CHAT_IDS` | No | *(empty)* | Comma-separated Telegram chat IDs allowed to use the bot. Strongly recommended in production. |

---

## 2. Telegram Commands

### CV & Profile
| Command / Action | Description |
|---|---|
| *(Upload PDF, DOCX, TXT, MD)* | Extracts CV text (max 10 MB, 25,000 chars) and generates an AI summary. |
| `/setcv <text>` | Saves plain-text CV (minimum 30 characters). |
| `/cv` | Displays CV metadata and AI-generated summary. |

### Job Sources & Scanning
| Command | Description |
|---|---|
| `/addurl <url>` | Adds a public `http(s)` RSS, JSON API, or HTML career page URL (SSRF-checked & deduplicated), probes accessibility immediately, and offers a 1-tap swap if an RSS/Atom feed is discovered. |
| `/review <url \| teks JD>` *(or paste a bare URL)* | Scrapes a single job link (including Schema.org `JobPosting` JSON-LD) or evaluates pasted JD text (`/review [url]\n<JD text>`) against your CV & `/prefs`, returning a score, verdict (`Layak Apply` / `Pertimbangkan` / `Skip`), skill gaps, application tips, and quick Apply / Cover Letter buttons. |
| `/listurl` | Lists monitored URLs, IDs, source type, and last error. |
| `/delurl <id>` | Deletes a source (strict integer ID) and cascades its `seen_jobs`. |
| `/check` | Immediately scans all registered sources for unseen matching jobs. |
| `/threshold <0-100>` | Sets the minimum match score for notifications (strict integer). |
| `/filters` | Displays active include/exclude keywords, AI preferences, follow-up interval, and auto-backup status. |
| `/filterinclude <kw1, kw2>` | Comma-separated keywords; at least one must match title/description/location (`-` clears). |
| `/filterexclude <kw1, kw2>` | Comma-separated keywords ignored when present in job title (`-` clears). |
| `/prefs <text>` | Free-text preferences (visa sponsorship, location, remote, seniority) passed to Gemini (`-` clears). |
| `/status` | Shows CV status, source count, threshold, schedule, seen/matched/application counts. |
| `/resetseen` | Deletes `seen_jobs` for your chat so all jobs are re-evaluated next scan. |

### Application Tracker & Reminders
| Command / Action | Description |
|---|---|
| *(Upload `.csv` file)* | Batch imports applications from CSV (with or without `/importapps` caption). |
| `/apply <title> \| <company> \| <url>` | Adds an application manually (deduplicated by `jobKey`, normalized URL, or company + title). |
| `/apps [status]` | Lists applications (10/page) with inline `#ID` buttons and pagination. |
| `/searchapp <query>` | Case-insensitive search across title, company, location, notes, and URL (`LIKE` wildcards escaped). |
| `/app <id>` | Opens detail card with status, edit, cover letter, and delete buttons. |
| `/appstatus <id> <status> [notes]` | Updates status (and optional note). Aliases supported (e.g. `hr`, `wawancara`, `ditolak`, `batal`). |
| `/editapp <id> <field> <value>` | Updates `title`, `company`, `location`, `url`, `notes`, `score`, or `status` (`-` clears optional fields). |
| `/appnote <id> <notes>` | Updates application notes. |
| `/cancel` | Cancels an active interactive inline field edit session (sessions auto-expire after 15 min). |
| `/remindapp <id> <YYYY-MM-DD [HH:MM]> [note]` | Schedules a custom reminder in your configured timezone (`-` clears). |
| `/reminders` | Lists upcoming unsent custom reminders and active auto follow-up setting. |
| `/followupdays <0-90>` | Days before auto follow-up reminder for `applied` status (`0` disables, default `7`). |
| `/importapps` | Shows instructions or imports multi-line `Title \| Company \| Location \| URL \| Status \| Notes`. |
| `/exportapps` | Sends a formula-safe UTF-8 BOM `.csv` backup of all tracked applications. |
| `/autobackup [on\|off]` | Shows status or toggles automatic weekly CSV backups to Telegram. |
| `/delapp <id>` | Prompts inline confirmation before deleting an application. |

### Status & Edit Field Aliases
- **Statuses:** `applied` (`apply`, `melamar`), `screening` (`hr`, `review`), `test` (`assessment`, `technical`, `takehome`), `interview` (`intv`, `wawancara`), `offer` (`offering`, `accepted`), `rejected` (`reject`, `ditolak`, `failed`), `withdrawn` (`withdraw`, `batal`, `mundur`, `cancel`).
- **Edit fields:** `title` (`judul`, `posisi`, `role`, `name`, `nama`, `rename`), `company` (`perusahaan`, `pt`), `location` (`lokasi`, `loc`), `url` (`link`), `notes` (`note`, `catatan`), `matchScore` (`score`, `skor`), `status`.

---

## 3. Inline `callback_data` Protocol

All payloads stay within Telegram's 64-byte `callback_data` limit.

| Pattern | Trigger | Behavior |
|---|---|---|
| `apply:<jobKey>` | Notification button | Saves job from `seen_jobs` as `applied`; updates row to `Kelola (#id)` + keeps `Cover Letter`. |
| `cljob:<jobKey>` | Notification button | Drafts a tailored cover letter via priority Gemini queue for a matched job. |
| `clapp:<appId>` | Application card | Drafts a tailored cover letter for a tracked application. |
| `appview:<appId>` | Quick `#id` / reminder | Sends application detail card. |
| `appst:<appId>:<status>` | Status grid button | Updates application status and refreshes the card in place. |
| `appedit:<appId>` | `Edit Data` button | Opens field picker keyboard. |
| `apppick:<appId>:<field>` | Field picker button | Starts a 15-minute interactive reply session to edit that field. |
| `appback:<appId>` | `Kembali` / `Batal` | Clears pending edit and restores the application detail card. |
| `appspage:<status\|all>:<page>` | Pagination buttons | Edits `/apps` message to show the requested page. |
| `appdel:<appId>` | `Hapus` button | Displays delete confirmation prompt. |
| `appdelconfirm:<appId>` | `Ya, Hapus` button | Deletes the application and clears any pending edit. |
| `swapfeed:<sourceId>` | `/addurl` feed recommendation | Replaces the newly added HTML source with the discovered RSS/Atom feed URL (SSRF-revalidated, 30-min TTL). |
| `nav:check` | Main menu button | Runs the `/check` job scan flow. |
| `nav:sources` | Main menu button | Displays monitored URLs with health badges (`🟢`/`🟡`/`🔴`/`⚪`). |
| `nav:filters` | Main menu button | Displays active keyword filters, AI preferences, and follow-up setting. |
| `nav:status` | Main menu button | Displays the bot status dashboard and application funnel summary. |
| `nav:reminders` | Main menu button | Lists upcoming reminders and active follow-up interval. |

---

## 4. Supported External Job Source Formats

1. **RSS / Atom Feeds** (`rss-parser`) — detected by content-type or XML root (`<rss>`, `<feed>`, `<?xml`), excluding HTML/XHTML docs.
2. **JSON Job APIs** — supports root arrays or object wrappers (`jobs`, `data`, `results`, `postings`, `positions`, `items`, `openings`). Handles nested `{ name }` objects for `company`/`location`.
3. **HTML Career Pages** (`htmlUtils.js` + Gemini) — single-pass linear `O(N)` HTML stripper/digest builder (no DOM tree), preserves inline `http(s)` links, and extracts structured listings via Gemini JSON schema.

---

## 5. CSV Schema (`/exportapps` & CSV Import)

Columns exported (UTF-8 BOM, RFC 4180, formula-injection neutralized):
```text
id,title,company,location,url,match_score,status,notes,applied_at,updated_at
```
When importing a `.csv` file:
- Header names are matched case-insensitively with English/Indonesian aliases (`posisi`, `perusahaan`, `lokasi`, `link`, `catatan`, `skor`, `tanggal_apply`, `terakhir_update`).
- Headerless CSV falls back to positional columns: `title, company, location, url, status, notes`.
- Original `applied_at` and `updated_at` timestamps are preserved if valid ISO/date strings.

---

## 6. Internal Module Exports

| Module | Key Exports |
|---|---|
| `src/config.js` | `config`, `validateConfig()` |
| `src/db.js` | `BotDatabase` composer (re-assembles `src/db/{schema,users,sources,applications,reminders}.js`) |
| `src/db/*` | `schema.js` (DDL, WAL, migrations, indexes), `users.js` (profile, prefs, backup schedule, stats), `sources.js` (sources & `seen_jobs`), `applications.js` (CRUD, dedup, batch, search), `reminders.js` (custom & follow-up reminders) |
| `src/cvParser.js` | `parseCvBuffer(buffer, filename, mimeType)`, `normalizeText(text)` |
| `src/csvUtils.js` | `serializeApplicationsCsv(apps)`, `parseCsvRecords(csvText)`, `parseBatchPipeLines(text)` |
| `src/htmlUtils.js` | `stripHtml(html)`, `buildHtmlDigest(html, baseUrl, resolveHttpUrl, maxChars)`, `extractFeedLinks(html, baseUrl, resolveHttpUrl)`, `extractJsonLdJobPosting(html)` |
| `src/jobScraper.js` | `scrapeJobsFromSource(url, opts)`, `fetchSingleJobPage(url, opts)`, `probeJobSource(url, opts)`, `fetchJobDetailText(url, maxChars, maxBytes)`, `assertSafePublicUrl(url, opts)`, `pinnedHttpRequest(url, ip, family, opts)`, `isBlockedIp(ip)`, `isBlockedHostname(host)`, `stripHtml(html)`, `resolveHttpUrl`, `normalizeUrlForCompare`, `buildJobKey`, `extractHtmlDigest`, `parseJsonJobs` |
| `src/matcher.js` | `JobMatcher` (`summarizeCv`, `extractJobsFromPage`, `evaluateMatch`, `reviewJobLink`, `draftCoverLetter`), `GeminiQuotaExhaustedError`, `parseRetryDelayMs(err)` |
| `src/monitor.js` | `checkUserJobs(chatId, deps)`, `runScheduledCheckAllUsers(deps)`, `checkDueReminders(deps)`, `checkDueBackups(deps)`, `matchesKeywordFilters(job, inc, exc)` |
| `src/bot.js` | `createTelegramBot({ token, db, matcher, config })` (`notifyUser`, `notifySourceError`, `notifyReminder`, `sendWeeklyBackup`), plus re-exports of `BOT_COMMANDS`, `APPLICATION_STATUSES`, `EDITABLE_FIELDS`, `normalizeApplicationStatus`, `normalizeApplicationEditField`, `parseReminderDateTime`, `formatMatchNotification`, `formatApplicationDetail`, `formatApplicationList` |
| `src/bot/*` | `constants.js`, `formatters.js`, `helpers.js`, `handlers/core.js`, `handlers/review.js`, `handlers/applications.js`, `handlers/applications/{crud,editor,data,reminders,coverLetter}.js` |
