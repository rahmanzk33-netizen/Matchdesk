// Offline tests for the nightly job collector. Run with: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEmployers, boardFromUrl, keepJob, collect, workdayLocationFilter, DEFAULT_SETTINGS, TIMING } from '../scripts/collect.mjs';

Object.assign(TIMING, { workdayPage: 0, workdayEmployer: 0, retryBase: 0 });

const TODAY = '2026-12-24';
const ago = (n) => new Date(Date.parse(TODAY) - n * 86400000).toISOString();
const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

test('reads employer lines and recognizes each job system', () => {
  const list = parseEmployers(`# note
OLIPOP | https://job-boards.greenhouse.io/olipop/jobs/8235056003
https://jobs.lever.co/avalerehealth
Notion | https://jobs.ashbyhq.com/notion
Visa | https://jobs.smartrecruiters.com/Visa
Target | https://target.wd5.myworkdayjobs.com/en-US/targetcareers/job/x_R1
Embed Co | https://boards.greenhouse.io/embed/job_board?for=embedco
Nope | https://example.com/careers`);
  assert.deepEqual(list.map((e) => [e.name, e.ats, e.token]), [
    ['OLIPOP', 'greenhouse', 'olipop'], ['Avalerehealth', 'lever', 'avalerehealth'], ['Notion', 'ashby', 'notion'],
    ['Visa', 'smartrecruiters', 'Visa'], ['Target', 'workday', 'targetcareers'], ['Embed Co', 'greenhouse', 'embedco'],
    ['Nope', undefined, undefined]
  ]);
  assert.match(list[6].error, /supported/);
  assert.equal(boardFromUrl('https://target.wd5.myworkdayjobs.com/targetcareers').tenant, 'target');
});

test('keeps jobs in the chosen states and U.S. remote jobs, recent enough', () => {
  const s = DEFAULT_SETTINGS;
  assert.equal(keepJob({ title: 'Designer', location: 'San Jose, CA', posted: '2026-12-20' }, s, TODAY), true);
  assert.equal(keepJob({ title: 'Designer', location: 'Austin, TX' }, s, TODAY), false);
  assert.equal(keepJob({ title: 'Designer', location: 'Remote - US', workplace: 'remote' }, s, TODAY), true);
  assert.equal(keepJob({ title: 'Designer', location: 'Remote - United Kingdom' }, s, TODAY), false);
  assert.equal(keepJob({ title: 'Designer', location: 'Oakland, California', posted: '2026-10-01' }, s, TODAY), false);
  assert.equal(keepJob({ title: 'Clerk', location: 'Fremont, CA', old: true }, s, TODAY), false);
  assert.equal(keepJob({ title: 'Clerk', location: '3 Locations' }, s, TODAY), true);
  assert.equal(keepJob({ title: 'Analyst', location: 'Toronto, Canada' }, s, TODAY), false);
});

