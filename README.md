# Nestly — the family bank

A parent-and-kid banking website. Parents add their kids, fund the family balance, and
decide exactly how much each kid gets and what they can do with it. Kids get their own
login with a playful view of their money: balance, savings goals, spending, and a way to
ask for more.

> **Practice money.** Balances are play dollars. Nothing is connected to a real bank,
> card or payment processor. **Credit/debit card linking is intentionally not built yet** —
> the Funding page shows a "Coming soon" placeholder and the app never asks for card details.

## Run it

Requires **Node 20.10+**.

```bash
npm install
npm run demo     # seeds a demo family with 5 weeks of history, then starts the app
# or
npm start        # starts with an empty local database (data/nestly.db)
```

Open <http://localhost:3000>.

Demo logins (`npm run demo`):

| Who | Login | Password / PIN |
| --- | --- | --- |
| Parent (Sam) | `demo@nestly.app` | `nestly-demo` |
| Kid (Mia) | `mia` | `123456` |
| Kid (Leo) | `leo` | `123456` |

To start fresh instead, run `npm start`, choose **Create an account**, and follow the
three-step setup on the home page.

## Two kinds of account

You pick one when you sign up, and it can't be changed later (switching would turn play dollars into real ones). To use the
other kind, create a separate account.

| | **Free practice** | **Real money** |
| --- | --- | --- |
| Money | Play money | Real dollars added by card |
| Card | Not needed | **Required**: saved before the app can be used (kids wait for their parent) |
| Adding money | "Add practice funds" (free) | "Add money": $5–$1,000 per top-up, up to $2,000 per 24 hours |
| Everything else (allowances, chores, goals, lessons…) | ✅ | ✅ |

Card numbers never touch this server. They are typed into the payment provider's own secure form (Stripe), and Nestly stores only
a provider id, the brand, last four digits and expiry. See *Real-money accounts and cards* below for setup and the limits.

## What parents can do

- **Create kid accounts** with a username, PIN, avatar and colour; reset a PIN; edit or remove a kid
  (their money returns to you; removal needs your password).
- **Fund their balance** with practice money, then **send** money to a kid or **take it back**, with notes.
- **Allowance on autopilot** — weekly, biweekly or monthly, on the day you pick, paid in *your* time zone.
  If your balance is too low it waits, tells you once, and pays as soon as you add funds.
- **Spending controls** — a rolling 7-day spending limit, a cap on how much a kid can request at once,
  and a one-switch **pause spending** that still lets them save and ask.
- **Approve or decline requests** (with an optional note), see a 14-day spending chart, savings goals
  and a full activity feed per kid or for everyone.
- **Chores that pay** — assign a chore with a reward (one-time, daily or weekly). Your kid taps *I did it!*, you approve, and
  the reward moves from your balance to theirs exactly once. Send it back with a note if it isn't done.
- **Insights** — spending by category, week by week and per kid over 7/30/90 days; **export** all activity as a CSV.
- **Badges** you can see on each kid's page, and **notifications** for requests, chores, purchases, goals and missed payments.
- **Weekly recap** — a Monday-to-Sunday look at each kid's chores, money in, spending, saving, lessons and quests next to the week before,
  with plain-English highlights. A short version sits on your Home page.
- **Safety page** — turn on **two-factor sign-in** (authenticator-app codes plus eight one-time recovery codes), see when each kid last signed in,
  on how many devices and how many wrong PINs were tried, **pause** a kid's login, or sign them out of every device.
- **Chore upgrades** — starter ideas by age, one chore for several kids at once, optional due dates (the kid gets a reminder that day and you
  hear if it slips), and **Approve all** when several are waiting.
- **Cheer them on** — send a kid a short message with an emoji (up to 10 a day each); they can say thanks and you'll be told.
- **See their learning** — which Money Smarts lessons they've passed and their learning streak.
- **House rules** — up to 8 family rules that show on every kid's home screen; kids get a heads-up when they change.
- **Search the activity feed** by name, note or category, narrow it to money in or out and the last 7/30/90 days;
  the CSV export follows whatever you've filtered.
