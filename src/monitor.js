import {
  buildJobKey,
  fetchJobDetailText,
  normalizeUrlForCompare,
  scrapeJobsFromSource,
} from './jobScraper.js';
import { GeminiQuotaExhaustedError } from './matcher.js';

const runningUsers = new Set();
const SOURCE_ERROR_ALERT_THRESHOLD = 3;
let reminderCheckRunning = false;
let backupCheckRunning = false;

function parseKeywordList(csv) {
  return String(csv || '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

export function matchesKeywordFilters(job, includeCsv = '', excludeCsv = '') {
  const includeList = parseKeywordList(includeCsv);
  const excludeList = parseKeywordList(excludeCsv);

  const titleText = String(job?.title || '').toLowerCase();
  const combinedText = `${titleText} ${String(job?.description || '').toLowerCase()} ${String(job?.location || '').toLowerCase()}`;

  // Check exclude keywords against title to avoid false rejections from descriptions
  // (e.g. "work with designers and sales team")
  if (excludeList.length > 0 && excludeList.some((kw) => titleText.includes(kw))) {
    return { allowed: false, reason: 'excluded' };
  }

  if (includeList.length > 0 && !includeList.some((kw) => combinedText.includes(kw))) {
    return { allowed: false, reason: 'missing_include' };
  }

  return { allowed: true, reason: null };
}

export async function checkUserJobs(
  chatId,
  {
    db,
    matcher,
    notify,
    notifySourceError = null,
    maxJobsPerSource = 15,
    maxFetchBytes,
    scraper = scrapeJobsFromSource,
    detailFetcher = fetchJobDetailText,
  }
) {
  const id = String(chatId);
  if (runningUsers.has(id)) {
    return { skipped: true, reason: 'already_running' };
  }

  const user = db.getUser(id);
  if (!user || !user.cv_text) {
    return { skipped: true, reason: 'no_cv' };
  }

  const sources = db.listJobSources(id);
  if (sources.length === 0) {
    return { skipped: true, reason: 'no_sources' };
  }

  runningUsers.add(id);
  const summary = {
    skipped: false,
    sourcesChecked: 0,
    sourceErrors: [],
    notifyErrors: [],
    newJobsEvaluated: 0,
    filteredOutCount: 0,
    matchesFound: 0,
    quotaExhausted: false,
  };

  try {
    outer: for (const source of sources) {
      summary.sourcesChecked += 1;
      let scraped;
      try {
        scraped = await scraper(source.url, {
          maxJobs: maxJobsPerSource,
          ...(maxFetchBytes ? { maxBytes: maxFetchBytes } : {}),
          extractJobsWithAi: (digest, url, max) =>
            matcher.extractJobsFromPage(digest, url, max),
        });
        db.updateSourceStatus(source.id, {
          sourceType: scraped.sourceType,
          error: null,
        });
      } catch (err) {
        if (err instanceof GeminiQuotaExhaustedError) {
          summary.quotaExhausted = true;
          summary.sourceErrors.push({ url: 'Gemini API', error: err.message });
          break outer;
        }
        const message = err?.message || String(err);
        const updatedSource = db.updateSourceStatus(source.id, { error: message });
        summary.sourceErrors.push({ url: source.url, error: message });

        if (
          typeof notifySourceError === 'function' &&
          updatedSource &&
          updatedSource.consecutive_errors >= SOURCE_ERROR_ALERT_THRESHOLD &&
          !updatedSource.error_alerted
        ) {
          try {
            await notifySourceError(id, updatedSource, message);
            db.markSourceErrorAlerted(source.id);
          } catch (alertErr) {
            console.error('[Monitor] Gagal kirim alert sumber error:', alertErr.message);
          }
        }
        continue;
      }

      const finalUrl = scraped.finalUrl || source.url;
      const normalizedSourceUrl = normalizeUrlForCompare(source.url);
      const normalizedFinalUrl = normalizeUrlForCompare(finalUrl);
      let evaluatedForSource = 0;

      for (const job of scraped.jobs || []) {
        if (evaluatedForSource >= maxJobsPerSource) {
          break;
        }

        const jobKey = buildJobKey(source.url, job, finalUrl);
        if (db.isJobSeen(id, jobKey)) {
          continue;
        }

        // Pre-filter before fetching details or spending Gemini quota
        const filterCheck = matchesKeywordFilters(
          job,
          user.include_keywords,
          user.exclude_keywords
        );
        if (!filterCheck.allowed) {
          summary.filteredOutCount += 1;
          db.markJobSeen(id, {
            sourceId: source.id,
            jobKey,
            title: job.title,
            company: job.company,
            url: job.url,
            matchScore: null,
            notified: false,
          });
          continue;
        }

        const enrichedJob = { ...job };
        const normalizedJobUrl = normalizeUrlForCompare(enrichedJob.url);
        const hasOwnDetailUrl =
          Boolean(normalizedJobUrl) &&
          normalizedJobUrl !== normalizedSourceUrl &&
          normalizedJobUrl !== normalizedFinalUrl;

        if ((!enrichedJob.description || enrichedJob.description.length < 180) && hasOwnDetailUrl) {
          const detailText = await detailFetcher(enrichedJob.url, 6_000, maxFetchBytes);
          if (detailText && detailText.length > (enrichedJob.description || '').length) {
            enrichedJob.description = detailText;
          }
        }

        let evaluation;
        try {
          evaluation = await matcher.evaluateMatch(
            user.cv_text,
            enrichedJob,
            user.match_threshold,
            user.preferences || ''
          );
        } catch (err) {
          if (err instanceof GeminiQuotaExhaustedError) {
            summary.quotaExhausted = true;
            summary.sourceErrors.push({ url: 'Gemini API', error: err.message });
            break outer;
          }
          console.error(`[Monitor] Gagal evaluasi job "${enrichedJob.title}":`, err.message);
          continue;
        }

        evaluatedForSource += 1;
        summary.newJobsEvaluated += 1;

        if (evaluation.isMatch) {
          try {
            await notify(id, enrichedJob, evaluation, source, jobKey);
          } catch (err) {
            const message = err?.message || String(err);
            console.error(`[Monitor] Gagal mengirim notif job "${enrichedJob.title}":`, message);
            summary.notifyErrors.push({ title: enrichedJob.title, error: message });
            // Do not mark as seen so delivery can be retried on the next check
            continue;
          }
          summary.matchesFound += 1;
        }

        db.markJobSeen(id, {
          sourceId: source.id,
          jobKey,
          title: enrichedJob.title,
          company: enrichedJob.company,
          url: enrichedJob.url,
          matchScore: evaluation.score,
          notified: evaluation.isMatch,
        });
      }
    }
  } finally {
    runningUsers.delete(id);
  }

  return summary;
}

export async function runScheduledCheckAllUsers({
  db,
  matcher,
  notify,
  notifySourceError = null,
  maxJobsPerSource,
  maxFetchBytes,
  scraper,
}) {
  const users = db.getAllActiveUsers();
  const results = [];
  for (const user of users) {
    const res = await checkUserJobs(user.chat_id, {
      db,
      matcher,
      notify,
      notifySourceError,
      maxJobsPerSource,
      maxFetchBytes,
      ...(scraper ? { scraper } : {}),
    });
    results.push({ chatId: user.chat_id, ...res });
    if (res.quotaExhausted) {
      console.warn('[Scheduler] Kuota harian Gemini habis, menghentikan siklus untuk user tersisa.');
      break;
    }
  }
  return results;
}

export async function checkDueReminders({
  db,
  notifyReminder,
  nowIso = new Date().toISOString(),
}) {
  if (reminderCheckRunning) {
    return { skipped: true, customSent: 0, followupSent: 0, errors: 0 };
  }
  reminderCheckRunning = true;
  const result = { customSent: 0, followupSent: 0, errors: 0 };

  try {
    for (const app of db.getDueCustomReminders(nowIso)) {
      try {
        await notifyReminder(app.chat_id, app, 'custom');
        db.markReminderSent(app.id);
        result.customSent += 1;
      } catch (err) {
        result.errors += 1;
        console.error(`[Reminder] Gagal kirim reminder lamaran #${app.id}:`, err.message);
      }
    }

    for (const app of db.getDueFollowupApplications(nowIso)) {
      try {
        await notifyReminder(app.chat_id, app, 'followup');
        db.markFollowupReminded(app.id, nowIso);
        result.followupSent += 1;
      } catch (err) {
        result.errors += 1;
        console.error(`[Reminder] Gagal kirim follow-up lamaran #${app.id}:`, err.message);
      }
    }
  } finally {
    reminderCheckRunning = false;
  }

  return result;
}

export async function checkDueBackups({
  db,
  sendBackup,
  backupDays = 7,
  nowIso = new Date().toISOString(),
}) {
  if (backupDays <= 0) {
    return { skipped: true, reason: 'disabled', sent: 0, errors: 0 };
  }
  if (backupCheckRunning) {
    return { skipped: true, reason: 'already_running', sent: 0, errors: 0 };
  }
  backupCheckRunning = true;
  const result = { sent: 0, errors: 0 };

  try {
    for (const user of db.getUsersDueWeeklyBackup(backupDays, nowIso)) {
      try {
        const apps = db.listApplications(user.chat_id, null, 10_000, 0);
        if (apps.length === 0) continue;
        await sendBackup(user.chat_id, apps, nowIso);
        db.markUserBackupSent(user.chat_id, nowIso);
        result.sent += 1;
      } catch (err) {
        result.errors += 1;
        console.error(`[Backup] Gagal kirim auto-backup ke chat_id=${user.chat_id}:`, err.message);
      }
    }
  } finally {
    backupCheckRunning = false;
  }

  return result;
}
