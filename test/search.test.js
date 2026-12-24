// Offline tests with simulated Claude and employer responses. Run with: node --test
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import handler, { _test } from '../api/search.js';

const TODAY = '2026-12-23';
const daysAgo = (n) => new Date(Date.parse(TODAY) - n * 86400000).toISOString();

const headers = (map) => ({ get: (k) => map[k.toLowerCase()] ?? null });
const page = (html, status = 200) => ({ ok: status < 400, status, headers: headers({ 'content-type': 'text/html; charset=utf-8' }), text: async () => html, json: async () => { throw new Error('not json'); } });
const redirect = (location) => ({ ok: false, status: 302, headers: headers({ location }), text: async () => '', json: async () => ({}) });
const json = (data, status = 200) => ({ ok: status < 400, status, headers: headers({ 'content-type': 'application/json' }), json: async () => data, text: async () => JSON.stringify(data) });

const CANDIDATES = [
  { title: 'Junior Graphic Designer', employer: 'Acme', url: 'https://job-boards.greenhouse.io/acme/jobs/111111', list_url: '' },
  { title: 'Graphic Designer', employer: 'Acme', url: 'https://job-boards.greenhouse.io/acme/jobs/222222', list_url: '' },
  { title: 'Production Designer', employer: 'Beta', url: 'https://jobs.lever.co/beta/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', list_url: '' },
  { title: 'Junior Designer', employer: 'Acme Corp', url: 'https://acme.wd5.myworkdayjobs.com/en-US/External/job/San-Jose-CA/Junior-Designer_R12345', list_url: '' },
  { title: 'Junior Visual Designer', employer: 'SmallCo', url: 'https://www.smallco.com/careers/junior-visual-designer', list_url: 'https://www.smallco.com/careers' },
  { title: 'Designer', employer: 'NoList Inc', url: 'https://www.nolist.com/jobs/designer', list_url: '' },
  { title: 'Made-up Designer', employer: 'Nowhere', url: 'https://www.notinsearch.com/jobs/123456', list_url: '' },
  { title: 'Designer', employer: 'Board', url: 'https://www.indeed.com/viewjob?jk=1', list_url: '' }
];
// Every link except the made-up one appeared in Claude's search results.
const SEARCH_RESULTS = CANDIDATES.filter((c) => !c.url.includes('notinsearch'))
  .flatMap((c) => [c.url, c.list_url]).filter(Boolean).map((url) => ({ type: 'web_search_result', url, title: 't' }));

let opened = [];

function employerSites(url, opts = {}) {
  opened.push(url);
  const c = CANDIDATES;
  if (url === c[0].url) return page('<h1>Junior Graphic Designer</h1><button>Apply</button>');
  if (url === c[1].url) return redirect('https://job-boards.greenhouse.io/acme?error=true');
  if (url === 'https://job-boards.greenhouse.io/acme?error=true') return page('<h1>Jobs at Acme</h1>');
  if (url === c[2].url) return page('<div id="app"></div>');
  if (url === c[3].url) return page('<div id="wd"></div>');
  if (url === c[4].url) return page('<h1>Junior Visual Designer</h1><p>Posted December 15, 2026</p><a>Apply now</a>');
  if (url === 'https://www.smallco.com/careers') return page('<a href="/careers/junior-visual-designer">Junior Visual Designer</a>');
  if (url === c[5].url) return page('<h1>Designer</h1><a>Apply</a>');
  if (url === 'https://boards-api.greenhouse.io/v1/boards/acme/jobs') return json({ jobs: [{ id: 111111 }] });
  if (url.startsWith('https://boards-api.greenhouse.io/v1/boards/acme/jobs/111111')) {
    return json({ id: 111111, title: 'Junior Graphic Designer', location: { name: 'Remote (US)' }, first_published: daysAgo(10),
      content: '&lt;p&gt;Design social posts. ' + 'x'.repeat(300) + '&lt;/p&gt;', pay_input_ranges: [{ min_cents: 6000000, max_cents: 7500000, currency_type: 'USD' }] });
  }
  if (url.startsWith('https://api.lever.co/v0/postings/beta')) {
    return json([{ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', text: 'Production Designer', categories: { location: 'San Jose' },
      createdAt: Date.parse(daysAgo(40)), applyUrl: 'https://jobs.lever.co/beta/x/apply', descriptionPlain: 'y'.repeat(300) }]);
  }
  if (url === 'https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/External/job/San-Jose-CA/Junior-Designer_R12345') {
    return json({ jobPostingInfo: { title: 'Junior Designer', location: 'San Jose, CA', postedOn: 'Posted 3 Days Ago',
      startDate: daysAgo(3).slice(0, 10), canApply: true, jobReqId: 'R12345', jobDescription: '<p>' + 'z'.repeat(300) + '</p>' } });
  }
  if (url === 'https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/External/jobs') {
    return json({ jobPostings: [{ externalPath: '/job/San-Jose-CA/Junior-Designer_R12345', bulletFields: ['R12345'] }] });
  }
  return json({}, 404);
}

