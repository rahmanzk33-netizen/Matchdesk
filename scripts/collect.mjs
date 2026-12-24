// MatchDesk job collector. GitHub runs this every night (.github/workflows/collect-jobs.yml).
// It reads data/employers.txt, downloads each employer's public job feed, keeps the jobs that
// fit data/settings.json, and writes data/jobs.json (used by the site) and data/report.json.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const USER_AGENT = 'Mozilla/5.0 (compatible; MatchDesk/1.0; +https://matchdesk.com)';
const TIMEOUT_MS = 20000;
const EMPLOYERS_AT_ONCE = 4;

export const DEFAULT_SETTINGS = { states: ['CA'], includeRemoteUS: true, maxAgeDays: 30, maxJobsPerEmployer: 2000 };

export const STATES = {
  AL: 'alabama', AK: 'alaska', AZ: 'arizona', AR: 'arkansas', CA: 'california', CO: 'colorado', CT: 'connecticut',
  DE: 'delaware', DC: 'district of columbia', FL: 'florida', GA: 'georgia', HI: 'hawaii', ID: 'idaho', IL: 'illinois',
  IN: 'indiana', IA: 'iowa', KS: 'kansas', KY: 'kentucky', LA: 'louisiana', ME: 'maine', MD: 'maryland',
  MA: 'massachusetts', MI: 'michigan', MN: 'minnesota', MS: 'mississippi', MO: 'missouri', MT: 'montana',
  NE: 'nebraska', NV: 'nevada', NH: 'new hampshire', NJ: 'new jersey', NM: 'new mexico', NY: 'new york',
  NC: 'north carolina', ND: 'north dakota', OH: 'ohio', OK: 'oklahoma', OR: 'oregon', PA: 'pennsylvania',
  RI: 'rhode island', SC: 'south carolina', SD: 'south dakota', TN: 'tennessee', TX: 'texas', UT: 'utah',
  VT: 'vermont', VA: 'virginia', WA: 'washington', WV: 'west virginia', WI: 'wisconsin', WY: 'wyoming'
};

// Remote jobs limited to other countries are dropped.
const NON_US = /\b(united kingdom|uk|england|london|canada|toronto|vancouver|india|bangalore|bengaluru|hyderabad|germany|berlin|munich|ireland|dublin|poland|brazil|mexico|spain|madrid|france|paris|netherlands|amsterdam|australia|sydney|singapore|japan|tokyo|philippines|manila|argentina|colombia|portugal|lisbon|romania|israel|emea|apac|latam|europe)\b/i;

// Waits between requests, so busy job systems aren't overloaded. Tests set these to 0.
export const TIMING = { workdayPage: 1000, workdayEmployer: 3000, retryBase: 2000 };

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isoDate(value) {
  if (value == null || value === '') return '';
  const d = new Date(typeof value === 'number' ? value : String(value));
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86400000);
}

function shiftDays(iso, days) {
  return new Date(Date.parse(iso) + days * 86400000).toISOString().slice(0, 10);
}

function postedFromText(text, todayIso) {
  if (!text) return '';
  if (/today/i.test(text)) return todayIso;
  if (/yesterday/i.test(text)) return shiftDays(todayIso, -1);
  const m = text.match(/(\d+)(\+?)\s+days?\s+ago/i);
  return m && !m[2] ? shiftDays(todayIso, -Number(m[1])) : '';
}

function pretty(token) {
  return String(token).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function money(n, currency) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 0 }).format(n);
  } catch (e) {
    return String(n);
  }
}

function payFromRange(r) {
  const values = [r.min, r.max].filter((v) => v != null);
  if (!values.length) return '';
  const per = { 'per-year-salary': ' a year', 'per-hour-wage': ' an hour', 'per-month-salary': ' a month' }[r.interval] || '';
  return values.map((v) => money(v, r.currency)).join(' to ') + per;
}

