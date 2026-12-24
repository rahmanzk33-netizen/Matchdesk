// MatchDesk search endpoint (Vercel serverless function, Node 18+).
//
// How a search works:
// 1. Claude searches the web for candidate postings on employer job sites.
// 2. This server opens every posting and the employer's job list live and checks that
//    the page loads, isn't closed or redirected, offers a way to apply, and that the
//    job is still on the employer's job list. Anything that fails is dropped.
// 3. Claude reads only the postings that passed and writes short summaries.
// 4. The server applies the date rules and sorts jobs into "meets requirements now"
//    and "stretch".
// Nothing people type is stored or logged.
//
// Safety for outbound requests: the server only opens links that appeared in Claude's
// web search results, only over https, only to public internet addresses, and it checks
// every redirect before following it.

import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import net from 'node:net';

const MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
const API_URL = 'https://api.anthropic.com/v1/messages';
const TOTAL_BUDGET_MS = 280000;   // vercel.json allows 300 seconds
const SEARCH_BUDGET_MS = 130000;  // time for Claude's web searches
const PAGE_TIMEOUT_MS = 15000;
const CHECKS_AT_ONCE = 8;
const SEARCHES_PER_HOUR = 5;      // per visitor, best effort
const USER_AGENT = 'Mozilla/5.0 (compatible; MatchDesk/1.0; +https://matchdesk.com)';

// Job boards, aggregators and staffing agencies. Never searched, never linked.
const BLOCKED_DOMAINS = [
  'indeed.com', 'linkedin.com', 'ziprecruiter.com', 'glassdoor.com', 'monster.com',
  'careerbuilder.com', 'simplyhired.com', 'snagajob.com', 'jooble.org', 'joinhandshake.com',
  'builtin.com', 'talent.com', 'jobright.ai', 'remoterocketship.com', 'dailyremote.com',
  'himalayas.app', 'wellfound.com', 'dice.com', 'flexjobs.com', 'adzuna.com', 'lensa.com',
  'jobgether.com', 'careerjet.com', 'roberthalf.com', 'adecco.com', 'randstad.com',
  'kellyservices.com', 'manpower.com', 'aerotek.com', 'teksystems.com'
];

const LABELS = {
  workStyle: { any: 'Any', remote: 'Remote only', hybrid: 'Remote or hybrid', 'in-person': 'In person' },
  commute: { '10': 'Up to 10 miles', '25': 'Up to 25 miles', '50': 'Up to 50 miles', any: 'Distance does not matter' },
  jobType: { any: 'Any', 'full-time': 'Full-time', 'part-time': 'Part-time', contract: 'Contract or temporary' },
  count: { '10': 10, '20': 20, '30': 30 }
};

const PII = [
  /[^\s@]+@[^\s@]+\.[a-z]{2,}/i,
  /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/,
  /\b\d{3}-\d{2}-\d{4}\b/
];