- **Share the family with another parent** — invite a **co-parent** with a one-time code (good for 7 days; up to 3 co-parents). They get their own
  login, password and two-factor, see the same kids and money, and can do everything day to day: send money, answer requests, run chores, chip in.
  Entries they make say "by <name>", and the other parents are told. Only the **account owner** can add cards, download or delete the family's data,
  remove kids, or remove people; a co-parent can leave on their own. A co-parent of a real-money family never touches the card.
- **Email** (when the site has it set up) — a **forgot-password link** for parents, and optional **alerts** (a kid asks for money, finishes a chore, an
  allowance can't be paid, a chore is overdue; at most a few an hour) and a **Monday summary** of last week. Both are off until you turn them on.
- **Ask first** — pick an amount (from $1), and when a kid wants to spend that much or more they ask instead. You see it under *Requests*; a yes records the
  purchase right then (the usual balance, weekly-limit and paused-spending rules are checked at that moment), a no changes nothing. Nothing is held in the
  meantime, and buying a finished savings goal isn't affected.
- **Save first** — choose a share (10–50%) of each allowance that goes straight into the kid's first unfinished savings goal. It's part of the allowance, not
  extra: nothing is added, a giving goal is never the target, and with no goal the kid simply keeps all of it.
- **Family log** — a plain record of who changed what (settings, kids, chores, house rules, who answered which request or purchase, co-parents joining and
  leaving), kept for 6 months. Money moves are in Activity, which already says who made each one.
- **Coming up** — one calendar of allowance days, chores with due dates and goal dates, for the next 2 weeks to 2 months.
- **Chip in** to a kid's savings goal with your own money, straight from their page (never more than the goal still needs).
- **Job offers** — kids can offer to do a job for a price; you say yes (change the price or add a due date if you like, and it becomes an ordinary
  chore) or not now.
- **Your account, your data** — see every device you're signed in on and sign any of them out, **download everything**
  your family has put into Nestly as a JSON file (never including passwords), or **delete the account** and all of its data.
- **Install it** on a phone or desktop as an app, and choose light, dark or match-my-device, larger text, or reduced motion.

## What kids can do

- See their balance, upcoming allowance and how much they can still spend this week.
- **Spend** (record a purchase by category), **ask** a parent for money, and **save** toward goals
  with progress rings — hit the target and buy it, with confetti.
- **Chores** to earn money, with a big *I did it!* button and a record of what they've earned, and **Offer a job** to propose one of their own.
- **Giving goals** — a goal can be something to *give* instead of buy (an animal shelter, a gift fund). It fills the same way, and when it's reached the money is
  given: it shows as Giving in activity and insights, and earns the Kind Heart badge. **Ask for help** on any goal to let your parents know (once a day).
- **My money** — where your money came from and went over 7, 30 or 90 days, with your giving and saving.
- **Goals with a date** — pick when you want something and Nestly shows how many days are left and about how much to save each week.
- **Coming up** — allowance days, chores to finish and goal dates, with the next few right on the home screen.
- **Levels and weekly quests** — XP from chores, lessons, goals, badges and quests raises a level (Egg, Hatchling… up to Legend). Each week
  brings three quests (like "learn two lessons" or "save toward a goal"). Higher levels unlock extra avatars. It never touches money, and XP is
  worked out from what you've actually done, so it can't be double counted.
- **Money Smarts** — twenty-four short lessons in three levels (needs vs. wants, saving, goals, spending smart, earning, giving, staying safe,
  planning; change, percents, ads, borrowing, value, splitting costs, skills and scams; then budgets, comparing prices, trade-offs, how banks work,
  a tiny business, risk and luck, why prices change and taxes) with a three-question quiz each. Scoring happens on the server, wrong answers just mean "try again", and
  passing lessons on consecutive days builds a learning streak. Lessons never touch anyone's balance.
- **Badges** to collect (Goal Setter, Piggy Saver, Chore Champ, Curious Mind, On a Roll, Money Whiz…).
- **Cheers** from their parent, and the **house rules**, right on the home screen.
- **Make it mine** — pick their own avatar and colour.
- Their own notifications and activity history.

## How it works

```
server/
  index.js          entry point (PORT, HOST, DB_PATH, TRUST_PROXY, --demo)
  app.js            HTTP pipeline: security headers, CSRF checks, auth, routing, background jobs
  routes.js         the JSON API
  seed.js           builds the demo family by replaying real operations on a moving clock
  lib/bank.js       the banking engine — every money movement is one SQLite transaction
  lib/chores.js, badges.js, insights.js   feature modules that plug into the engine
  lib/coparents.js, email.js, planning.js   co-parents and invites; email (reset links, alerts, summary); goal dates, chip-in, calendar and job offers
  lib/migrations.js versioned schema changes (applied once, race-safe, in one transaction)
  lib/auth.js       scrypt password hashing, sessions, login throttling
  config.js         picks the database from the environment
  lib/db.js         schema + one async interface over libSQL (local file or hosted Turso)
api/index.js        Vercel serverless entry (same app, no server process)
vercel.json         Vercel config: /api rewrite, security headers, daily allowance cron
render.yaml         Render blueprint (free plan + Turso)
public/             the single-page app: vanilla ES modules + one stylesheet, no build step
test/*.test.js      API + feature tests (npm test); test/helpers.js is the shared harness
```

**Money safety**
- Amounts are integer cents end to end; the API rejects anything else.
- Transfers write both sides of the ledger inside one write transaction, and balances
  can't go negative (a database `CHECK` plus explicit checks with friendly errors).
- The tests include a race: 12 simultaneous sends against a $100 balance produce exactly 5 successes.

**Security**
- Passwords hashed with scrypt; sessions are random tokens stored hashed, in `HttpOnly`, `SameSite=Lax` cookies
  (`Secure` automatically over HTTPS).
- Login lockout after repeated failures — attempts are counted *before* the slow password check, so a burst of
  parallel guesses can't slip past the limit — plus a per-account limit that ignores the client IP; generic error
  messages, and unknown accounts cost the same time as wrong passwords. Kid PINs are at least 6 characters, and
  resetting a kid's PIN clears any lockout. Password hashing is capped at 2 concurrent jobs so a flood of logins
  can't starve the server.
- Every kid/parent route is authorised by ownership — a parent can only ever reach their own kids.
- CSRF defence (Origin / `Sec-Fetch-Site` checks plus JSON-only bodies), a strict Content-Security-Policy
  (no inline script or style), and all user text is rendered with text nodes, never as HTML.

**Time:** allowances are scheduled as calendar dates in the parent's time zone and paid by a background
job (every 30 seconds on a normal server; see *Deploy* for serverless hosts). After downtime it pays one
allowance, not a backlog.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Interface to bind |
| `DB_PATH` | `data/nestly.db` | Local SQLite file (ignored when `TURSO_DATABASE_URL` is set) |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | _unset_ | Use a hosted Turso database instead of a local file |
| `CRON_SECRET` | _unset_ | Enables `/api/cron/allowances` (called daily by Vercel Cron) |
| `DATA_KEY` | _unset_ | 32 random bytes as base64 (`openssl rand -base64 32`). When set, two-factor secrets are encrypted in the database (AES-256-GCM). A malformed value stops the server on purpose. If you set it, keep it: without the key those secrets can't be read, and changing it means parents sign in with a recovery code and turn two-factor back on |
| `APP_URL` | _unset_ | Your site's address, like `https://nestly.example.com` (no path). Required for email: it goes into password-reset links, and is never guessed from a request |
| `RESEND_API_KEY` / `EMAIL_FROM` | _unset_ | Turn on email through [Resend](https://resend.com): the API key and the address to send from, like `Nestly <hello@yourdomain.com>` (the domain has to be verified with Resend). With these and `APP_URL` set, Nestly offers forgot-password and email settings; without them the app works the same and says email isn't set up |
| `EMAIL_PROVIDER` | _unset_ | `demo` prints emails to the server console instead of sending them. For trying things locally (needs `APP_URL` too). Don't use it on a public site: reset links would land in your logs |
| `PAYMENTS_PROVIDER` | _unset_ | `demo` offers pretend cards so real-money accounts can be tried without Stripe |
| `STRIPE_SECRET_KEY` / `STRIPE_PUBLISHABLE_KEY` | _unset_ | Stripe keys that turn on real-money accounts (`sk_test_`/`pk_test_` for test mode) |
| `ALLOW_LIVE_PAYMENTS` | _unset_ | Must be `yes` for live (`sk_live_`) Stripe keys to be used. Read *Real-money accounts and cards* first |
| `TRUST_PROXY` | `0` | Number of trusted proxies in front of the app (see *Deploy*). Makes cookies `Secure` behind TLS and reads client IPs from `X-Forwarded-For` |

### Email (optional)

Email is off until you give it a sender. With [Resend](https://resend.com): verify a domain there, then set `RESEND_API_KEY`, `EMAIL_FROM`
(an address on that domain) and `APP_URL` (your site's address). After that the sign-in page offers **Forgot your password?** for parents, and
each parent gets an **Email** card in Settings with a *Send me a test email* button, so you can check it works before relying on it.

- Password-reset links are sent straight away and are never stored (only a hash of the link is kept). A link works once, for an hour, and only the newest
  one works. The reply to "forgot password" is the same whether or not the address has an account. Changing a password this way signs every device out,
  and two-factor still applies at the next sign-in.
- Alerts and the Monday summary are optional per parent, and queued in a table so nothing is ever sent from inside a money transaction. If the email
  service is down, they wait and go out later (the scheduled job retries, and one failure ends a run so a request never waits on a dead service).
- Kids don't have email. A kid who forgets a PIN asks a parent to reset it.
- Nestly has only been tested against a stand-in for Resend, not the real service, so use the test email first.

## Real-money accounts and cards

Real-money accounts are only offered when the server has a payment provider. Without one, the sign-up screen shows "Real money" as
unavailable and everything else works as before.

**To try it with pretend cards (no account needed):** set `PAYMENTS_PROVIDER=demo`. The card screen then offers two canned cards (one
always works, one is always declined) and no real network call is made.

**To use Stripe in test mode (fake cards, no real money):**
1. Create a free Stripe account and, in the dashboard, switch to **Test mode**. Copy the *Publishable key* (`pk_test_…`) and *Secret key* (`sk_test_…`).
2. Set `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` where you set `TURSO_DATABASE_URL` (Vercel: Project → Settings → Environment Variables; then redeploy).
3. Sign up for a **Real money** account and add Stripe's test card `4242 4242 4242 4242` with any future expiry and any 3-digit code.

The page may only talk to Stripe when Stripe is the provider (the content-security policy opens `js.stripe.com`, `api.stripe.com` and
Stripe's frames only then). On Vercel the page's policy comes from `vercel.json`, which already allows those Stripe addresses (a test keeps the two in step).
If the card form ever fails to appear, open the browser's developer console: a blocked address will be named in a "Content Security Policy" message.

**Live (real cards) is off by default.** A live key (`sk_live_…`) is ignored, with a warning in the logs, unless you also set
`ALLOW_LIVE_PAYMENTS=yes`. That switch exists on purpose. Please read the next section before using it.

### What is and isn't built

Built: card on file via Stripe's secure form, card top-ups that credit the parent's balance, per-charge and daily limits, rate limits on card
attempts, card management, and data export/deletion that cover cards. Timeouts and crashes are handled safely: every charge is recorded as
pending first with its own idempotency key; if the answer is lost, the payment is *looked up* at Stripe (by its id or by Nestly's id in its
metadata) rather than charged again, an in-flight payment is simply asked about later, and one that never reached Stripe is closed as failed after
10 minutes. The balance is credited at most once per payment.

**Not built, and needed before real people's real money:**
- **Cash-out.** There is no way to pay money out to a bank account or refund a top-up from inside Nestly. Anything left in an account stays in Nestly.
  A real-money bank must always give people a way to get their money back.
- **Webhooks and disputes.** Payments are settled by the server calling Stripe, not by Stripe calling the server, so chargebacks and refunds made in
  the Stripe dashboard are not reflected in a family's balance.
- **Licensing and compliance.** Holding customers' money and moving it between people is regulated (money transmission or stored-value rules, KYC and
  sanctions checks, terms of service, privacy policy, and rules for children's data such as COPPA/GDPR-K). Nestly's own ledger is not a licensed bank.
  A licensed partner (for example a banking-as-a-service provider) is the usual route. Talk to a lawyer before turning live payments on.
- **Real spending by kids.** What a kid "spends" is a record inside Nestly. Nothing here issues cards or pays merchants.

Until those exist, use test keys or the demo provider.

## Deploy for free (Vercel or Render + Turso)

Free hosts don't keep files between runs, so Nestly stores its data in a **Turso** database (hosted SQLite,
free tier). The same code runs against a local file on your laptop and against Turso in the cloud — only the
environment variables differ.

### 1. Create the free database (2 minutes)
1. Sign up at <https://turso.tech> and create a database. Pick a region close to your host
   (for Vercel, a US East region such as AWS `us-east-1` / Virginia; the function runs in `iad1`).
2. Copy its **URL** (`libsql://…turso.io`) and create an **auth token**.
   (On Vercel you can instead add Turso from the **Marketplace** tab, which sets both variables for you.)

### 2a. Vercel
1. Import this repo in Vercel (no build settings to change — `vercel.json` handles it).
2. Add these **Environment Variables** (Production + Preview), then redeploy:

| Variable | Value |
| --- | --- |
| `TURSO_DATABASE_URL` | the `libsql://…` URL |
| `TURSO_AUTH_TOKEN` | the Turso token |
| `CRON_SECRET` | any long random string (Vercel sends it to the daily allowance job automatically) |

Until the database variables are set, the site shows a "Nestly isn't set up yet" message instead of crashing.
Preview deployments (branches) use the **Preview** environment's variables, so add them there too if you want to test a branch.
`TRUST_PROXY` isn't needed: the Vercel entry already trusts exactly one proxy.

### 2b. Render (free plan)
1. **New → Blueprint**, pick this repo; `render.yaml` creates a free web service.
2. When asked, paste `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
3. Free services sleep after ~15 minutes idle and wake in a few seconds on the next visit.
   If the database variables are missing the service refuses to start (and says why in its logs) rather than quietly
   storing data on a disk that is wiped on every restart.

### If something doesn't work
Open `https://<your-site>/api/diagnose`. It runs the same steps a sign-in does against your real database
(setup, read, write, password hashing) and shows which one fails, with secrets redacted. Server errors also show a
short code in brackets, e.g. `(SERVER_ERROR)`. Remote database URLs are always used over HTTPS (`libsql://` is
rewritten to `https://`), which is what serverless hosts need.

### How allowances work without an always-on server
There's no background process on these hosts, so allowances are paid (a) by a daily cron on Vercel,
(b) whenever someone opens the app (checked at most once a minute), and (c) on every wake-up on Render.
A due allowance can therefore arrive when the family next opens the app rather than at an exact minute.
It's safe to run from many places at once: each payment re-checks inside its own transaction that it is
still due, so it can never pay twice.

### Notes
- Don't run `npm run demo` in production — it publishes known demo logins.
- Back up your data with the Turso dashboard/CLI (`turso db shell <name> .dump`).
- `TRUST_PROXY` (non-Vercel hosts) is the **number of proxies in front of the app**. The client IP is read that many
  entries from the *right* of `X-Forwarded-For`, because everything further left is client-supplied. The first
  request after each start logs the header it saw (`[proxy] first request: …`). If every visitor ends up sharing
  one IP — e.g. you see "Too many attempts" for different people at once — there is more than one proxy hop in
  front of you, so raise it. Never set it higher than the real number of hops. Per-account login lockout
  doesn't depend on the client IP at all.
- Prefer a server with a disk (Railway, Fly.io, a VPS)? Skip Turso: leave `TURSO_*` unset, mount a volume, and set
  `DB_PATH` to a file on it.

## Upgrading a live database

Schema changes live in `server/lib/migrations.js` as numbered steps. On startup each one runs at most once per database, inside a
single write transaction that also records it in `schema_migrations`, so two instances starting at the same time can't both apply it.
Existing accounts, balances and history are never reset. To change the schema, append a new entry — never edit an old one.
The current version is 7 (ask-first purchases, save-first, giving goals and the family log, on top of co-parents, email, goal dates and job offers, levels and quests, two-factor sign-in, kid login controls, chore due dates, account types and cards, lessons, cheers, house rules and device names).

## Tests

```bash
npm test
```

## Before real money

Free practice accounts are play money. Real-money accounts take card payments through Stripe but are **not** a licensed bank: there is no
cash-out, no webhooks, no KYC and no compliance work. See *What is and isn't built* above before enabling live payments.

## Ideas for next

Cash-out and refunds, Stripe webhooks, text-message alerts, and a way to hand a family over to a different owner.