function employmentType(value) {
  const v = String(value || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  if (/full/.test(v)) return 'Full-time';
  if (/part/.test(v)) return 'Part-time';
  if (/contract|temp|freelance/.test(v)) return 'Contract or temporary';
  if (/intern/.test(v)) return 'Internship';
  return '';
}

// Turns a link to any employer's job board (or one of its jobs) into feed details.
export function boardFromUrl(href) {
  let u;
  try { u = new URL(String(href).trim()); } catch (e) { return null; }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);
  if (host.endsWith('greenhouse.io')) {
    const token = parts[0] === 'embed' ? u.searchParams.get('for') : parts[0];
    if (token) return { ats: 'greenhouse', token, api: host.includes('.eu.') ? 'https://boards-api.eu.greenhouse.io' : 'https://boards-api.greenhouse.io' };
  }
  if ((host === 'jobs.lever.co' || host === 'jobs.eu.lever.co') && parts[0]) {
    return { ats: 'lever', token: parts[0], api: host === 'jobs.eu.lever.co' ? 'https://api.eu.lever.co' : 'https://api.lever.co' };
  }
  if (host === 'jobs.ashbyhq.com' && parts[0]) return { ats: 'ashby', token: parts[0] };
  if ((host === 'jobs.smartrecruiters.com' || host === 'careers.smartrecruiters.com') && parts[0]) {
    return { ats: 'smartrecruiters', token: parts[0] };
  }
  const wd = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/);
  if (wd) {
    const start = /^[a-z]{2}-[a-z]{2}$/i.test(parts[0] || '') ? 1 : 0;
    if (parts[start]) return { ats: 'workday', host, tenant: wd[1], token: parts[start] };
  }
  return null;
}

// Each line: "Employer name | link to their job board". The name is optional. Lines starting with # are notes.
export function parseEmployers(text) {
  return String(text).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((line) => {
    const [name, link] = line.includes('|') ? line.split('|').map((s) => s.trim()) : ['', line];
    const board = boardFromUrl(link);
    if (!board) return { name: name || link, url: link, error: 'Not a link to a supported job system' };
    return { ...board, name: name || pretty(board.ats === 'workday' ? board.tenant : board.token), url: link };
  });
}

async function getJson(url, init = {}, fetchImpl = fetch) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetchImpl(url, {
      method: init.method || 'GET',
      body: init.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': USER_AGENT, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) }
    });
    if (r.ok) return r.json();
    // 429 means "too many requests" and 503 "busy": wait and try again, up to 3 more times.
    if ((r.status === 429 || r.status === 503) && attempt < 3) {
      const asked = Number(r.headers && r.headers.get && r.headers.get('retry-after'));
      await pause(asked > 0 ? Math.min(asked, 60) * 1000 : TIMING.retryBase * 2 ** attempt);
      continue;
    }
    throw new Error(`Job feed answered ${r.status}`);
  }
}

// Finds Workday location filters for the chosen states (plus remote), so big national
// employers only send the jobs MatchDesk keeps.
export function workdayLocationFilter(facets, settings) {
  const names = settings.states.map((c) => STATES[c]).filter(Boolean);
  const hits = {};
  const visit = (param, values) => {
    for (const v of values || []) {
      if (Array.isArray(v.values)) visit(v.facetParameter || param, v.values);
      const d = String(v.descriptor || '');
      const inState = settings.states.some((c) => new RegExp(`(^|[,\\s(-])${c}\\b`).test(d)) || names.some((n) => d.toLowerCase().includes(n));
      const remote = settings.includeRemoteUS && /\bremote\b/i.test(d);
      if ((inState || remote) && v.id && param) (hits[param] = hits[param] || []).push(v.id);
    }
  };
  for (const f of facets || []) visit(f.facetParameter, f.values);
  const key = Object.keys(hits).find((k) => /location/i.test(k));
  return key ? { [key]: hits[key] } : null;
}

