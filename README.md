# Avengers: Doomsday ticket watcher

Checks Star Cineplex every 15 minutes on GitHub Actions. It first asks the public read-only API
behind the site (`api.kichole.com`, no browser needed) and falls back to reading
https://www.starcineplex.com/showtimes in a browser if the API can't be reached. Sends one Telegram
message and one email when Avengers: Doomsday showtimes can be booked at the Uttara branch.
No computer needs to stay on.

## Setup (about 10 minutes)

1. **Create the repo.** On github.com create a new **public** repository (public repos get unlimited
   free Actions minutes; your secrets stay hidden). Upload `check.js`, `api.js`, `package.json`, `.gitignore`
   and this README with *Add file > Upload files*. Then use *Add file > Create new file*, type the
   name `.github/workflows/watch.yml`, and paste in the contents of that file.
2. **Telegram bot.** In Telegram, message `@BotFather`, send `/newbot`, and copy the token it gives.
   Send any message to your new bot, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and copy the number after
   `"chat":{"id":`.
3. **Gmail App Password.** Turn on 2-Step Verification for your Google account, then create an
   App Password at https://myaccount.google.com/apppasswords and copy the 16 letters.
4. **Add 5 secrets** in the repo under *Settings > Secrets and variables > Actions > New repository secret*:
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GMAIL_USER` (your Gmail address),
   `GMAIL_APP_PASSWORD`, `ALERT_EMAIL` (where alerts go).

## First run (do this right away)

Open the *Actions* tab, pick *Watch Avengers Doomsday tickets*, click *Run workflow*.

- Leave `force_alert` at `0` for the first run. When it finishes, open the run and download the
  `debug-…` artifact.
  - `api-*.json` files hold what the API returned. If they contain movie and venue data, the
    watcher works from GitHub. Send them back once so the showtime field names can be confirmed.
  - If they contain "Just a moment…" or an error, the API is blocked too; check `page.png`. If that
    also shows Cloudflare's page, GitHub is blocked and this route will not work.
- Run it again with `force_alert` = `1` to confirm the Telegram message and the email arrive.

## What the messages mean

- **Which day**: `SHOW_DATE` in `.github/workflows/watch.yml` (now `2026-12-21`) limits the alert to
  Centrepoint shows on that day. Change that one line to watch another day.
- **Your show**: `PREFER_TIME`, `PREFER_FORMAT` and `PREFER_SEATS` in the workflow put that show first
  in the alert, marked "⭐ YOUR SHOW", with the seats to pick. If it is sold out or missing, the
  alert says so on its first line and lists the other shows.
- **"not on sale yet (checked HH:MM)"**: a short Telegram status after every check, while
  `STATUS_EVERY_RUN` is `'1'`. Off (`'0'`) now.
- `DAILY_NOTE`: `'1'` sends the daily "not open yet" note below; off (`'0'`) now, so the only
  messages are the OPEN alert and a problem alert at most every 6 hours.
- **"New ... show at Centrepoint, Uttara"**: after the first OPEN alert, one short alert for each show
  that newly has seats on the watched day (added later, or a sold-out show that got seats back).
  Never twice for the same show. Telegram alerts carry a "Book on Star Cineplex" button for the
  first show listed; if Telegram refuses the button, the message is resent without it.
- **Subjects**: emails come from "Doomsday Watcher", and subjects name the show, for example
  "OPEN: Doomsday Mon 21 Dec ⭐ 1:45 PM 3D, 180 seats (+2 more), Centrepoint, Uttara".
- **Reminders**: after the OPEN alert, 2 Telegram-only reminders, at least 100 s apart, while your
  show (`PREFER_TIME`) still has seats. They stop for good once it sells out. None on a forced test.
- **Problem alert**: sent only after 3 checks in a row fail (about 6 min), at most every 6 hours. Each
  check retries the API once after 10 s before trying the page, so a single network blip stays quiet.
- **"Tickets not open yet"**: a daily status note, sent on the first check after 9 AM Dhaka
  time while Doomsday has no bookable Centrepoint, Uttara show. Stops once tickets open.
- **"Now marked Now Showing"**: a one-time heads-up that bookings may be opening, sent before
  any Centrepoint, Uttara show is found.
- **"Tickets are OPEN"**: includes date, time and a direct seat link. Sent once. To re-arm it, delete the `state-…` caches under
  *Actions > Caches*.
- **"Ticket checker problem: BLOCKED/ERROR"**: the site could not be read (Cloudflare or a
  timeout). Sent at most once every 6 hours.

## Limits

- GitHub runs scheduled jobs late or skips them when busy; expect every 15 to 30 minutes.
- The API check makes 3 to 13 read-only requests per run and never touches booking or payment
  endpoints. The shows endpoint ignores the branch filter, so the watcher checks the branch itself,
  and skips cancelled, past, under-review and counter-only shows.
- The page fallback reads the Centrepoint, Uttara section of the schedule (all 3 dates shown) and counts the
  movie as open only when its card has a showtime link (`/shows/<id>/seats`). If Star Cineplex
  redesigns the page, you get a "Layout not recognised" problem alert instead of silence.
