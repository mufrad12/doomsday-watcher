// Checks Star Cineplex showtimes for bookable Avengers: Doomsday shows at one branch,
// then alerts by Telegram and email. Result is OPEN, NOT_OPEN or BLOCKED/ERROR.
const fs = require('fs');
const { chromium } = require('playwright');
const nodemailer = require('nodemailer');
const { checkViaApi } = require('./api');

const URL = process.env.TARGET_URL || 'https://www.starcineplex.com/showtimes';
const MOVIE = /doomsday/i;
const BRANCH = new RegExp(process.env.BRANCH || 'centrepoint', 'i');
const STATE_FILE = 'state/state.json';
const SHOW_DATE = process.env.SHOW_DATE || ''; // only shows on this day count, e.g. 2026-12-21
const DAY_LABEL = SHOW_DATE ? new Date(`${SHOW_DATE}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' }) : ''; // "Mon 21 Dec"
const OPEN_KEY = SHOW_DATE ? `alertedOpen_${SHOW_DATE}` : 'alertedOpen';
const FOR_DAY = DAY_LABEL ? ` ${DAY_LABEL}` : '';
const ERROR_ALERT_GAP_MS = 6 * 60 * 60 * 1000;
const REPEAT_KEY = `repeatsLeft_${SHOW_DATE || 'any'}`; // Telegram reminders still to send for your show
const LAST_KEY = `lastOpenAlertAt_${SHOW_DATE || 'any'}`;
const REPEAT_GAP_MS = 100 * 1000; // checks run every 2 min; never remind twice within 100 s

// "13:45" -> "1:45 PM"; anything else (such as "4:00 PM" from the page) is kept as is.
const t12 = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? `${(+m[1] % 12) || 12}:${m[2]} ${+m[1] < 12 ? 'AM' : 'PM'}` : (t || ''); };
const showLine = s => `${s.preferred ? '⭐ ' : ''}${t12(s.time)} ${s.format || ''}${typeof s.seats === 'number' ? `, ${s.seats} seats` : ''}`.replace(/\s+/g, ' ').trim();
const subjectFor = (kind, list) => {
  const top = list.find(s => s.preferred) || list[0];
  const more = list.length > 1 ? ` (+${list.length - 1} more)` : '';
  return `${kind}: Doomsday${FOR_DAY}${top && top.time ? ` ${showLine(top)}${more}` : ''}, Centrepoint, Uttara`;
};

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(s) {
  fs.mkdirSync('state', { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

async function sendTelegram(text, bookUrl) {
  const { TELEGRAM_BOT_TOKEN: t, TELEGRAM_CHAT_ID: c } = process.env;
  if (!t || !c) return console.log('Telegram not configured, skipped');
  // Telegram rejects messages over 4096 characters; the email keeps the full list.
  if (text.length > 4000) text = text.slice(0, text.lastIndexOf('\n\n', 3900)) + '\n\n...more shows, full list in your email.';
  const msg = { chat_id: c, text };
  if (bookUrl) msg.reply_markup = { inline_keyboard: [[{ text: 'Book on Star Cineplex', url: bookUrl }]] };
  const send = m => fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(m),
  });
  let r = await send(msg);
  if (!r.ok && msg.reply_markup) { // never lose the alert over the button
    console.error(`Telegram refused the button (${r.status}: ${await r.text()}), resending without it`);
    delete msg.reply_markup;
    r = await send(msg);
  }
  if (!r.ok) throw new Error(`Telegram ${r.status}: ${await r.text()}`);
  console.log('Telegram sent');
}

async function sendEmail(subject, text) {
  const { GMAIL_USER: u, GMAIL_APP_PASSWORD: p, ALERT_EMAIL: to } = process.env;
  if (!u || !p || !to) return console.log('Email not configured, skipped');
  const mail = nodemailer.createTransport({ service: 'gmail', auth: { user: u, pass: p } });
  await mail.sendMail({ from: `"Doomsday Watcher" <${u}>`, to, subject, text });
  console.log('Email sent');
}

async function alertAll(subject, text, bookUrl) {
  const results = await Promise.allSettled([sendTelegram(`${subject}\n\n${text}`, bookUrl), sendEmail(subject, text)]);
  results.filter(r => r.status === 'rejected').forEach(r => console.error('Alert failed:', r.reason.message));
}

// Clicks the branch button (e.g. "Centrepoint, Uttara CPU") if it is there.
async function selectBranch(page) {
  const btn = page.locator('button').filter({ hasText: BRANCH }).first();
  if (!(await btn.count())) return false;
  await btn.click({ timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(3000);
  return true;
}

// Inside the branch's block (the <li> holding its <h2>), find the movie's card
// (h3 link to /movies/...) and collect its showtime links (/shows/<id>/seats).
async function scanBranch(page) {
  return page.evaluate(([branchSrc, movieSrc]) => {
    const branch = new RegExp(branchSrc, 'i');
    const movie = new RegExp(movieSrc, 'i');
    const h2 = [...document.querySelectorAll('h2')].find(h => branch.test(h.textContent));
    const block = h2 && h2.closest('li');
    if (!block) return { branchFound: false, shows: [] };
    const shows = [];
    for (const a of block.querySelectorAll('h3 a[href*="/movies/"]')) {
      if (!movie.test(a.textContent) && !movie.test(a.getAttribute('href'))) continue;
      const card = a.closest('li') || a.parentElement;
      for (const s of card.querySelectorAll('a[href*="/shows/"]')) {
        const time = (s.innerText.match(/\d{1,2}:\d{2}\s?(AM|PM)/i) || [''])[0];
        shows.push({ title: a.innerText.split('\n')[0].trim(), time, url: s.href });
      }
    }
    return { branchFound: true, shows };
  }, [BRANCH.source, MOVIE.source]);
}

async function checkPage() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  try {
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    // Wait up to 45 s for Cloudflare's "Just a moment..." page to clear.
    await page.waitForFunction(() => !/just a moment/i.test(document.title), null, { timeout: 45000 })
      .catch(() => {});
    await page.waitForTimeout(5000);
    if (/just a moment/i.test(await page.title())) return { status: 'BLOCKED', detail: 'Cloudflare check did not clear' };
    const branchSelected = await selectBranch(page);
    const dateButtons = page.locator('button').filter({ hasText: /^\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s*\d{1,2}/ });
    const dates = Math.max(1, Math.min(await dateButtons.count(), 7));
    let branchSeen = false;
    const found = [];
    const list = []; // same shows as data: { id, url, block }
    for (let i = 0; i < dates; i++) {
      const btn = dateButtons.nth(i);
      const label = (await btn.count()) ? (await btn.innerText()).replace(/\s+/g, '').replace(/^([A-Za-z]{3})(\d+)([A-Za-z]+)$/, '$1 $2 $3') : 'today';
      if (await btn.count()) { await btn.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(3000); }
      const r = await scanBranch(page);
      branchSeen = branchSeen || r.branchFound;
      const wanted = !DAY_LABEL || label.includes(DAY_LABEL.slice(4)); // only the watched day counts
      if (wanted) r.shows.forEach(s => {
        if (found.some(f => f.endsWith(s.url))) return;
        const id = (s.url.match(/\/shows\/([^/?#]+)/) || [])[1] || s.url;
        found.push(`${label} ${s.time} ${s.title}\nShow ID: ${id}\n${s.url}`);
        list.push({ id, url: s.url, block: found[found.length - 1] });
      });
    }
    if (!branchSeen) return { status: 'ERROR', detail: 'Layout not recognised: Centrepoint, Uttara section not found' };
    return { status: found.length ? 'OPEN' : 'NOT_OPEN', branchSelected, detail: found.join('\n\n'), shows: list };
  } catch (e) {
    return { status: 'ERROR', detail: e.message.split('\n')[0] };
  } finally {
    fs.mkdirSync('debug', { recursive: true });
    await page.screenshot({ path: 'debug/page.png', fullPage: true }).catch(() => {});
    fs.writeFileSync('debug/page.html', await page.content().catch(() => ''));
    await browser.close();
  }
}

// Saves every API response so a run's artifact shows exactly what GitHub received.
let apiCalls = 0;
function logApi(path, status, body) {
  fs.mkdirSync('debug', { recursive: true });
  const name = `debug/api-${++apiCalls}-${path.split('?')[0].replace(/\W+/g, '_')}.json`;
  fs.writeFileSync(name, `// GET ${path} -> HTTP ${status}\n${body.slice(0, 200000)}`);
}

