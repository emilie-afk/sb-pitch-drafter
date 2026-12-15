// Read-only API: tracker queries (synthetic fixture only). Never drafts, assesses or writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildHandler, config, postedDate } from '../netlify/functions/readonly-api.mjs';

const CSV = readFileSync(new URL('./fixtures/tracker.csv', import.meta.url), 'utf8');
const TOKEN = 'synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa';
const env = { READONLY_API_ENABLED: 'true', READONLY_API_TOKEN: TOKEN, APP_PASSWORD: 'synthetic-app-password-zzzzzzzzzzzzzzzzzzzzzz', ASSESSMENT_SECRET: 'synthetic-assessment-secret-yyyyyyyyyyyyyyyy' };
process.env.SHEET_CSV_URL = 'https://docs.google.com/spreadsheets/d/SYNTHETIC_SHEET_ID_0123456789/export?format=csv';

function fetcher(text = CSV, { fail = false } = {}) {
  const calls = [];
  const f = async (url, opts) => { calls.push({ url, method: opts.method || 'GET' }); if (fail) throw new Error('down'); return { ok: true, status: 200, text }; };
  f.calls = calls; return f;
}
const call = async (f, p, token = TOKEN) => { const r = await buildHandler(f)(new Request('https://example.test/api/readonly/v1' + p, { headers: { authorization: 'Bearer ' + token } }), env); return { r, j: await r.json() }; };

test('mounted on the read-only path', () => assert.deepEqual(config.path, ['/api/readonly/v1', '/api/readonly/v1/*']));

test('lists queries newest first with allowlisted fields; contact data withheld', async () => {
  const f = fetcher();
  const { r, j } = await call(f, '/datasets/queries');
  assert.equal(r.status, 200);
  assert.ok(j.data.length >= 3);
  const ids = j.data.map((x) => x.id).filter((x) => x.startsWith('q:'));
  assert.deepEqual(ids, ['q:q-3', 'q:q-2', 'q:q-1'], 'newest first, as in the app');
  const q1 = j.data.find((x) => x.id === 'q:q-1');
  assert.deepEqual(Object.keys(q1).sort(), ['assessment', 'category', 'date_posted', 'date_posted_iso', 'deadline', 'deadline_time', 'deadline_timezone', 'id', 'publication', 'publication_url', 'query_id', 'source', 'topic']);
  const text = JSON.stringify(j);
  assert.ok(!text.includes('writer@example.com') && !text.includes('Pat Doe'), 'no contact email or journalist name');
  assert.deepEqual(q1.assessment, { status: 'assessed', fit_to_pitch: 'yes', succulents_box_fit: 'yes', photos_to_sketches_fit: 'no', assessed_at: '2026-10-01T10:00' });
  assert.equal(j.data.find((x) => x.id === 'q:q-2').assessment.status, 'not_assessed');
  assert.ok(f.calls.every((c) => c.method === 'GET' && c.url.startsWith('https://docs.google.com/')));
});

test('filters, detail and not found', async () => {
  const f = fetcher();
  assert.deepEqual((await call(f, '/datasets/queries?source=SOS')).j.data.map((x) => x.id), ['q:q-2']);
  assert.ok((await call(f, '/datasets/queries?assessed=no')).j.data.every((x) => x.assessment.status === 'not_assessed'));
  assert.deepEqual((await call(f, '/datasets/queries?fit=photos_to_sketches')).j.data.map((x) => x.id), ['q:q-3']);
  const d = (await call(f, '/datasets/queries/q%3Aq-1')).j;
  assert.match(d.data.query_text, /under \$50/); assert.equal(d.data.email, undefined);
  assert.equal((await call(f, '/datasets/queries/q%3Anope')).r.status, 404);
});

test('date filter keeps only readable dates and says so', async () => {
  const { j } = await call(fetcher(), '/datasets/queries?from=2026-10-02&to=2026-10-02');
  assert.deepEqual(j.data.map((x) => x.id).sort(), ['q:q-2', 'q:q-3']);
  assert.equal(j.status, 'partial'); assert.deepEqual(j.status_reasons, ['rows_without_readable_date_excluded_by_date_filter']);
  assert.equal(postedDate('10/2/2026'), '2026-10-02'); assert.equal(postedDate('Oct 2, 2026'), '2026-10-02'); assert.equal(postedDate('soon'), null);
});

test('empty sheet is empty; unreadable sheet is 503; other secrets are not credentials', async () => {
  const e = (await call(fetcher('Date Posted,Topic\n'), '/datasets/queries')).j;
  assert.equal(e.status, 'empty'); assert.deepEqual(e.data, []);
  const { r, j } = await call(fetcher('', { fail: true }), '/datasets/queries');
  assert.equal(r.status, 503); assert.equal(j.error.code, 'source_unavailable');
  assert.equal((await call(fetcher(), '/datasets/queries', env.ASSESSMENT_SECRET)).r.status, 401);
  assert.equal((await call(fetcher(), '/datasets/queries', env.APP_PASSWORD)).r.status, 401);
});