const CLOSED = /no longer accepting applications|(job|position|posting|requisition|vacancy) (has been|is now|is) (filled|closed|no longer available)|this job (is )?(closed|expired)|(posting|job) (has )?expired|job not found|page not found|applications? (are |is )?(now )?closed/i;
const APPLY = /\bapply\b|\bi['’]?m interested\b|submit (your )?application|start (your )?application|application form/i;
const OPEN_UNTIL_FILLED = /open until (the position is )?filled|until filled|continuous(ly)? (open|recruitment|posting)|open continuously|on a continuous basis/i;
// Status codes that usually mean "your server was blocked", not "this job is gone".
const BLOCKED_STATUS = new Set([0, 401, 403, 405, 406, 429, 451, 503]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const SEARCH_PROMPT = (count) => `You find current job openings on employer websites. Use web search to find real postings that match the person's job titles, skills, location and preferences. Search several times with different queries. Include searches that go straight to employer application systems, because their postings are the easiest to check, for example:
- site:job-boards.greenhouse.io "job title" city (or "remote")
- site:jobs.lever.co "job title"
- site:jobs.ashbyhq.com "job title"
- site:myworkdayjobs.com "job title" city
- the job title with the city and "careers"

Rules:
- Only collect postings on the employer's own careers site or its application system (such as Workday, Greenhouse, Lever, iCIMS, Jobvite, SmartRecruiters or Ashby), or an official government jobs site.
- Never collect job boards, aggregators or staffing agencies (Indeed, LinkedIn, ZipRecruiter, Glassdoor, Monster, CareerBuilder, SimplyHired, Snagajob, Jooble, Handshake, Built In or any similar site).
- Prefer postings that look new (posted in the last 30 days) or say "open until filled".
- Only use URLs that appeared in your search results. Never make up a URL.
- Each url must be one job posting page, not a search results page or a list of jobs.
- For each posting, add the employer's job list page (their careers page or job board) if it appeared in your results. Otherwise leave list_url empty.
- Collect up to ${count} postings. More candidates are better than fewer, because every one will be checked and many will be dropped.

When you're done, reply with only this and no other text:
<candidates>[{"title":"","employer":"","url":"","list_url":""}]</candidates>`;

const DESCRIBE_PROMPT = `You write short, accurate job summaries for a job seeker. You get the person's profile and the text of job postings that have already been checked and are open. Use only the posting text and the known details. Never guess.

For each posting return:
- title, employer, location (say Remote or Hybrid if the posting does)
- pay: as written on the posting, or "Not listed"
- requirements: the key requirements, under 25 words
- posted_on_page: the posting date if the text shows one, as YYYY-MM-DD, else ""
- deadline: the application deadline if the text shows one, as YYYY-MM-DD, else ""
- open_until_filled: true if the text says open until filled or continuous recruitment
- fits_search: false if the job clearly doesn't fit the person's location, work style, travel distance, job type or job titles
- group: "meets" if the profile meets the stated requirements now, otherwise "stretch"
- missing: for stretch jobs, what's missing in under 15 words, else ""

Then list 3 to 5 short things the person should add to their resume, based on what these postings ask for that the profile doesn't show. Use plain, simple words.

Reply with only this:
<jobs>[{"i":0,"title":"","employer":"","location":"","pay":"","requirements":"","posted_on_page":"","deadline":"","open_until_filled":false,"fits_search":true,"group":"meets","missing":""}]</jobs>
<resume>["", ""]</resume>`;

// ---------- small helpers ----------

const recentSearches = new Map();
function overLimit(ip) {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  for (const [key, times] of recentSearches) {
    const fresh = times.filter((t) => now - t < hour);
    if (fresh.length) recentSearches.set(key, fresh);
    else recentSearches.delete(key);
  }
  if (!ip) return false;
  const times = recentSearches.get(ip) || [];
  if (times.length >= SEARCHES_PER_HOUR) return true;
  times.push(now);
  recentSearches.set(ip, times);
  return false;
}

function clean(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function pick(value, options, fallback) {
  return Object.prototype.hasOwnProperty.call(options, value) ? value : fallback;
}

function isoDate(value) {
  if (value == null || value === '') return '';
  const d = new Date(typeof value === 'number' ? value : String(value));
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function shiftDays(iso, days) {
  return new Date(Date.parse(iso) + days * 86400000).toISOString().slice(0, 10);
}

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86400000);
}

function blockedHost(host) {
  const h = String(host).replace(/^www\./, '').toLowerCase();
  return BLOCKED_DOMAINS.some((d) => h === d || h.endsWith('.' + d));
}

function safeUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (blockedHost(u.hostname)) return '';
    u.hash = '';
    return u.href;
  } catch (e) {
    return '';
  }
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function money(n, currency) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 0 }).format(n);
  } catch (e) {
    return String(n);
  }
}

function payFromCents(r) {
  const values = [r.min_cents, r.max_cents].filter((v) => v != null);
  return values.map((v) => money(v / 100, r.currency_type)).join(' to ');
}

function payFromRange(r) {
  const values = [r.min, r.max].filter((v) => v != null);
  if (!values.length) return '';
  const per = { 'per-year-salary': ' a year', 'per-hour-wage': ' an hour', 'per-month-salary': ' a month' }[r.interval] || '';
  return values.map((v) => money(v, r.currency)).join(' to ') + per;
}

function postedFromText(text, todayIso) {
  if (!text) return '';
  if (/today/i.test(text)) return todayIso;
  if (/yesterday/i.test(text)) return shiftDays(todayIso, -1);
  const m = text.match(/(\d+)(\+?)\s+days?\s+ago/i);
  return m && !m[2] ? shiftDays(todayIso, -Number(m[1])) : '';
}

function jobKey(url) {
  let s;
  try { s = decodeURIComponent(url.pathname + url.search).toLowerCase(); } catch (e) { s = (url.pathname + url.search).toLowerCase(); }
  const uuid = s.match(UUID);
  if (uuid) return uuid[0];
  const workday = url.pathname.match(/_([a-z]*-?\d[\w-]*)\/?$/i);
  if (workday) return workday[1].toLowerCase();
  const numbers = s.match(/\d{5,}/g);
  return numbers ? numbers[numbers.length - 1] : '';
}

