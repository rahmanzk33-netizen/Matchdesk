// MatchDesk AI match notes (Vercel serverless function, Node 18+).
// The visitor picks the top jobs from the instant search. This endpoint re-checks each one live,
// then asks Claude (Haiku by default) to sort them into likely matches and stretch roles and
// suggest résumé ideas. It only accepts job IDs from MatchDesk's own job list, never outside links.
import { readFile } from 'node:fs/promises';
import {
  LABELS, PII, clean, pick, isoDate, daysBetween, verifyCandidate, describeJobs, assembleJobs, uncheckedCards, whyFewer, runPool
} from './search.js';

const MODEL = process.env.CLAUDE_MATCH_MODEL || 'claude-haiku-5-5';
const MAX_JOBS = 15;
const CHECKS_PER_HOUR = 10;
const TIME_LIMIT_MS = 55000;

let indexPromise = null;
function loadIndex() {
  indexPromise = indexPromise || readFile(new URL('../data/jobs.json', import.meta.url), 'utf8')
    .then((text) => new Map((JSON.parse(text).jobs || []).map((j) => [j.i, j])));
  return indexPromise;
}

const recent = new Map();
function overLimit(ip) {
  const now = Date.now();
  for (const [key, times] of recent) {
    const fresh = times.filter((t) => now - t < 3600000);
    if (fresh.length) recent.set(key, fresh); else recent.delete(key);
  }
  if (!ip) return false;
  const times = recent.get(ip) || [];
  if (times.length >= CHECKS_PER_HOUR) return true;
  times.push(now);
  recent.set(ip, times);
  return false;
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use the search form.' });
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'The site isn’t set up yet. Add ANTHROPIC_API_KEY in your hosting settings.' });
  }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (overLimit(ip)) return res.status(429).json({ error: 'You’ve reached the limit for AI match notes. Try again in an hour.' });

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map((x) => String(x).slice(0, 300)))].slice(0, MAX_JOBS) : [];
  const skills = clean(body.skills, 4000);
  const jobTitles = clean(body.jobTitles, 200);
  const city = clean(body.city, 80);
  const extra = clean(body.extra, 500);
  const workStyle = pick(body.workStyle, LABELS.workStyle, 'any');
  const commute = pick(body.commute, LABELS.commute, '25');
  const jobType = pick(body.jobType, LABELS.jobType, 'any');
  if (!ids.length || !skills || !jobTitles || !city) {
    return res.status(400).json({ error: 'Search first, then ask for AI match notes.' });
  }
  if (PII.some((re) => re.test(`${skills} ${jobTitles} ${city} ${extra}`))) {
    return res.status(400).json({ error: 'Remove phone numbers, email addresses or ID numbers, then try again.' });
  }

  const utcToday = new Date().toISOString().slice(0, 10);
  const asked = isoDate(body.today);
  const today = asked && Math.abs(daysBetween(asked, utcToday)) <= 1 ? asked : utcToday;

  try {
    const index = await loadIndex();
    const picks = ids.map((id) => index.get(id)).filter(Boolean);
    if (!picks.length) return res.status(400).json({ error: 'Those jobs aren’t in today’s list anymore. Search again.' });

    const stats = { notLive: 0, blocked: 0, notOnList: 0, noApply: 0, tooOld: 0, didntFit: 0 };
    const checks = await runPool(picks, 6, (j) => verifyCandidate({ title: j.t, employer: j.c, url: j.u, list_url: '' }, today));
    const verified = [];
    const unchecked = [];
    checks.forEach((r, n) => {
      if (!r.ok) { stats[r.reason] += 1; return; }
      if (!r.feed.posted && picks[n].p) r.feed.posted = picks[n].p;
      if (!r.feed.location && picks[n].l) r.feed.location = picks[n].l;
      (r.level === 'unchecked' ? unchecked : verified).push({ ...r, candidate: { title: picks[n].t, employer: picks[n].c } });
    });

    const request = [
      `Job titles: ${jobTitles}`, `Skills and experience: ${skills}`, `City: ${city}`,
      `Work style: ${LABELS.workStyle[workStyle]}`, `Travel distance: ${LABELS.commute[commute]}`,
      `Job type: ${LABELS.jobType[jobType]}`, `Other needs: ${extra || 'None'}`, `Today's date: ${today}`
    ].join('\n');

    let described = { jobs: [], resume: [] };
    if (verified.length) described = await describeJobs(request, verified, TIME_LIMIT_MS - (Date.now() - startedAt), MODEL);
    const jobs = [...assembleJobs(described, verified, today, stats), ...uncheckedCards(unchecked, today)];

    return res.status(200).json({
      jobs,
      requested: picks.length,
      verifiedOn: today,
      fewerReason: whyFewer(picks.length, jobs, picks.length, stats, 'Checked'),
      resumeTips: (Array.isArray(described.resume) ? described.resume : []).map((t) => clean(t, 200)).filter(Boolean).slice(0, 5)
    });
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    if (err && err.outOfCredits) return res.status(503).json({ error: 'MatchDesk has used up its search budget for now. Please try again later.' });
    console.error(timedOut ? 'Match notes timed out' : `Match notes failed: ${err && err.message}`);
    return res.status(timedOut ? 504 : 502).json({ error: 'The match notes didn’t finish. Try again in a minute.' });
  }
}

export const _test = {
  setIndex(jobs) { indexPromise = Promise.resolve(new Map(jobs.map((j) => [j.i, j]))); },
  resetLimits() { recent.clear(); }
};
