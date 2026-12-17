// Read-only check against the public API behind starcineplex.com (api.kichole.com).
// Only public GET reads. Never calls lock-seats, payments, queue or bookings.
const API = process.env.API_BASE || 'https://api.kichole.com';
const ORG_ID = '0ab00001-0000-0000-0000-000000000001'; // STAR Cineplex
const MOVIE = /doomsday/i;
const VENUE = new RegExp(process.env.BRANCH || 'centrepoint', 'i');
const MAX_DATES = 10;
const SHOW_DATE = process.env.SHOW_DATE || ''; // e.g. 2026-12-21: only shows on this day count
// Preferred show goes first in the alert, e.g. PREFER_TIME=13:45 PREFER_FORMAT=3D.
const PREFER_TIME = process.env.PREFER_TIME || '';
const PREFER_FORMAT = process.env.PREFER_FORMAT || '';
const PREFER_SEATS = process.env.PREFER_SEATS || '';
const isPreferred = s => !!PREFER_TIME && String(s.time || '').slice(0, 5) === PREFER_TIME
  && (!PREFER_FORMAT || String(s.format || '').toUpperCase() === PREFER_FORMAT.toUpperCase());

// Responses may be a bare array or wrapped in { items | data | results | value }.
const asList = d => (Array.isArray(d) ? d : d && [d.items, d.data, d.results, d.value].find(Array.isArray)) || null;
// Names are often { bn, en } objects.
const txt = v => (typeof v === 'string' ? v : v && typeof v === 'object' ? v.en || v.bn || '' : '');

function dhakaDate(offsetDays = 0, from = new Date()) {
  const d = new Date(from.getTime() + offsetDays * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' }); // YYYY-MM-DD
}

function datesToCheck(releaseDate, now = new Date()) {
  const out = [];
  const lastFromRelease = releaseDate ? new Date(`${releaseDate}T12:00:00+06:00`).getTime() + 2 * 86400000 : 0;
  for (let i = 0; i < MAX_DATES; i++) {
    const day = dhakaDate(i, now);
    if (i > 2 && new Date(`${day}T12:00:00+06:00`).getTime() > lastFromRelease) break;
    out.push(day);
  }
  return out;
}

function isBookable(s, today) {
  if (/cancel|closed|draft|ended|archiv|sold|review|pending|reject/i.test(String(s.status || ''))) return false;
  if (today && s.date && String(s.date).slice(0, 10) < today) return false; // past show
  if (/^counter$/i.test(String(s.effectiveSalesChannel || ''))) return false; // not sold online
  // availableSeats is seats left; onlineSeats is the hall's online allotment, so only a fallback.
  if (typeof s.availableSeats === 'number') return s.availableSeats > 0;
  if (typeof s.onlineSeats === 'number') return s.onlineSeats > 0;
  return /open|active|scheduled|sale|published|live/i.test(String(s.status || ''));
}

async function getJson(fetchFn, path, log) {
  const r = await fetchFn(API + path, { headers: { accept: 'application/json' } });
  const body = await r.text();
  log(path, r.status, body);
  if (!r.ok) throw new Error(`${path} returned HTTP ${r.status}`);
  try { return JSON.parse(body); } catch { throw new Error(`${path} did not return JSON (Cloudflare page?)`); }
}

// Returns { status: OPEN | NOT_OPEN | ERROR, detail, nowShowing? }.
async function checkViaApi(fetchFn, log = () => {}, now = new Date()) {
  try {
    const movies = asList(await getJson(fetchFn, `/catalog/api/movies?orgId=${ORG_ID}`, log));
    if (!movies) return { status: 'ERROR', detail: 'Movies response not recognised' };
    const movie = movies.find(m => MOVIE.test(m.slug || '') || MOVIE.test(txt(m.title)));
    if (!movie) return { status: 'NOT_OPEN', detail: 'Avengers: Doomsday is not listed yet' };

    const venues = asList(await getJson(fetchFn, `/catalog/api/venues?orgId=${ORG_ID}`, log));
    const venue = venues && venues.find(v => VENUE.test(txt(v.name)) || VENUE.test(v.slug || ''));
    if (!venue) return { status: 'ERROR', detail: 'Centrepoint, Uttara not found in the venues list' };

    const base = `/inventory/api/shows?orgId=${ORG_ID}&movieId=${movie.id}&venueId=${venue.id}`;
    let shows = [];
    try { shows = asList(await getJson(fetchFn, base, log)) || []; } catch { shows = []; }
    if (!shows.length) {
      let failures = 0;
      const dates = datesToCheck(movie.localReleaseDate || movie.releaseDate, now);
      for (const date of dates) {
        try { shows.push(...(asList(await getJson(fetchFn, `${base}&date=${date}`, log)) || [])); } catch { failures++; }
      }
      if (failures === dates.length) return { status: 'ERROR', detail: 'Shows endpoint failed for every date' };
    }
    // The server may ignore filters, so check movie and venue here too.
    const mine = shows.filter(s => (!s.movieId || s.movieId === movie.id) && (!s.venueId || s.venueId === venue.id)
      && (!SHOW_DATE || String(s.date || '').slice(0, 10) === SHOW_DATE));
    const today = dhakaDate(0, now);
    const open = mine.filter(s => isBookable(s, today));
    if (open.length) {
      const sorted = [...open.filter(isPreferred), ...open.filter(s => !isPreferred(s))];
      const list = sorted.map(s => {
        const url = `https://starcineplex.com/shows/${s.id}/seats`;
        const seats = typeof s.availableSeats === 'number' ? `, ${s.availableSeats} seats left` : '';
        const star = isPreferred(s) ? `⭐ YOUR SHOW: ` : '';
        const pick = isPreferred(s) && PREFER_SEATS ? `\nPick ${PREFER_SEATS}` : '';
        return { id: s.id, url, time: String(s.time || '').slice(0, 5), format: s.format || '', seats: s.availableSeats, preferred: isPreferred(s), block: `${star}${String(s.date || '').slice(0, 10)} ${s.time || ''} ${s.format || ''}${seats}${pick}\nShow ID: ${s.id}\n${url}` };
      });
      const lines = list.map(x => x.block);
      if (PREFER_TIME && !open.some(isPreferred)) {
        const why = mine.some(isPreferred) ? 'sold out' : 'not listed';
        lines.unshift(`Your show (${PREFER_TIME} ${PREFER_FORMAT}): ${why}. Other Centrepoint shows with seats:`);
      }
      return { status: 'OPEN', detail: lines.join('\n\n'), shows: list };
    }
    const soldOut = mine.length ? ` (${mine.length} show(s) listed, none bookable)` : '';
    return { status: 'NOT_OPEN', detail: `No bookable Centrepoint shows${SHOW_DATE ? ` on ${SHOW_DATE}` : ''} yet${soldOut}`, nowShowing: movie.isNowShowing === true };
  } catch (e) {
    return { status: 'ERROR', detail: e.message };
  }
}

module.exports = { checkViaApi, datesToCheck, isBookable, asList, txt };