function redirectedAway(original, final) {
  let a, b;
  try { a = new URL(original); b = new URL(final); } catch (e) { return true; }
  if (/[?&](error|err)=/i.test(b.search)) return true;
  const key = jobKey(a);
  let target;
  try { target = decodeURIComponent(b.pathname + b.search).toLowerCase(); } catch (e) { target = (b.pathname + b.search).toLowerCase(); }
  if (key) return !target.includes(key);
  const before = a.pathname.replace(/\/+$/, '').toLowerCase();
  const after = b.pathname.replace(/\/+$/, '').toLowerCase();
  if (before === after) return false;
  // Allow redirects that keep the posting's own address, like /careers/x to /en-us/careers/x.
  const slug = before.split('/').pop();
  return !(slug.length > 3 && after.endsWith('/' + slug));
}

// ---------- outbound request protection ----------

let lookupHost = (host) => lookup(host, { all: true, verbatim: true });

function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
  }
  const v = String(ip).toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') ||
    v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}

async function publicHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) return false;
  if (net.isIP(host)) return !privateAddress(host);
  if (host.startsWith('[')) return false;
  try {
    const addresses = await lookupHost(host);
    return addresses.length > 0 && addresses.every((a) => !privateAddress(a.address));
  } catch (e) {
    return false;
  }
}

// Fetches only public https addresses and checks each redirect before following it.
async function guardedFetch(url, init = {}) {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'https:' || (u.port && u.port !== '443') || u.username || u.password ||
        blockedHost(u.hostname) || !(await publicHost(u.hostname))) {
      throw new Error('Blocked destination');
    }
    const r = await fetch(current, { ...init, redirect: 'manual' });
    const location = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null;
    if (!location) return { response: r, finalUrl: current };
    if (init.method && init.method !== 'GET') throw new Error('Unexpected redirect');
    current = new URL(location, current).href;
  }
  throw new Error('Too many redirects');
}

async function getPage(url) {
  try {
    const { response: r, finalUrl } = await guardedFetch(url, {
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' }
    });
    const type = r.headers.get('content-type') || '';
    const html = r.ok && /html|text/i.test(type) ? (await r.text()).slice(0, 2000000) : '';
    return { ok: r.ok && html.length > 0, status: r.status, finalUrl, html, text: htmlToText(html) };
  } catch (e) {
    return { ok: false, status: 0, finalUrl: url, html: '', text: '' };
  }
}

async function getJson(url, options = {}) {
  try {
    const { response: r } = await guardedFetch(url, {
      method: options.method || 'GET',
      body: options.body,
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
        ...(options.body ? { 'content-type': 'application/json' } : {})
      }
    });
    const data = r.ok ? await r.json().catch(() => null) : null;
    return { status: r.status, data };
  } catch (e) {
    return { status: 0, data: null };
  }
}

// A feed answer is only trusted when the job system actually answered.
function unreachable(res) {
  return !res.status || res.status >= 500 || res.status === 403 || res.status === 429;
}

// ---------- job systems with public job feeds ----------

function detectAts(href) {
  let u;
  try { u = new URL(href); } catch (e) { return null; }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);

  if (host.endsWith('greenhouse.io') && parts.length >= 3 && parts[1] === 'jobs' && /^\d+$/.test(parts[2])) {
    return { type: 'greenhouse', board: parts[0], id: parts[2], api: host.includes('.eu.') ? 'https://boards-api.eu.greenhouse.io' : 'https://boards-api.greenhouse.io' };
  }
  if ((host === 'jobs.lever.co' || host === 'jobs.eu.lever.co') && parts.length >= 2 && UUID.test(parts[1])) {
    return { type: 'lever', site: parts[0], id: parts[1].toLowerCase(), api: host === 'jobs.eu.lever.co' ? 'https://api.eu.lever.co' : 'https://api.lever.co' };
  }
  if (host === 'jobs.ashbyhq.com' && parts.length >= 2 && UUID.test(parts[1])) {
    return { type: 'ashby', board: parts[0], id: parts[1].toLowerCase() };
  }
  if (host === 'jobs.smartrecruiters.com' && parts.length >= 2) {
    const m = parts[1].match(/^(\d{6,})/);
    if (m) return { type: 'smartrecruiters', company: parts[0], id: m[1] };
  }
  const wd = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/);
  if (wd) {
    const start = /^[a-z]{2}-[a-z]{2}$/i.test(parts[0] || '') ? 1 : 0;
    const site = parts[start];
    if (site && parts[start + 1] === 'job' && parts.length > start + 2) {
      return { type: 'workday', host, tenant: wd[1], site, jobPath: '/' + parts.slice(start + 1).join('/') };
    }
  }
  return null;
}