function claudeReply(body) {
  if (body.tools) {
    return json({ stop_reason: 'end_turn', content: [
      { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'junior graphic designer San Jose' } },
      { type: 'web_search_tool_result', tool_use_id: 's1', content: SEARCH_RESULTS },
      { type: 'text', text: `<candidates>${JSON.stringify(CANDIDATES)}</candidates>` }
    ] });
  }
  const jobs = [
    { i: 0, title: 'Junior Graphic Designer', employer: 'Acme', location: 'Remote (US)', requirements: 'Portfolio, Adobe CC', fits_search: true, group: 'meets' },
    { i: 1, title: 'Production Designer', employer: 'Beta', location: 'Hybrid, San Jose', requirements: 'InDesign', fits_search: true, group: 'meets' },
    { i: 2, title: 'Junior Designer', employer: 'Acme Corp', location: 'San Jose, CA', requirements: '2 years, Figma', fits_search: true, group: 'stretch', missing: '2 years of experience' },
    { i: 3, title: 'Junior Visual Designer', employer: 'SmallCo', location: 'Remote (US)', pay: '$25 an hour', requirements: 'Figma', posted_on_page: '2026-12-15', fits_search: true, group: 'meets' },
    { i: 4, title: 'Designer', employer: 'NoList Inc', location: 'San Jose, CA', requirements: '3 years', fits_search: true, group: 'stretch', missing: 'More experience' }
  ];
  return json({ stop_reason: 'end_turn', content: [{ type: 'text', text: `<jobs>${JSON.stringify(jobs)}</jobs><resume>["Add a portfolio link"]</resume>` }] });
}

function call(body, ip = '1.1.1.1') {
  const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return handler({ method: 'POST', headers: { 'x-forwarded-for': ip }, body }, res).then(() => res);
}

const SEARCH = { skills: 'Graphic design, Adobe, BA Studio Art', jobTitles: 'Junior graphic designer', city: 'San Jose, CA', workStyle: 'hybrid', commute: '25', jobType: 'any', count: '10', extra: '', today: TODAY };

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'test-key';
  opened = [];
  _test.resetLimits();
  _test.setLookup(async (host) => [{ address: host.includes('internal-test') ? '10.0.0.7' : '93.184.216.34', family: 4 }]);
  globalThis.fetch = async (url, opts = {}) => {
    url = String(url);
    if (url === 'https://api.anthropic.com/v1/messages') return claudeReply(JSON.parse(opts.body));
    return employerSites(url, opts);
  };
});

test('lists only jobs that pass every check, sorted and labeled', async () => {
  const res = await call(SEARCH);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.jobs.map((j) => [j.group, j.employer, j.posted, Boolean(j.check)]), [
    ['meets', 'Acme', '2026-12-13', false],
    ['meets', 'SmallCo', '2026-12-15', false],
    ['stretch', 'Acme Corp', '2026-12-20', false],
    ['stretch', 'NoList Inc', 'date not shown', true]
  ]);
  assert.match(res.body.jobs[3].check, /not confirmed on the employer’s job list/);
  assert.equal(res.body.jobs[0].pay, '$60,000 to $75,000');
  assert.equal(res.body.verifiedOn, TODAY);
  assert.match(res.body.fewerReason, /Found 6 possible postings: 3 passed every check, 1 was partly checked\. Left out: 1 was closed/);
  assert.deepEqual(res.body.resumeTips, ['Add a portfolio link']);
});

test('never opens links that did not come from the web search or that are job boards', async () => {
  await call(SEARCH);
  assert.ok(!opened.some((u) => u.includes('notinsearch.com')));
  assert.ok(!opened.some((u) => u.includes('indeed.com')));
});