// API first (no browser). If it fails, fall back to reading the showtimes page.
async function check() {
  let a = await checkViaApi(fetch, logApi);
  if (a.status === 'ERROR') { // one-off network blips happen: wait and try once more before falling back
    console.log('API check failed, retrying in 10 s:', a.detail);
    await new Promise(res => setTimeout(res, Number(process.env.API_RETRY_MS || 10000)));
    a = await checkViaApi(fetch, logApi);
  }
  if (a.status !== 'ERROR') return { ...a, via: 'api' };
  console.log('API check failed, trying the page:', a.detail);
  // The browser is only needed for this fallback, so install it here instead of on every run (~30 s).
  if (process.env.SKIP_BROWSER_INSTALL !== '1') {
    try {
      require('child_process').execSync('npx playwright install --with-deps chromium', { stdio: 'inherit', timeout: 300000 });
    } catch (e) {
      return { status: 'ERROR', detail: `API: ${a.detail}. Browser install failed: ${e.message.split('\n')[0]}` };
    }
  }
  const p = await checkPage();
  if (p.status === 'BLOCKED' || p.status === 'ERROR') return { status: p.status, detail: `API: ${a.detail}. Page: ${p.detail}` };
  return { ...p, via: 'page' };
}

(async () => {
  const state = loadState();
  const r = process.env.FORCE_ALERT === '1'
    ? { status: 'OPEN', branchSelected: true, detail: 'TEST ALERT: this is a test, tickets are not necessarily open.', shows: [{ id: 'test', url: URL, block: '' }] }
    : await check();
  console.log(JSON.stringify(r, null, 2));
  if (r.status === 'OPEN' || r.status === 'NOT_OPEN') state.problemStreak = 0;

  if (r.nowShowing && !state.alertedNowShowing && !SHOW_DATE) { // pre-release heads-up only
    await alertAll('Avengers: Doomsday is now marked "Now Showing" at Star Cineplex',
      `Bookings may be opening. Check now: ${URL}\n\nNo bookable Centrepoint, Uttara show was found yet; you will get another alert when one is.`);
    state.alertedNowShowing = true;
  }

  const shows = r.shows || [];
  const SEEN_KEY = `seenShows_${SHOW_DATE || 'any'}`;
  if (r.status === 'OPEN' && (!state[OPEN_KEY] || process.env.FORCE_ALERT === '1')) {
    const note = r.via === 'api' || r.branchSelected ? '' : '\n(Warning: could not click the Centrepoint, Uttara button; showtimes were still read from its section.)';
    const forced = process.env.FORCE_ALERT === '1';
    await alertAll(subjectFor(forced ? 'TEST OPEN' : 'OPEN', shows),
      `Book now: ${URL}${note}\n\nWhat the checker saw:\n${r.detail}`, shows[0] && shows[0].url);
    if (!forced) {
      state[OPEN_KEY] = true; state[SEEN_KEY] = shows.map(s => s.id);
      state[REPEAT_KEY] = 2; state[LAST_KEY] = Date.now(); // two reminders while your show has seats
    }
  } else if (r.status === 'OPEN') {
    // Already alerted: send one short alert for shows added since, never for the same show twice.
    if (!state[SEEN_KEY]) state[SEEN_KEY] = shows.map(s => s.id); // alerted before this feature existed
    const added = shows.filter(s => !state[SEEN_KEY].includes(s.id));
    if (added.length) {
      await alertAll(subjectFor('NEW', added), `${added.map(s => s.block).join('\n\n')}`, added[0].url);
      state[SEEN_KEY].push(...added.map(s => s.id));
    }
    if (state[REPEAT_KEY] > 0) {
      // Telegram-only reminder, only while your show (or, with no preferred show, any show) has seats.
      // Once your show is gone, reminders stop for good; a run that just sent a NEW alert sends none.
      const target = process.env.PREFER_TIME ? shows.find(s => s.preferred) : shows[0];
      if (!target) state[REPEAT_KEY] = 0;
      else if (!added.length && Date.now() - (state[LAST_KEY] || 0) >= REPEAT_GAP_MS) {
        const n = 3 - state[REPEAT_KEY];
        await sendTelegram(`REMINDER ${n} of 2: Doomsday${FOR_DAY} ${showLine(target)} left at Centrepoint, Uttara\n${target.url}`, target.url)
          .catch(e => console.error('Reminder failed:', e.message));
        state[REPEAT_KEY]--; state[LAST_KEY] = Date.now();
      }
    }
  } else if (r.status === 'BLOCKED' || r.status === 'ERROR') {
    // Only alert once 3 checks in a row have failed (about 6 min), so a single blip stays quiet.
    state.problemStreak = (state.problemStreak || 0) + 1;
    if (state.problemStreak >= 3 && Date.now() - (state.lastErrorAlert || 0) > ERROR_ALERT_GAP_MS) {
      await alertAll(`Ticket checker problem: ${r.status}`,
        `The checker failed ${state.problemStreak} checks in a row reading ${URL}.\nReason: ${r.detail}\nSee the latest run's screenshot in GitHub Actions.`);
      state.lastErrorAlert = Date.now();
    }
  } else if (r.status === 'NOT_OPEN') {
    state[REPEAT_KEY] = 0; // everything sold out: no more reminders
    if (process.env.STATUS_EVERY_RUN === '1') { // short Telegram-only status after every check
      const t = new Date(Date.now() + 6 * 3600000).toISOString().slice(11, 16);
      await sendTelegram(`Doomsday${FOR_DAY}: not on sale yet at Centrepoint, Uttara (checked ${t} Dhaka time)`).catch(e => console.error('Status failed:', e.message));
    }
    // One "still not released" note a day, on the first check after 9 AM Dhaka time (UTC+6, no DST).
    const dhaka = new Date(Date.now() + 6 * 3600000);
    const today = dhaka.toISOString().slice(0, 10);
    if (process.env.DAILY_NOTE !== '0' && dhaka.getUTCHours() >= 9 && state.lastDailyNote !== today) {
      await alertAll(`Avengers: Doomsday${FOR_DAY}: tickets not open yet at Centrepoint, Uttara`,
        `Checked ${today} ${dhaka.toISOString().slice(11, 16)} Dhaka time.\n${r.detail}.\n\nThe watcher keeps checking every 15 minutes and will alert you as soon as Doomsday${FOR_DAY} shows can be booked.`);
      state.lastDailyNote = today;
    }
  }
  state.lastStatus = r.status;
  state.lastRun = new Date().toISOString();
  saveState(state);
})();