async function checkFeed(ats, title, todayIso) {
  if (ats.type === 'greenhouse') {
    const base = `${ats.api}/v1/boards/${encodeURIComponent(ats.board)}/jobs`;
    const [list, job] = await Promise.all([getJson(base), getJson(`${base}/${ats.id}?pay_transparency=true`)]);
    if (unreachable(list) || !list.data || !Array.isArray(list.data.jobs)) return { checked: false };
    if (!list.data.jobs.some((j) => String(j.id) === ats.id) || !job.data) return { checked: true, listed: false };
    const j = job.data;
    const range = Array.isArray(j.pay_input_ranges) ? j.pay_input_ranges[0] : null;
    return {
      checked: true, listed: true, applyLink: true,
      title: j.title, location: j.location && j.location.name,
      posted: isoDate(j.first_published), pay: range ? payFromCents(range) : '',
      text: htmlToText(htmlToText(j.content || ''))
    };
  }

  if (ats.type === 'lever') {
    const list = await getJson(`${ats.api}/v0/postings/${encodeURIComponent(ats.site)}?mode=json`);
    if (unreachable(list) || !Array.isArray(list.data)) return { checked: false };
    const j = list.data.find((p) => String(p.id).toLowerCase() === ats.id);
    if (!j) return { checked: true, listed: false };
    return {
      checked: true, listed: true, applyLink: Boolean(j.applyUrl),
      title: j.text,
      location: [j.categories && j.categories.location, j.workplaceType].filter(Boolean).join(', '),
      posted: isoDate(j.createdAt), pay: j.salaryRange ? payFromRange(j.salaryRange) : '',
      text: [j.descriptionPlain, ...(j.lists || []).map((l) => `${l.text}: ${htmlToText(l.content)}`), j.additionalPlain].filter(Boolean).join('\n')
    };
  }

  if (ats.type === 'ashby') {
    const res = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(ats.board)}?includeCompensation=true`);
    if (unreachable(res) || !res.data || !Array.isArray(res.data.jobs)) return { checked: false };
    const j = res.data.jobs.find((p) => String(p.id).toLowerCase() === ats.id);
    if (!j || j.isListed === false) return { checked: true, listed: false };
    return {
      checked: true, listed: true, applyLink: Boolean(j.applyUrl || j.jobUrl),
      title: j.title,
      location: [j.location, j.isRemote ? 'Remote' : '', j.workplaceType].filter(Boolean).join(', '),
      posted: isoDate(j.publishedAt),
      pay: (j.compensation && j.compensation.compensationTierSummary) || '',
      text: j.descriptionPlain || htmlToText(j.descriptionHtml || '')
    };
  }

  if (ats.type === 'smartrecruiters') {
    const base = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(ats.company)}/postings`;
    const job = await getJson(`${base}/${ats.id}`);
    if (unreachable(job)) return { checked: false };
    if (!job.data) return { checked: true, listed: false };
    const list = await getJson(`${base}?limit=100&q=${encodeURIComponent(job.data.name || title || '')}`);
    if (unreachable(list) || !list.data || !Array.isArray(list.data.content)) return { checked: false };
    if (!list.data.content.some((p) => String(p.id) === ats.id)) return { checked: true, listed: false };
    const j = job.data;
    const loc = j.location || {};
    const sections = (j.jobAd && j.jobAd.sections) || {};
    return {
      checked: true, listed: true, applyLink: Boolean(j.applyUrl),
      title: j.name,
      location: [loc.city, loc.region, loc.remote ? 'Remote' : ''].filter(Boolean).join(', '),
      posted: isoDate(j.releasedDate), pay: '',
      text: ['jobDescription', 'qualifications', 'additionalInformation']
        .map((k) => sections[k] && htmlToText(sections[k].text)).filter(Boolean).join('\n')
    };
  }

  if (ats.type === 'workday') {
    const base = `https://${ats.host}/wday/cxs/${ats.tenant}/${ats.site}`;
    const detail = await getJson(base + ats.jobPath);
    if (unreachable(detail)) return { checked: false };
    const info = detail.data && detail.data.jobPostingInfo;
    if (!info) return { checked: true, listed: false };
    const search = await getJson(`${base}/jobs`, {
      method: 'POST',
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: info.jobReqId || info.title || title || '' })
    });
    if (unreachable(search) || !search.data || !Array.isArray(search.data.jobPostings)) return { checked: false };
    const same = (a, b) => { try { return decodeURIComponent(a).toLowerCase() === decodeURIComponent(b).toLowerCase(); } catch (e) { return a === b; } };
    const listed = search.data.jobPostings.some((p) =>
      (p.externalPath && same(p.externalPath, ats.jobPath)) ||
      (info.jobReqId && Array.isArray(p.bulletFields) && p.bulletFields.includes(info.jobReqId)));
    if (!listed) return { checked: true, listed: false };
    return {
      checked: true, listed: true, applyLink: info.canApply !== false, applyBlocked: info.canApply === false,
      title: info.title, location: info.location,
      posted: isoDate(info.startDate) || postedFromText(info.postedOn, todayIso),
      olderThan30: /30\+/.test(info.postedOn || ''), pay: '',
      text: htmlToText(info.jobDescription || '')
    };
  }

  return { checked: false };
}

