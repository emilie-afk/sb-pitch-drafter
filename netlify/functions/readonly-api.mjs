// GET /api/readonly/v1[/...] — read-only API for the management dashboard's server (contract: netlify/lib/readonly-api.mjs).
//
// Reports the media-query tracker the app already reads (server-only SHEET_CSV_URL, parsed by lib/tracker.mjs exactly
// as /api/sheet does), including the stored brand-fit assessments. It never drafts, never assesses, never calls the
// model and never writes to the sheet. Pitch drafts are not stored by the app, so there are none to report.
//
// Fields deliberately NOT returned (contact data; field access not yet decided): contact email and journalist name.
import { sheetConfig } from '../lib/config.mjs';
import { csvToMessages } from '../lib/tracker.mjs';
import { fetchText } from '../lib/upstream.mjs';
import { createReadonlyApi, paginate, unavailable, notFound } from '../lib/readonly-api.mjs';

const SHEET_HOSTS = ['docs.google.com', '*.googleusercontent.com'];   // same allowlist as /api/sheet
export const app = {
  id: 'sb-pitch-drafter', name: 'Daily Pitch Drafter', url: 'https://sb-pitch-drafter.netlify.app/',
  notes: ['Pitch drafts are shown in the browser only and are not stored.', 'Contact email and journalist name are withheld pending a field-access decision.'],
};

const hash = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** Date Posted as YYYY-MM-DD when it is unambiguous (YYYY-MM-DD or M/D/YYYY); otherwise null. */
export function postedDate(s) {
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s || '');
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  m = /^([A-Za-z]{3})[a-z]* (\d{1,2}),? (\d{4})/.exec(s || '');
  if (m && MONTHS[m[1].toLowerCase()]) return `${m[3]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}
const fit = (v) => (v === 'Y' || v === 'YES' ? 'yes' : v === 'N' || v === 'NO' ? 'no' : v ? 'other' : null);
const t = (v, n) => (v ? String(v).slice(0, n) : null);

async function toRecord(m) {
  const id = m.queryId ? `q:${m.queryId.slice(0, 100)}` : `row:${await hash([m.date, m.outlet, m.summary].join('|'))}`;
  const assessed = !!(m.sbFit || m.ptsFit);
  return {
    id,
    query_id: t(m.queryId, 100), source: t(m.source, 40),
    date_posted: t(m.date, 40), date_posted_iso: postedDate(m.date),
    deadline: t(m.deadlineDate, 60), deadline_time: t(m.deadlineTime, 40), deadline_timezone: t(m.tz, 60),
    publication: t(m.outlet, 200), publication_url: /^https?:\/\//i.test(m.website || '') ? t(m.website, 500) : null,
    topic: t(m.summary, 500), category: t(m.category, 100),
    assessment: { status: assessed ? 'assessed' : 'not_assessed', fit_to_pitch: fit(m.fitToPitch), succulents_box_fit: fit(m.sbFit), photos_to_sketches_fit: fit(m.ptsFit), assessed_at: t(m.assessedAt, 40) },
    _detail: { query_text: t(m.queryText, 8000), succulents_box_reason: t(m.sbReason, 2000), photos_to_sketches_reason: t(m.ptsReason, 2000) },
  };
}
const strip = ({ _detail, ...r }) => r;

export async function readTracker(fetcher = fetchText) {
  const cfg = sheetConfig();
  if (!cfg.ok) throw unavailable('The tracker source is not configured.');
  let res;
  try { res = await fetcher(cfg.url, { allow: SHEET_HOSTS, maxBytes: cfg.maxBytes, deadline: Date.now() + Math.min(cfg.budgetMs, 7000) }); }
  catch { throw unavailable('The tracker could not be read.'); }
  if (!res || !res.ok) throw unavailable('The tracker could not be read.');
  return Promise.all(csvToMessages(res.text).map(toRecord));   // newest first, as in the app
}

export function buildHandler(fetcher) {
  return createReadonlyApi({
    app,
    otherSecrets: ['APP_PASSWORD', 'SESSION_SECRET', 'ASSESSMENT_SECRET', 'ASSESSMENT_SECRET_NEXT', 'ANTHROPIC_API_KEY'],
    datasets: {
      queries: {
        description: 'Media queries in the tracker, newest first, with their stored brand-fit assessment.',
        pollMinutes: 60, cacheMs: 5 * 60_000,
        query: {
          params: { source: { re: /^[A-Za-z0-9 _-]{1,40}$/ }, assessed: { values: ['yes', 'no'] }, fit: { values: ['succulents_box', 'photos_to_sketches', 'either'] } },
          dates: { maxDays: 366 }, page: { default: 100, max: 500 },
        },
        list: async ({ query }) => {
          let rows = await readTracker(fetcher);
          const f = query.filters, reasons = [];
          if (f.source) rows = rows.filter((r) => (r.source || '').toLowerCase() === f.source.toLowerCase());
          if (f.assessed) rows = rows.filter((r) => (r.assessment.status === 'assessed') === (f.assessed === 'yes'));
          if (f.fit) rows = rows.filter((r) => (f.fit !== 'photos_to_sketches' && r.assessment.succulents_box_fit === 'yes') || (f.fit !== 'succulents_box' && r.assessment.photos_to_sketches_fit === 'yes'));
          if (query.from) {
            const undated = rows.filter((r) => !r.date_posted_iso).length;
            rows = rows.filter((r) => r.date_posted_iso && r.date_posted_iso >= query.from && r.date_posted_iso <= query.to);
            if (undated) reasons.push('rows_without_readable_date_excluded_by_date_filter');
          }
          const { page, pagination } = paginate(rows.map(strip), query);
          return { data: page, pagination, status: reasons.length ? 'partial' : undefined, status_reasons: reasons };
        },
        detail: async (_ctx, id) => {
          const r = (await readTracker(fetcher)).find((x) => x.id === id);
          if (!r) throw notFound();
          return { data: { ...strip(r), ...r._detail } };
        },
      },
    },
  });
}

export const readonlyHandler = buildHandler();
export default async (req) => readonlyHandler(req, process.env);
export const config = { path: ['/api/readonly/v1', '/api/readonly/v1/*'] };
