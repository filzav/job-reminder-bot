import { buildJobKey, fetchJobDetailText, scrapeJobsFromSource } from './jobScraper.js';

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
    newJobsEvaluated: 0,
    matchesFound: 0,
  };

  try {
    for (const source of sources) {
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
        const message = err?.message || String(err);
        db.updateSourceStatus(source.id, { error: message });
        summary.sourceErrors.push({ url: source.url, error: message });
        continue;
      }

      for (const job of scraped.jobs || []) {
        const jobKey = buildJobKey(source.url, job);
        if (db.isJobSeen(id, jobKey)) {
          continue;
        }

        let enrichedJob = { ...job };
        if (
          (!enrichedJob.description || enrichedJob.description.length < 180) &&
          enrichedJob.url &&
          enrichedJob.url !== source.url
        ) {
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
          console.error(`[Monitor] Gagal evaluasi job "${enrichedJob.title}":`, err.message);
          continue;
        }

        summary.newJobsEvaluated += 1;

        db.markJobSeen(id, {
          sourceId: source.id,
          jobKey,
          title: enrichedJob.title,
          company: enrichedJob.company,
          url: enrichedJob.url,
          matchScore: evaluation.score,
          notified: evaluation.isMatch,
        });

        if (evaluation.isMatch) {
          summary.matchesFound += 1;
          await notify(id, enrichedJob, evaluation, source);
        }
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
  }
  return results;
}