function listHas(list, candidate, jobUrl) {
  if (!list.ok) return false;
  const html = list.html.toLowerCase();
  let u;
  try { u = new URL(jobUrl); } catch (e) { return false; }
  const key = jobKey(u);
  if (key && html.includes(key)) return true;
  const path = u.pathname.toLowerCase().replace(/\/+$/, '');
  if (path.length > 5 && html.includes(path)) return true;
  const t = clean(candidate.title, 150).toLowerCase();
  return t.length > 4 && list.text.toLowerCase().includes(t);
}

// ---------- the three checks ----------

async function verifyCandidate(candidate, todayIso) {
  const url = safeUrl(candidate.url);
  if (!url) return { ok: false, reason: 'notLive' };
  const ats = detectAts(url);

  // Check 1: the job page loads live and isn't closed or redirected away.
  const page = await getPage(url);
  const pageBlocked = !page.ok && BLOCKED_STATUS.has(page.status);
  if (!page.ok && !pageBlocked) return { ok: false, reason: 'notLive', status: page.status };
  if (page.ok && (redirectedAway(url, page.finalUrl) || CLOSED.test(page.text.slice(0, 20000)))) {
    return { ok: false, reason: 'notLive', status: page.status };
  }

  // Check 3: the job is on the employer's live job list (job feed first, then the list page).
  let feed = ats ? await checkFeed(ats, candidate.title, todayIso) : { checked: false };
  if (feed.checked && !feed.listed) return { ok: false, reason: 'notOnList', status: page.status };
  if (feed.applyBlocked) return { ok: false, reason: 'noApply', status: page.status };
  // Many employer sites refuse requests from cloud servers. If the employer's own job system
  // confirms the posting, it counts as checked. Otherwise it's shown as "couldn't check".
  if (pageBlocked && !(feed.checked && feed.listed && feed.applyLink)) {
    return { ok: true, level: 'unchecked', url, feed: feed.checked ? feed : {}, text: '', notes: ['blocked'], status: page.status };
  }
  const notes = [];
  if (!feed.checked) {
    const listUrl = safeUrl(candidate.list_url);
    const list = listUrl && listUrl !== url ? await getPage(listUrl) : null;
    if (list && listHas(list, candidate, url)) feed = { checked: true, listed: true };
    else notes.push('list');
  }

  // Check 2: there's a way to apply.
  const applyOnPage = page.ok && (APPLY.test(page.text) || /<form[\s>]/i.test(page.html));
  if (!applyOnPage && !feed.applyLink) notes.push('apply');

  const text = (feed.text && feed.text.length > 200 ? feed.text : page.text).slice(0, 5000);
  return {
    ok: true, level: notes.length ? 'partial' : 'confirmed', notes, url, feed, text,
    openUntilFilled: OPEN_UNTIL_FILLED.test(page.text) || OPEN_UNTIL_FILLED.test(feed.text || '')
  };
}

const CHECK_NOTES = {
  blocked: 'The employer’s site blocked automated checks. Confirm the job is still open on their site.',
  list: 'Page checked live, but not confirmed on the employer’s job list.',
  apply: 'Page checked live, but the Apply button wasn’t found automatically.'
};
function checkNote(v) {
  return (v.notes || []).map((k) => CHECK_NOTES[k]).filter(Boolean).join(' ');
}