test('collects from every job system, removes duplicates and reports problems', async () => {
  const employers = parseEmployers(`Acme | https://job-boards.greenhouse.io/acme
Beta | https://jobs.lever.co/beta
Gamma | https://jobs.ashbyhq.com/gamma
Delta | https://jobs.smartrecruiters.com/Delta
Shop | https://shop.wd5.myworkdayjobs.com/External
Broken | https://job-boards.greenhouse.io/broken
Bad link | https://example.com/jobs`);
  const workdayPage = (offset) => ({
    total: offset === 0 ? 25 : 0, // Workday only reports the total on the first page
    jobPostings: Array.from({ length: offset === 0 ? 20 : 5 }, (_, n) => ({
      title: `Store Associate ${offset + n}`, externalPath: `/job/San-Jose-CA/Associate_R${offset + n}`,
      locationsText: 'San Jose, CA', postedOn: n === 0 ? 'Posted 30+ Days Ago' : 'Posted 2 Days Ago', timeType: 'Part time'
    }))
  });
  const calls = [];
  const workdayBodies = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (url === 'https://boards-api.greenhouse.io/v1/boards/acme/jobs') {
      return json({ jobs: [
        { id: 1, title: 'Junior Designer', location: { name: 'San Francisco, CA' }, absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/1', first_published: ago(3) },
        { id: 2, title: 'Engineer', location: { name: 'New York, NY' }, absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/2', first_published: ago(3) },
        { id: 1, title: 'Junior Designer', location: { name: 'San Francisco, CA' }, absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/1', first_published: ago(3) }
      ] });
    }
    if (url.startsWith('https://api.lever.co/v0/postings/beta')) {
      return json([{ id: 'x1', text: 'Production Artist', categories: { location: 'Remote', commitment: 'Full Time' }, workplaceType: 'remote',
        hostedUrl: 'https://jobs.lever.co/beta/x1', createdAt: Date.parse(ago(5)), salaryRange: { min: 30, max: 38, currency: 'USD', interval: 'per-hour-wage' } }]);
    }
    if (url.startsWith('https://api.ashbyhq.com/posting-api/job-board/gamma')) {
      return json({ jobs: [
        { id: 'a', title: 'Brand Designer', location: 'Oakland, CA', workplaceType: 'Hybrid', employmentType: 'FullTime', publishedAt: ago(1), jobUrl: 'https://jobs.ashbyhq.com/gamma/a', compensation: { compensationTierSummary: '$90K – $140K' } },
        { id: 'b', title: 'Hidden', location: 'Oakland, CA', isListed: false, jobUrl: 'https://jobs.ashbyhq.com/gamma/b' }
      ] });
    }
    if (url.startsWith('https://api.smartrecruiters.com/v1/companies/Delta/postings')) {
      return json({ totalFound: 1, content: [{ id: '744000', name: 'Customer Service Rep', location: { city: 'Fremont', region: 'CA' }, releasedDate: ago(2), typeOfEmployment: { label: 'Full-time' } }] });
    }
    if (url === 'https://shop.wd5.myworkdayjobs.com/wday/cxs/shop/External/jobs') {
      const req = JSON.parse(init.body);
      workdayBodies.push(req);
      if (!Object.keys(req.appliedFacets).length) {
        return json({ total: 9000, jobPostings: [], facets: [{ facetParameter: 'locationMainGroup', values: [
          { facetParameter: 'locations', values: [{ descriptor: 'San Jose, CA', id: 'loc-sj', count: 25 }, { descriptor: 'Austin, TX', id: 'loc-atx', count: 900 }] }
        ] }] });
      }
      return json(workdayPage(req.offset));
    }
    if (url === 'https://boards-api.greenhouse.io/v1/boards/broken/jobs') return json({}, 404);
    return json({}, 404);
  };
  const { jobs, report } = await collect(employers, DEFAULT_SETTINGS, TODAY, fetchImpl);
  const byCompany = (c) => jobs.filter((j) => j.c === c);
  assert.equal(byCompany('Acme').length, 1);
  assert.deepEqual(byCompany('Beta')[0], { i: 'lv:beta:x1', t: 'Production Artist', c: 'Beta', l: 'Remote', u: 'https://jobs.lever.co/beta/x1', w: 'remote', p: '2026-12-19', y: 'Full-time', s: '$30 to $38 an hour' });
  assert.equal(byCompany('Gamma').length, 1);
  assert.equal(byCompany('Gamma')[0].w, 'hybrid');
  assert.equal(byCompany('Delta')[0].u, 'https://jobs.smartrecruiters.com/Delta/744000');
  assert.equal(byCompany('Shop').length, 23); // 25 found, 2 older than 30 days dropped
  assert.equal(workdayBodies.length, 3); // one look at the filters, then 2 pages of California jobs
  assert.deepEqual(workdayBodies[1].appliedFacets, { locations: ['loc-sj'] });
  const failed = report.filter((r) => !r.ok).map((r) => r.name).sort();
  assert.deepEqual(failed, ['Bad link', 'Broken']);
  assert.equal(jobs[0].p >= jobs[jobs.length - 1].p || !jobs[jobs.length - 1].p, true);
});

test('finds Workday location filters for the chosen states', () => {
  const facets = [{ facetParameter: 'locations', values: [
    { descriptor: 'US - CA - Fremont', id: 'a' }, { descriptor: 'Oakland, California', id: 'b' },
    { descriptor: 'Remote - United States', id: 'c' }, { descriptor: 'Canada', id: 'd' }, { descriptor: 'Dallas, TX', id: 'e' }
  ] }];
  assert.deepEqual(workdayLocationFilter(facets, DEFAULT_SETTINGS), { locations: ['a', 'b', 'c'] });
  assert.equal(workdayLocationFilter([], DEFAULT_SETTINGS), null);
});

test('waits and retries when a job system says too many requests', async () => {
  let tries = 0;
  const fetchImpl = async () => {
    tries += 1;
    if (tries < 3) return { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}) };
    return json({ jobs: [{ id: 9, title: 'Designer', location: { name: 'San Jose, CA' }, absolute_url: 'https://job-boards.greenhouse.io/z/jobs/9' }] });
  };
  const { jobs, report } = await collect(parseEmployers('Z | https://job-boards.greenhouse.io/z'), DEFAULT_SETTINGS, TODAY, fetchImpl);
  assert.equal(tries, 3);
  assert.equal(report[0].ok, true);
  assert.equal(jobs.length, 1);
});