export const FEEDS = {
  async greenhouse(e, cap, todayIso, fetchImpl) {
    const data = await getJson(`${e.api}/v1/boards/${encodeURIComponent(e.token)}/jobs`, {}, fetchImpl);
    return (data.jobs || []).slice(0, cap).map((j) => ({
      id: `gh:${e.token}:${j.id}`, title: j.title, company: e.name, location: (j.location && j.location.name) || '',
      url: j.absolute_url, posted: isoDate(j.first_published), workplace: '', type: '', pay: ''
    }));
  },

  async lever(e, cap, todayIso, fetchImpl) {
    const list = await getJson(`${e.api}/v0/postings/${encodeURIComponent(e.token)}?mode=json`, {}, fetchImpl);
    return (Array.isArray(list) ? list : []).slice(0, cap).map((j) => ({
      id: `lv:${e.token}:${j.id}`, title: j.text, company: e.name,
      location: (j.categories && (j.categories.location || (j.categories.allLocations || []).join('; '))) || '',
      url: j.hostedUrl, posted: isoDate(j.createdAt), workplace: String(j.workplaceType || '').toLowerCase(),
      type: employmentType(j.categories && j.categories.commitment), pay: j.salaryRange ? payFromRange(j.salaryRange) : ''
    }));
  },

  async ashby(e, cap, todayIso, fetchImpl) {
    const data = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(e.token)}?includeCompensation=true`, {}, fetchImpl);
    return (data.jobs || []).filter((j) => j.isListed !== false).slice(0, cap).map((j) => ({
      id: `ab:${e.token}:${j.id}`, title: j.title, company: e.name,
      location: [j.location, ...(j.secondaryLocations || []).map((s) => s.location)].filter(Boolean).join('; '),
      url: j.jobUrl, posted: isoDate(j.publishedAt),
      workplace: j.isRemote ? 'remote' : String(j.workplaceType || '').toLowerCase(),
      type: employmentType(j.employmentType), pay: (j.compensation && j.compensation.compensationTierSummary) || ''
    }));
  },

  async smartrecruiters(e, cap, todayIso, fetchImpl) {
    const out = [];
    for (let offset = 0; offset < cap; offset += 100) {
      const data = await getJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(e.token)}/postings?limit=100&offset=${offset}`, {}, fetchImpl);
      const items = data.content || [];
      for (const j of items) {
        const loc = j.location || {};
        out.push({
          id: `sr:${e.token}:${j.id}`, title: j.name, company: (j.company && j.company.name) || e.name,
          location: [loc.city, loc.region].filter(Boolean).join(', ') + (loc.remote ? ' (Remote)' : ''),
          url: `https://jobs.smartrecruiters.com/${e.token}/${j.id}`, posted: isoDate(j.releasedDate),
          workplace: loc.remote ? 'remote' : '', type: employmentType(j.typeOfEmployment && j.typeOfEmployment.label), pay: ''
        });
      }
      if (items.length < 100 || out.length >= (data.totalFound || 0)) break;
      await pause(300);
    }
    return out.slice(0, cap);
  },

  async workday(e, cap, todayIso, fetchImpl, settings = DEFAULT_SETTINGS) {
    const base = `https://${e.host}/wday/cxs/${e.tenant}/${e.token}`;
    const page = (offset, appliedFacets) => getJson(`${base}/jobs`, {
      method: 'POST', body: JSON.stringify({ appliedFacets, limit: 20, offset, searchText: '' })
    }, fetchImpl);
    const out = [];
    let first = await page(0, {});
    const filter = workdayLocationFilter(first.facets, settings);
    if (filter) {
      await pause(TIMING.workdayPage);
      first = await page(0, filter);
    }
    let total = null;
    for (let offset = 0; offset < cap; offset += 20) {
      const data = offset === 0 ? first : await page(offset, filter || {});
      if (total === null) total = data.total || 0; // Workday only reports the total on the first page
      const items = data.jobPostings || [];
      for (const j of items) {
        if (!j.externalPath) continue;
        out.push({
          id: `wd:${e.tenant}:${j.externalPath}`, title: j.title, company: e.name, location: j.locationsText || '',
          url: `https://${e.host}/${e.token}${j.externalPath}`, posted: postedFromText(j.postedOn, todayIso),
          old: /30\+/.test(j.postedOn || ''), workplace: /remote/i.test(`${j.remoteType || ''} ${j.locationsText || ''}`) ? 'remote' : '',
          type: employmentType(j.timeType), pay: ''
        });
      }
      if (items.length < 20 || offset + 20 >= total) break;
      await pause(TIMING.workdayPage);
    }
    return out.slice(0, cap);
  }
};