// Job cards for postings whose site blocked the check. Claude never read them, so there's no match estimate.
function uncheckedCards(list, today) {
  const cards = [];
  for (const v of list) {
    const posted = v.feed.posted || '';
    if (posted && daysBetween(posted, today) > 30) continue;
    cards.push({
      group: 'unchecked',
      title: clean(v.feed.title || v.candidate.title, 150) || 'Job posting',
      employer: clean(v.candidate.employer, 120),
      location: clean(v.feed.location, 120),
      pay: clean(v.feed.pay, 100) || 'Not listed',
      requirements: '', missing: '',
      posted: posted || 'date not shown',
      url: v.url,
      check: CHECK_NOTES.blocked
    });
  }
  return cards;
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

// ---------- Claude ----------

async function callClaude(body, timeoutMs) {
  const r = await fetch(API_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(Math.max(timeoutMs, 5000)),
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 16000, ...body })
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    const err = new Error(`Claude API error ${r.status}: ${detail.slice(0, 300)}`);
    if (/credit balance|usage limit|spend limit/i.test(detail)) err.outOfCredits = true; // credits or monthly limit used up
    throw err;
  }
  return r.json();
}

function tagged(content, tag) {
  const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const matches = [...text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'g'))];
  if (!matches.length) return null;
  try { return JSON.parse(matches[matches.length - 1][1]); } catch (e) { return null; }
}

async function findCandidates(request, count, stopAt) {
  const tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 14, blocked_domains: BLOCKED_DOMAINS }];
  const messages = [{ role: 'user', content: request }];
  const collected = [];
  for (let round = 0; round < 6; round++) {
    const left = stopAt - Date.now();
    const wrapUp = left < 30000;
    const data = await callClaude({
      system: SEARCH_PROMPT(count), messages, tools,
      ...(wrapUp ? { tool_choice: { type: 'none' } } : {})
    }, left + 30000);
    collected.push(...(data.content || []));
    if (data.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: data.content });
    if (stopAt - Date.now() < 30000) {
      messages.push({ role: 'user', content: 'Time is almost up. Stop searching and give your list now in the required format.' });
    }
  }
  const list = tagged(collected, 'candidates');
  if (!Array.isArray(list)) return [];
  const sources = searchSources(collected);
  const seen = new Set();
  const kept = list.map((c) => {
    const url = safeUrl(c.url);
    const listUrl = safeUrl(c.list_url);
    return {
      title: clean(c.title, 150), employer: clean(c.employer, 120),
      url: url && fromSearch(url, sources) ? url : '',
      list_url: listUrl && fromSearch(listUrl, sources) ? listUrl : ''
    };
  }).filter((c) => c.url && !seen.has(c.url) && seen.add(c.url));
  console.log('MatchDesk candidates', JSON.stringify({ suggested: list.length, kept: kept.length, searchResults: sources.size / 2 }));
  return kept;
}

function hostOf(value) {
  try { return new URL(value).hostname; } catch (e) { return ''; }
}

// Links Claude's web search actually returned. Anything else is never opened.
function linkKey(value, withQuery) {
  try {
    const u = new URL(value);
    return u.hostname.replace(/^www\./, '').toLowerCase() + u.pathname.replace(/\/+$/, '').toLowerCase() + (withQuery ? u.search : '');
  } catch (e) {
    return '';
  }
}

function searchSources(content) {
  const keys = new Set();
  for (const block of content) {
    if (block && block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const result of block.content) {
        if (result && result.url) {
          keys.add(linkKey(result.url, true));
          keys.add(linkKey(result.url, false));
          keys.add('site:' + hostOf(result.url).replace(/^www\./, ''));
        }
      }
    }
  }
  keys.delete('');
  return keys;
}

// A link counts if it's on a website that appeared in Claude's search results.
function fromSearch(url, sources) {
  return sources.has(linkKey(url, true)) || sources.has(linkKey(url, false)) ||
    sources.has('site:' + hostOf(url).replace(/^www\./, ''));
}

async function describeJobs(request, verified, timeoutMs, model) {
  const perPosting = Math.max(1500, Math.min(5000, Math.floor(150000 / Math.max(1, verified.length))));
  const postings = verified.map((v, i) => ({
    i, url: v.url,
    known: { title: v.feed.title || '', location: v.feed.location || '', posted: v.feed.posted || '', pay: v.feed.pay || '' },
    text: String(v.text || '').slice(0, perPosting)
  }));
  const data = await callClaude({
    ...(model ? { model } : {}),
    max_tokens: 24000,
    system: DESCRIBE_PROMPT,
    messages: [{ role: 'user', content: `${request}\n\nPostings:\n${JSON.stringify(postings)}` }]
  }, timeoutMs);
  const content = data.content || [];
  return { jobs: tagged(content, 'jobs') || [], resume: tagged(content, 'resume') || [] };
}

