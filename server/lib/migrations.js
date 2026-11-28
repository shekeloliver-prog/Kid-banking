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
];
