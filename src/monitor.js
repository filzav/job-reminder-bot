import {
  buildJobKey,
  fetchJobDetailText,
  normalizeUrlForCompare,
  scrapeJobsFromSource,
} from './jobScraper.js';
import { GeminiQuotaExhaustedError } from './matcher.js';

const runningUsers = new Set();

export async function checkUserJobs(
  chatId,
  {
    db,
    matcher,
    notify,
    maxJobsPerSource = 15,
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
        db.updateSourceStatus(source.id, { error: message });
        summary.sourceErrors.push({ url: source.url, error: message });
        continue;
      }

      const finalUrl = scraped.finalUrl || source.url;
      const normalizedSourceUrl = normalizeUrlForCompare(source.url);
      const normalizedFinalUrl = normalizeUrlForCompare(finalUrl);

      for (const job of scraped.jobs || []) {
        const jobKey = buildJobKey(source.url, job, finalUrl);
        if (db.isJobSeen(id, jobKey)) {
          continue;
        }

        let enrichedJob = { ...job };
        const normalizedJobUrl = normalizeUrlForCompare(enrichedJob.url);
        const hasOwnDetailUrl =
          Boolean(normalizedJobUrl) &&
          normalizedJobUrl !== normalizedSourceUrl &&
          normalizedJobUrl !== normalizedFinalUrl;

        if ((!enrichedJob.description || enrichedJob.description.length < 180) && hasOwnDetailUrl) {
          const detailText = await detailFetcher(enrichedJob.url);
          if (detailText && detailText.length > (enrichedJob.description || '').length) {
            enrichedJob.description = detailText;
          }
        }

        let evaluation;
        try {
          evaluation = await matcher.evaluateMatch(
            user.cv_text,
            enrichedJob,
            user.match_threshold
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

export async function runScheduledCheckAllUsers({ db, matcher, notify, maxJobsPerSource }) {
  const users = db.getAllActiveUsers();
  const results = [];
  for (const user of users) {
    const res = await checkUserJobs(user.chat_id, {
      db,
      matcher,
      notify,
      maxJobsPerSource,
    });
    results.push({ chatId: user.chat_id, ...res });
    if (res.quotaExhausted) {
      console.warn('[Scheduler] Kuota harian Gemini habis, menghentikan siklus untuk user tersisa.');
      break;
    }
  }
  return results;
}