function whyFewer(found, jobs, requested, stats, verb = 'Found') {
  if (!found) return 'No matching postings turned up on employer job sites. Try other job titles, a longer travel distance or a different work style.';
  const full = jobs.filter((j) => !j.check).length;
  const partly = jobs.filter((j) => j.check && j.group !== 'unchecked').length;
  const unchecked = jobs.filter((j) => j.group === 'unchecked').length;
  if (full >= requested && !partly && !unchecked) return '';
  const shown = [`${full} passed every check`];
  if (partly) shown.push(`${partly} ${partly === 1 ? 'was' : 'were'} partly checked`);
  if (unchecked) shown.push(`${unchecked} couldn’t be checked automatically`);
  const n = (k) => stats[k];
  const left = [];
  if (n('notLive')) left.push(`${n('notLive')} ${n('notLive') === 1 ? 'was' : 'were'} closed, missing or redirected to a general page`);
  if (n('notOnList')) left.push(`${n('notOnList')} ${n('notOnList') === 1 ? 'was' : 'were'} no longer on the employer’s job list`);
  if (n('noApply')) left.push(`${n('noApply')} no longer accepted applications`);
  if (n('tooOld')) left.push(`${n('tooOld')} ${n('tooOld') === 1 ? 'was older than 30 days or past its deadline' : 'were older than 30 days or past their deadline'}`);
  if (n('didntFit')) left.push(`${n('didntFit')} didn't fit the location, work style or job type`);
  return `${verb} ${found} possible ${found === 1 ? 'posting' : 'postings'}: ${shown.join(', ')}.` +
    (left.length ? ` Left out: ${left.join('; ')}.` : '');
}

// Applies the date and deadline rules and builds the job cards, likely matches first.
function assembleJobs(described, verified, today, stats) {
  const jobs = [];
  for (const d of Array.isArray(described.jobs) ? described.jobs : []) {
    const v = verified[d && d.i];
    if (!v || v.used) continue;
    v.used = true;
    if (d.fits_search === false) { stats.didntFit += 1; continue; }
    const deadline = isoDate(d.deadline);
    if (deadline && deadline < today) { stats.tooOld += 1; continue; }
    const openUntilFilled = Boolean(d.open_until_filled) || v.openUntilFilled;
    const posted = v.feed.posted || isoDate(d.posted_on_page);
    let postedLabel;
    if (posted) {
      const age = daysBetween(posted, today);
      if (age > 30 && !openUntilFilled) { stats.tooOld += 1; continue; }
      postedLabel = age > 30 ? `${posted} (open until filled)` : posted;
    } else if (v.feed.olderThan30 && !openUntilFilled) {
      stats.tooOld += 1; continue;
    } else {
      postedLabel = openUntilFilled ? 'Open until filled' : 'date not shown';
    }
    const group = d.group === 'meets' ? 'meets' : 'stretch';
    jobs.push({
      group,
      title: clean(d.title || v.feed.title || v.candidate.title, 150),
      employer: clean(d.employer || v.candidate.employer, 120),
      location: clean(d.location || v.feed.location, 120),
      pay: clean(v.feed.pay || d.pay, 100) || 'Not listed',
      requirements: clean(d.requirements, 300),
      missing: group === 'stretch' ? clean(d.missing, 200) : '',
      posted: postedLabel,
      url: v.url,
      check: checkNote(v)
    });
  }
  jobs.sort((a, b) => (a.group === b.group ? Number(Boolean(a.check)) - Number(Boolean(b.check)) : a.group === 'meets' ? -1 : 1));
  return jobs;
}

// ---------- employers to check first ----------

let priorityPromise = null;
function loadPriority() {
  priorityPromise = priorityPromise || readFile(new URL('../data/priority-employers.json', import.meta.url), 'utf8')
    .then((text) => JSON.parse(text)).catch(() => ({ categories: [] }));
  return priorityPromise;
}

// Picks the employers whose field matches the search, for Claude to check first.
function pickPriority(data, jobTitles, extra) {
  const text = `${jobTitles} ${extra}`.toLowerCase();
  const names = [];
  for (const c of (data && data.categories) || []) {
    let re;
    try { re = new RegExp(`\\b(${c.keywords})`, 'i'); } catch (e) { continue; }
    if (re.test(text)) names.push(...(c.employers || []));
  }
  return [...new Set(names)].slice(0, 15);
}

// ---------- request handler ----------

