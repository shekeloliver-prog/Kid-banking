// Versioned schema changes, applied in order, each in its own transaction and recorded in schema_migrations.
// The base tables (version 1) live in db.js and are created with IF NOT EXISTS; everything after that goes here.
//
// Rules for adding one: append, never edit an existing entry; keep statements idempotent where SQLite allows
// (CREATE ... IF NOT EXISTS); ALTER TABLE ... ADD COLUMN is safe because a migration runs at most once per database
// and the check-and-apply happens inside one write transaction, so two instances starting together can't both run it.

export const MIGRATIONS = [
  {
    version: 2,
    name: 'chores, savings interest, badges',
    statements: [
      `CREATE TABLE IF NOT EXISTS chores (
         id           INTEGER PRIMARY KEY AUTOINCREMENT,
         parent_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         kid_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         title        TEXT NOT NULL,
         emoji        TEXT NOT NULL DEFAULT '🧹',
         reward_cents INTEGER NOT NULL CHECK (reward_cents > 0),
         repeat       TEXT NOT NULL DEFAULT 'once' CHECK (repeat IN ('once', 'daily', 'weekly')),
         status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
         created_at   TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS chores_kid ON chores(kid_id, status)`,
      `CREATE INDEX IF NOT EXISTS chores_parent ON chores(parent_id, status)`,
      `CREATE TABLE IF NOT EXISTS chore_claims (
         id            INTEGER PRIMARY KEY AUTOINCREMENT,
         chore_id      INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
         kid_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         reward_cents  INTEGER NOT NULL,
         status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
         response_note TEXT,
         created_at    TEXT NOT NULL,
         decided_at    TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS claims_chore ON chore_claims(chore_id, id DESC)`,
      `CREATE INDEX IF NOT EXISTS claims_kid ON chore_claims(kid_id, status)`,
      // interest_bps / interest_next were part of a feature that was removed before release. They are unused and harmless;
      // a migration is never edited after it may have run, so the columns stay.
      `ALTER TABLE kid_controls ADD COLUMN interest_bps INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE kid_controls ADD COLUMN interest_next TEXT`,
      `CREATE TABLE IF NOT EXISTS badges (
         kid_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         key       TEXT NOT NULL,
         earned_at TEXT NOT NULL,
         PRIMARY KEY (kid_id, key)
       )`,
    ],
  },
  {
    version: 3,
    name: 'lessons, cheers, house rules, signed-in devices',
    statements: [
      // One row per quiz attempt: the best result and the learning streak are both derived from these.
      `CREATE TABLE IF NOT EXISTS lesson_attempts (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         kid_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         lesson_key TEXT NOT NULL,
         correct    INTEGER NOT NULL,
         total      INTEGER NOT NULL,
         passed     INTEGER NOT NULL,
         day        TEXT NOT NULL,
         created_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS lesson_attempts_kid ON lesson_attempts(kid_id, lesson_key)`,
      `CREATE TABLE IF NOT EXISTS kudos (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         parent_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         kid_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         emoji      TEXT NOT NULL,
         message    TEXT NOT NULL,
         thanked_at TEXT,
         created_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS kudos_kid ON kudos(kid_id, id DESC)`,
      `CREATE TABLE IF NOT EXISTS house_rules (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         parent_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         position   INTEGER NOT NULL,
         text       TEXT NOT NULL,
         created_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS house_rules_parent ON house_rules(parent_id, position)`,
      // A readable label such as "Chrome on Mac", so people can recognise where they're signed in.
      `ALTER TABLE sessions ADD COLUMN device TEXT`,
    ],
  },
  {
    version: 4,
    name: 'account plans and cards on file',
    statements: [
      // 'practice' (free, play money) or 'real' (a card is required). Set once at sign-up and never changed: converting an
      // account would turn play dollars into real ones.
      `ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'practice'`,
      // The payment provider's customer id for a parent. Only ever an opaque id; card numbers never reach this database.
      `ALTER TABLE users ADD COLUMN card_customer_id TEXT`,
      // Only what is safe to show: the provider's payment-method id, brand, last four digits and expiry.
      `CREATE TABLE IF NOT EXISTS payment_methods (
         id           INTEGER PRIMARY KEY AUTOINCREMENT,
         parent_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         provider_ref TEXT NOT NULL UNIQUE,
         brand        TEXT NOT NULL,
         last4        TEXT NOT NULL,
         exp_month    INTEGER,
         exp_year     INTEGER,
         is_default   INTEGER NOT NULL DEFAULT 0,
         created_at   TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS payment_methods_parent ON payment_methods(parent_id)`,
      // One row per attempt to charge a card. It is written as 'pending' BEFORE the provider is called and carries its own
      // idempotency key, so a crash or timeout can be settled later without ever charging (or crediting) twice.
      `CREATE TABLE IF NOT EXISTS payments (
         id                INTEGER PRIMARY KEY AUTOINCREMENT,
         parent_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         payment_method_id INTEGER REFERENCES payment_methods(id) ON DELETE SET NULL,
         card_label        TEXT NOT NULL,
         amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
         status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
         idem              TEXT NOT NULL UNIQUE,
         provider_ref      TEXT,
         failure           TEXT,
         created_at        TEXT NOT NULL,
         settled_at        TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS payments_parent ON payments(parent_id, id DESC)`,
    ],
  },
  {
    version: 5,
    name: 'levels and quests, two-factor sign-in, kid login safety, chore due dates',
    statements: [
      // The last level a kid was told about (their XP itself is always worked out from what they've done).
      `CREATE TABLE IF NOT EXISTS kid_levels (
         kid_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
         level      INTEGER NOT NULL DEFAULT 1,
         updated_at TEXT NOT NULL
       )`,
      // Each week a kid gets three quests, chosen once and remembered so they don't change under them.
      `CREATE TABLE IF NOT EXISTS quest_weeks (
         kid_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         week   TEXT NOT NULL,
         quests TEXT NOT NULL,
         PRIMARY KEY (kid_id, week)
       )`,
      `CREATE TABLE IF NOT EXISTS quest_done (
         kid_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         week      TEXT NOT NULL,
         quest_key TEXT NOT NULL,
         done_at   TEXT NOT NULL,
         PRIMARY KEY (kid_id, week, quest_key)
       )`,
      // Two-factor sign-in for parents. enabled = 0 while a new secret is waiting for its first correct code.
      `CREATE TABLE IF NOT EXISTS totp_secrets (
         user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
         secret     TEXT NOT NULL,
         enabled    INTEGER NOT NULL DEFAULT 0,
         last_step  INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS recovery_codes (
         id        INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         code_hash TEXT NOT NULL,
         used_at   TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS recovery_user ON recovery_codes(user_id)`,
      // Between "password was right" and "code was right": a short-lived ticket, stored hashed like a session token.
      `CREATE TABLE IF NOT EXISTS login_tickets (
         token_hash TEXT PRIMARY KEY,
         user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         expires_at TEXT NOT NULL,
         attempts   INTEGER NOT NULL DEFAULT 0
       )`,
      `ALTER TABLE users ADD COLUMN last_login_at TEXT`,
      `ALTER TABLE users ADD COLUMN login_locked INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE chores ADD COLUMN due_date TEXT`,
      `ALTER TABLE chores ADD COLUMN reminded_on TEXT`,
    ],
  },
  {
    version: 6,
    name: 'co-parents, email, goal dates, chore offers',
    statements: [
      // A second parent shares the family. The owner stays the family's single account (balance, kids, plan, cards); a
      // co-parent is their own login whose family_owner_id points at the owner.
      `ALTER TABLE users ADD COLUMN family_owner_id INTEGER REFERENCES users(id)`,
      `CREATE INDEX IF NOT EXISTS users_family_owner ON users(family_owner_id)`,
      // Which co-parent did it, shown next to the entry. Only set for co-parents (the owner's own actions need no label).
      `ALTER TABLE transactions ADD COLUMN actor_id INTEGER`,
      `CREATE TABLE IF NOT EXISTS family_invites (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         code_hash  TEXT NOT NULL UNIQUE,
         created_at TEXT NOT NULL,
         expires_at TEXT NOT NULL,
         used_at    TEXT,
         used_by    INTEGER
       )`,
      `CREATE INDEX IF NOT EXISTS family_invites_owner ON family_invites(owner_id)`,
      // Email: which alerts a parent wants, password-reset links (hashed), and an outbox so nothing is ever sent from inside a
      // database transaction.
      `ALTER TABLE users ADD COLUMN email_prefs TEXT`,
      `ALTER TABLE users ADD COLUMN last_digest_week TEXT`,
      `CREATE TABLE IF NOT EXISTS password_resets (
         token_hash TEXT PRIMARY KEY,
         user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         created_at TEXT NOT NULL,
         expires_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets(user_id)`,
      `CREATE TABLE IF NOT EXISTS email_outbox (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         to_email   TEXT NOT NULL,
         kind       TEXT NOT NULL,
         subject    TEXT NOT NULL,
         body       TEXT NOT NULL,
         created_at TEXT NOT NULL,
         sent_at    TEXT,
         attempts   INTEGER NOT NULL DEFAULT 0,
         last_error TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS email_outbox_pending ON email_outbox(sent_at, id)`,
      // A savings goal can have a date to reach it by.
      `ALTER TABLE goals ADD COLUMN target_date TEXT`,
      // A kid can offer to do a job for a price; the parent accepts (which makes the chore) or declines.
      `CREATE TABLE IF NOT EXISTS chore_offers (
         id            INTEGER PRIMARY KEY AUTOINCREMENT,
         kid_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         title         TEXT NOT NULL,
         emoji         TEXT NOT NULL,
         reward_cents  INTEGER NOT NULL CHECK (reward_cents > 0),
         note          TEXT,
         status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
         response_note TEXT,
         chore_id      INTEGER,
         created_at    TEXT NOT NULL,
         decided_at    TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS chore_offers_kid ON chore_offers(kid_id, id DESC)`,
    ],
  },
  {
    version: 7,
    name: 'ask-first purchases, family log, giving goals, save-first',
    statements: [
      // Purchases at or over this amount need a parent's yes first (null = never).
      `ALTER TABLE kid_controls ADD COLUMN approval_over_cents INTEGER`,
      // The share of each allowance (0, 10 … 50) that goes straight into the kid's first goal.
      `ALTER TABLE kid_controls ADD COLUMN autosave_pct INTEGER NOT NULL DEFAULT 0`,
      // A goal is either something to buy ('save') or something to give ('give'); a kid can ask for help once a day.
      `ALTER TABLE goals ADD COLUMN kind TEXT NOT NULL DEFAULT 'save'`,
      `ALTER TABLE goals ADD COLUMN help_asked_at TEXT`,
      `CREATE TABLE IF NOT EXISTS spend_approvals (
         id            INTEGER PRIMARY KEY AUTOINCREMENT,
         kid_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
         category      TEXT NOT NULL,
         note          TEXT,
         status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'cancelled')),
         response_note TEXT,
         created_at    TEXT NOT NULL,
         decided_at    TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS spend_approvals_kid ON spend_approvals(kid_id, id DESC)`,
      // Who changed what in a family: settings, people and decisions (money moves already have the activity feed).
      `CREATE TABLE IF NOT EXISTS family_log (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         family_id  INTEGER NOT NULL,
         actor_id   INTEGER,
         actor_name TEXT,
         icon       TEXT NOT NULL,
         text       TEXT NOT NULL,
         kid_id     INTEGER,
         created_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS family_log_family ON family_log(family_id, id DESC)`,
    ],
  },
];
