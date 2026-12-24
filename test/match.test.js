// Offline tests for AI match notes. Run with: node --test
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import handler, { _test } from '../api/match.js';
import { _test as searchTest } from '../api/search.js';

const headers = (map) => ({ get: (k) => map[k.toLowerCase()] ?? null });
const page = (html, status = 200) => ({ ok: status < 400, status, headers: headers({ 'content-type': 'text/html' }), text: async () => html });
const json = (data, status = 200) => ({ ok: status < 400, status, headers: headers({ 'content-type': 'application/json' }), json: async () => data, text: async () => JSON.stringify(data) });

const INDEX = [
  { i: 'gh:acme:1', t: 'Junior Designer', c: 'Acme', l: 'San Jose, CA', u: 'https://job-boards.greenhouse.io/acme/jobs/1', p: '2026-12-20' },
  { i: 'gh:acme:2', t: 'Designer', c: 'Acme', l: 'San Jose, CA', u: 'https://job-boards.greenhouse.io/acme/jobs/2', p: '2026-12-20' }
];

const call = (body) => {
  const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return handler({ method: 'POST', headers: { 'x-forwarded-for': '1.2.3.4' }, body }, res).then(() => res);
};
const PROFILE = { jobTitles: 'Junior designer', skills: 'BA Studio Art, Illustrator', city: 'San Jose, CA', workStyle: 'any', commute: '25', jobType: 'any', today: '2026-12-24' };

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'k';
  _test.setIndex(INDEX);
  _test.resetLimits();
  searchTest.setLookup(async () => [{ address: '93.184.216.34', family: 4 }]);
  globalThis.fetch = async (url, opts = {}) => {
    url = String(url);
    if (url === 'https://api.anthropic.com/v1/messages') {
      const body = JSON.parse(opts.body);
      assert.equal(body.model, 'claude-haiku-5-5');
      assert.equal(body.tools, undefined);
      return json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '<jobs>[{"i":0,"title":"Junior Designer","employer":"Acme","location":"San Jose, CA","requirements":"Portfolio","fits_search":true,"group":"meets"}]</jobs><resume>["Add a portfolio link"]</resume>' }] });
    }
    if (url === 'https://job-boards.greenhouse.io/acme/jobs/1') return page('<h1>Junior Designer</h1><button>Apply</button>');
    if (url === 'https://job-boards.greenhouse.io/acme/jobs/2') return { ok: false, status: 302, headers: headers({ location: 'https://job-boards.greenhouse.io/acme?error=true' }), text: async () => '' };
    if (url === 'https://job-boards.greenhouse.io/acme?error=true') return page('<h1>Jobs</h1>');
    if (url === 'https://boards-api.greenhouse.io/v1/boards/acme/jobs') return json({ jobs: [{ id: 1 }] });
    if (url.startsWith('https://boards-api.greenhouse.io/v1/boards/acme/jobs/1')) return json({ id: 1, title: 'Junior Designer', content: 'x'.repeat(300) });
    return json({}, 404);
  };
});

test('re-checks the chosen jobs live and returns Haiku match notes', async () => {
  const res = await call({ ...PROFILE, ids: ['gh:acme:1', 'gh:acme:2'] });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.jobs.map((j) => [j.group, j.title, j.posted]), [['meets', 'Junior Designer', '2026-12-20']]);
  assert.match(res.body.fewerReason, /Checked 2 possible postings: 1 passed every check\. Left out: 1 was closed/);
  assert.deepEqual(res.body.resumeTips, ['Add a portfolio link']);
});

test('only accepts jobs from MatchDesk’s own list, and screens personal details', async () => {
  assert.equal((await call({ ...PROFILE, ids: ['https://evil.example/job'] })).code, 400);
  assert.equal((await call({ ...PROFILE, ids: ['gh:acme:1'], skills: 'call 408-555-1234' })).code, 400);
});