export default async function handler(req, res) {
  const startedAt = Date.now();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use the search form to search.' });
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'The site isn’t set up yet. Add ANTHROPIC_API_KEY in your hosting settings.' });
  }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (overLimit(ip)) return res.status(429).json({ error: 'You’ve reached the search limit for now. Try again in an hour.' });

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }

  const skills = clean(body.skills, 4000);
  const jobTitles = clean(body.jobTitles, 200);
  const city = clean(body.city, 80);
  const extra = clean(body.extra, 500);
  const workStyle = pick(body.workStyle, LABELS.workStyle, 'any');
  const commute = pick(body.commute, LABELS.commute, '25');
  const jobType = pick(body.jobType, LABELS.jobType, 'any');
  const count = LABELS.count[pick(String(body.count), LABELS.count, '20')];

  if (!skills || !jobTitles || !city) {
    return res.status(400).json({ error: 'Add your skills, the kind of job you want and a city.' });
  }
  if (PII.some((re) => re.test(`${skills} ${jobTitles} ${city} ${extra}`))) {
    return res.status(400).json({ error: 'Remove phone numbers, email addresses or ID numbers, then search again.' });
  }

  // Use the visitor's own date when it's sensible, so "today" matches where they are.
  const utcToday = new Date().toISOString().slice(0, 10);
  const asked = isoDate(body.today);
  const today = asked && Math.abs(daysBetween(asked, utcToday)) <= 1 ? asked : utcToday;

  const request = [
    `Job titles: ${jobTitles}`,
    `Skills and experience: ${skills}`,
    `City: ${city}`,
    `Work style: ${LABELS.workStyle[workStyle]}`,
    `Travel distance: ${LABELS.commute[commute]}`,
    `Job type: ${LABELS.jobType[jobType]}`,
    `Other needs: ${extra || 'None'}`,
    `Today's date: ${today}`
  ].join('\n');

  try {
    const priority = pickPriority(await loadPriority(), jobTitles, extra);
    const searchRequest = priority.length
      ? `${request}\nLocal employers to check first, on their own careers sites, if they have jobs that fit: ${priority.join(', ')}.`
      : request;
    const candidates = await findCandidates(searchRequest, Math.min(count * 2 + 10, 45), startedAt + SEARCH_BUDGET_MS);

    const stats = { notLive: 0, blocked: 0, notOnList: 0, noApply: 0, tooOld: 0, didntFit: 0 };
    const checks = await runPool(candidates, CHECKS_AT_ONCE, (c) => verifyCandidate(c, today));
    console.log('MatchDesk checks', JSON.stringify(checks.map((r, idx) => ({
      site: hostOf(candidates[idx].url), result: r.ok ? 'passed' : r.reason, status: r.status ?? null
    }))));
    const verified = [];
    const unchecked = [];
    checks.forEach((r, idx) => {
      if (!r.ok) { stats[r.reason] += 1; return; }
      (r.level === 'unchecked' ? unchecked : verified).push({ ...r, candidate: candidates[idx] });
    });

    let described = { jobs: [], resume: [] };
    if (verified.length) {
      described = await describeJobs(request, verified, TOTAL_BUDGET_MS - (Date.now() - startedAt));
    }

    const jobs = assembleJobs(described, verified, today, stats);
    const shown = [...jobs.slice(0, count), ...uncheckedCards(unchecked, today).slice(0, count)];

    return res.status(200).json({
      jobs: shown,
      requested: count,
      verifiedOn: today,
      fewerReason: whyFewer(candidates.length, shown, count, stats),
      resumeTips: (Array.isArray(described.resume) ? described.resume : []).map((t) => clean(t, 200)).filter(Boolean).slice(0, 5)
    });
  } catch (err) {
    if (err && err.outOfCredits) {
      console.error('Out of API credits');
      return res.status(503).json({ error: 'MatchDesk has used up its search budget for now. Please try again later.' });
    }
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    console.error(timedOut ? 'Search timed out' : `Search failed: ${err && err.message}`);
    return res.status(timedOut ? 504 : 502).json({
      error: timedOut
        ? 'The search took too long. Try again with 5 jobs instead of 10.'
        : 'The search didn’t finish. Try again in a minute.'
    });
  }
}

export {
  LABELS, PII, clean, pick, isoDate, daysBetween, verifyCandidate, describeJobs, assembleJobs, uncheckedCards, whyFewer, runPool
};

export const _test = {
  detectAts, redirectedAway, jobKey, verifyCandidate, checkFeed, whyFewer, postedFromText, htmlToText, tagged,
  searchSources, fromSearch, publicHost, privateAddress, guardedFetch, overLimit, pickPriority,
  setLookup(fn) { lookupHost = fn; },
  resetLimits() { recentSearches.clear(); }
};