// Keeps jobs in the chosen states, plus U.S. remote jobs, posted recently enough.
export function keepJob(job, settings, todayIso) {
  const where = String(job.location || '');
  const remote = job.workplace === 'remote' || /\bremote\b/i.test(`${where} ${job.title}`);
  if (remote && NON_US.test(where)) return false;
  if (job.old && settings.maxAgeDays <= 30) return false;
  if (job.posted && daysBetween(job.posted, todayIso) > settings.maxAgeDays) return false;
  const inState = settings.states.some((code) =>
    new RegExp(`(^|[,\\s(])${code}\\b`).test(where) || (STATES[code] && where.toLowerCase().includes(STATES[code])));
  const unclear = !where || /\d+\s+locations?/i.test(where);
  return inState || (remote && settings.includeRemoteUS) || unclear;
}

function compact(j) {
  const workplace = j.workplace === 'remote' || /\bremote\b/i.test(j.location) ? 'remote'
    : j.workplace === 'hybrid' || /\bhybrid\b/i.test(`${j.location} ${j.title}`) ? 'hybrid' : '';
  const out = { i: j.id, t: String(j.title).trim(), c: j.company, l: String(j.location || '').trim(), u: j.url };
  if (workplace) out.w = workplace;
  if (j.posted) out.p = j.posted;
  if (j.type) out.y = j.type;
  if (j.pay) out.s = j.pay;
  return out;
}

async function pool(items, limit, worker) {
  let next = 0;
  async function lane() { while (next < items.length) await worker(items[next++]); }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

export async function collect(employers, settings, todayIso, fetchImpl = fetch) {
  const jobs = [];
  const report = [];
  const seen = new Set();
  const one = async (e) => {
    if (e.error) { report.push({ name: e.name, url: e.url, ok: false, error: e.error }); return; }
    try {
      const raw = await FEEDS[e.ats](e, settings.maxJobsPerEmployer, todayIso, fetchImpl, settings);
      let kept = 0;
      for (const j of raw) {
        if (!j.url || !j.title || seen.has(j.url) || !keepJob(j, settings, todayIso)) continue;
        seen.add(j.url);
        jobs.push(compact(j));
        kept += 1;
      }
      report.push({ name: e.name, url: e.url, system: e.ats, ok: true, found: raw.length, kept });
    } catch (err) {
      report.push({ name: e.name, url: e.url, system: e.ats, ok: false, error: String((err && err.message) || err).slice(0, 200) });
    }
  };
  // Most job systems handle a few employers at once. Workday limits busy visitors, so its
  // employers go last, one at a time, with a pause between them.
  await pool(employers.filter((e) => e.ats !== 'workday'), EMPLOYERS_AT_ONCE, one);
  const workday = employers.filter((e) => e.ats === 'workday');
  for (const [n, e] of workday.entries()) {
    if (n) await pause(TIMING.workdayEmployer);
    await one(e);
  }
  jobs.sort((a, b) => (b.p || '').localeCompare(a.p || ''));
  report.sort((a, b) => a.name.localeCompare(b.name));
  return { jobs, report };
}

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  const settings = { ...DEFAULT_SETTINGS, ...JSON.parse(await readFile('data/settings.json', 'utf8')) };
  const employers = parseEmployers(await readFile('data/employers.txt', 'utf8'));
  const { jobs, report } = await collect(employers, settings, today);
  const generated = new Date().toISOString();
  const working = report.filter((r) => r.ok).length;
  await writeFile('data/jobs.json', JSON.stringify({ generated, employers: working, jobs }));
  await writeFile('data/report.json', JSON.stringify({ generated, working, notWorking: report.length - working, employers: report }, null, 1) + '\n');
  console.log(`Saved ${jobs.length} jobs from ${working} of ${report.length} employers.`);
  for (const r of report.filter((x) => !x.ok)) console.log(`Not working: ${r.name} (${r.url}): ${r.error}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