test('blocks private addresses and unsafe redirects', async () => {
  assert.equal(await _test.publicHost('localhost'), false);
  assert.equal(await _test.publicHost('10.1.2.3'), false);
  assert.equal(await _test.publicHost('db.internal-test.com'), false);
  assert.equal(await _test.publicHost('jobs.example.com'), true);
  globalThis.fetch = async (url) => (String(url) === 'https://jobs.example.com/a' ? redirect('https://127.0.0.1/admin') : page('ok'));
  await assert.rejects(_test.guardedFetch('https://jobs.example.com/a'), /Blocked destination/);
  await assert.rejects(_test.guardedFetch('http://jobs.example.com/a'), /Blocked destination/);
});

test('rejects personal details and missing fields', async () => {
  assert.equal((await call({ ...SEARCH, skills: 'Call me at 408-555-1234' })).code, 400);
  assert.equal((await call({ ...SEARCH, city: '' })).code, 400);
});

test('limits each visitor to five searches an hour', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call(SEARCH, '9.9.9.9')).code, 200);
  assert.equal((await call(SEARCH, '9.9.9.9')).code, 429);
  assert.equal((await call(SEARCH, '8.8.8.8')).code, 200);
});

test('shows a clear message when API credits or the monthly limit run out', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}' });
  const res = await call(SEARCH);
  assert.equal(res.code, 503);
  assert.match(res.body.error, /search budget/);
});

test('a blocked page counts as checked only when the employer job system confirms it', async () => {
  globalThis.fetch = async (url) => {
    url = String(url);
    if (url === 'https://job-boards.greenhouse.io/acme/jobs/333333') return page('Access denied', 403);
    if (url === 'https://boards-api.greenhouse.io/v1/boards/acme/jobs') return json({ jobs: [{ id: 333333 }] });
    if (url.startsWith('https://boards-api.greenhouse.io/v1/boards/acme/jobs/333333')) {
      return json({ id: 333333, title: 'Designer', first_published: daysAgo(2), content: 'x'.repeat(300) });
    }
    if (url === 'https://www.blockedco.com/jobs/designer') return page('Access denied', 403);
    return json({}, 404);
  };
  const confirmed = await _test.verifyCandidate({ title: 'Designer', url: 'https://job-boards.greenhouse.io/acme/jobs/333333' }, TODAY);
  assert.equal(confirmed.ok, true);
  const unconfirmed = await _test.verifyCandidate({ title: 'Designer', url: 'https://www.blockedco.com/jobs/designer', list_url: 'https://www.blockedco.com/jobs' }, TODAY);
  assert.equal(unconfirmed.ok, true);
  assert.equal(unconfirmed.level, 'unchecked'); // shown as "couldn't check automatically", not dropped
});

test('allows harmless redirects but not redirects to a general page', () => {
  assert.equal(_test.redirectedAway('https://co.com/careers/junior-designer', 'https://co.com/en-us/careers/junior-designer'), false);
  assert.equal(_test.redirectedAway('https://co.com/careers/junior-designer', 'https://co.com/careers'), true);
});

test('jobs whose site blocked the check are shown as unchecked, unless clearly too old', async () => {
  const { uncheckedCards } = await import('../api/search.js');
  const cards = uncheckedCards([
    { url: 'https://www.blockedco.com/jobs/designer', feed: {}, candidate: { title: 'Designer', employer: 'BlockedCo' } },
    { url: 'https://www.oldco.com/jobs/1', feed: { posted: '2026-10-01' }, candidate: { title: 'Old job', employer: 'OldCo' } }
  ], TODAY);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].group, 'unchecked');
  assert.match(cards[0].check, /blocked automated checks/);
});

test('the wider search asks Claude to check employers in the matching field first', async () => {
  const data = { categories: [
    { keywords: 'caregiver|home care', employers: ['CareCo', 'HomeHelp'] },
    { keywords: 'security|guard', employers: ['GuardCo'] }
  ] };
  assert.deepEqual(_test.pickPriority(data, 'Caregiver', ''), ['CareCo', 'HomeHelp']);
  assert.deepEqual(_test.pickPriority(data, 'Graphic designer', ''), []);
  let prompt = '';
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === 'https://api.anthropic.com/v1/messages') {
      const body = JSON.parse(opts.body);
      if (body.tools) prompt = body.messages[0].content;
    }
    return real(url, opts);
  };
  await call({ ...SEARCH, jobTitles: 'Caregiver' });
  assert.match(prompt, /Local employers to check first.*DaVita/);
});
