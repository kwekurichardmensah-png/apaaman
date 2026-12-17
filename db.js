'use strict';
// SQLite database using Node's built-in driver (no extra installs needed).
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const storageRoot = process.env.APAAMAN_STORAGE_DIR || __dirname;
const dir = path.join(storageRoot, 'data');
fs.mkdirSync(dir, { recursive: true });

const db = new DatabaseSync(path.join(dir, 'apaaman.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    phone      TEXT UNIQUE,
    name       TEXT NOT NULL,
    pin_hash   TEXT,
    salt       TEXT,
    pin_reset_required INTEGER NOT NULL DEFAULT 0,
    is_admin   INTEGER NOT NULL DEFAULT 0,
    is_bot     INTEGER NOT NULL DEFAULT 0,
    adult_attested_at INTEGER NOT NULL DEFAULT 0,
    role       TEXT NOT NULL DEFAULT '',
    area       TEXT NOT NULL DEFAULT '',
    bio        TEXT NOT NULL DEFAULT '',
    avatar     TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

  CREATE TABLE IF NOT EXISTS conversations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    type       TEXT NOT NULL CHECK (type IN ('direct', 'group')),
    name       TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS members (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_id    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);

  CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id       INTEGER NOT NULL REFERENCES users(id),
    kind            TEXT NOT NULL CHECK (kind IN ('text', 'image')),
    body            TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    edited_at       INTEGER,
    deleted_at      INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id);

  CREATE TABLE IF NOT EXISTS listings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price       TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL,
    image       TEXT,
    status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'sold')),
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_listings_status ON listings(status, id);
  CREATE INDEX IF NOT EXISTS idx_listings_user ON listings(user_id, id DESC);

  CREATE TABLE IF NOT EXISTS rides (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    accepted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('request', 'offer')),
    pickup      TEXT NOT NULL,
    destination TEXT NOT NULL,
    ride_time   TEXT NOT NULL DEFAULT '',
    seats       INTEGER NOT NULL DEFAULT 1,
    fare        TEXT NOT NULL DEFAULT '',
    notes       TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'completed', 'cancelled')),
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rides_status ON rides(status, id);
  CREATE INDEX IF NOT EXISTS idx_rides_user ON rides(user_id, id DESC);

  CREATE TABLE IF NOT EXISTS community_posts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    section     TEXT NOT NULL CHECK (section IN ('education', 'jobs', 'health', 'news')),
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    organization TEXT NOT NULL DEFAULT '',
    area        TEXT NOT NULL DEFAULT '',
    link        TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_community_posts_section ON community_posts(section, id);
`);

const userColumns = db.prepare('PRAGMA table_info(users)').all();
if (!userColumns.some((column) => column.name === 'pin_reset_required')) {
  db.exec('ALTER TABLE users ADD COLUMN pin_reset_required INTEGER NOT NULL DEFAULT 0');
}
if (!userColumns.some((column) => column.name === 'is_admin')) {
  db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
}
if (!userColumns.some((column) => column.name === 'email')) {
  db.exec('ALTER TABLE users ADD COLUMN email TEXT');
}
if (!userColumns.some((column) => column.name === 'google_sub')) {
  db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
}
if (!userColumns.some((column) => column.name === 'is_bot')) {
  db.exec('ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0');
}
if (!userColumns.some((column) => column.name === 'adult_attested_at')) {
  db.exec('ALTER TABLE users ADD COLUMN adult_attested_at INTEGER NOT NULL DEFAULT 0');
}

const messageColumns = db.prepare('PRAGMA table_info(messages)').all();
if (!messageColumns.some((column) => column.name === 'edited_at')) {
  db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
}
if (!messageColumns.some((column) => column.name === 'deleted_at')) {
  db.exec('ALTER TABLE messages ADD COLUMN deleted_at INTEGER');
}

const sessionColumns = db.prepare('PRAGMA table_info(sessions)').all();
if (!sessionColumns.some((column) => column.name === 'expires_at')) {
  db.exec('ALTER TABLE sessions ADD COLUMN expires_at INTEGER');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)');

const currentUserColumns = db.prepare('PRAGMA table_info(users)').all();
const userColumnsByName = new Map(currentUserColumns.map((column) => [column.name, column]));
if (['phone', 'pin_hash', 'salt'].some((name) => userColumnsByName.get(name)?.notnull)) {
  db.exec('PRAGMA foreign_keys = OFF');
  let transactionStarted = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    transactionStarted = true;
    db.exec(`
      CREATE TABLE users_google_optional (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        phone      TEXT UNIQUE,
        name       TEXT NOT NULL,
        pin_hash   TEXT,
        salt       TEXT,
        pin_reset_required INTEGER NOT NULL DEFAULT 0,
        is_admin   INTEGER NOT NULL DEFAULT 0,
        is_bot     INTEGER NOT NULL DEFAULT 0,
        adult_attested_at INTEGER NOT NULL DEFAULT 0,
        role       TEXT NOT NULL DEFAULT '',
        area       TEXT NOT NULL DEFAULT '',
        bio        TEXT NOT NULL DEFAULT '',
        avatar     TEXT,
        created_at INTEGER NOT NULL,
        email      TEXT,
        google_sub TEXT
      );
      INSERT INTO users_google_optional
        (id, phone, name, pin_hash, salt, pin_reset_required, is_admin, is_bot, adult_attested_at, role, area, bio, avatar, created_at, email, google_sub)
      SELECT id, phone, name, pin_hash, salt, pin_reset_required, is_admin,
             CASE WHEN typeof(is_bot) = 'integer' THEN is_bot ELSE 0 END,
             adult_attested_at,
             role, area, bio, avatar, created_at, email, google_sub
      FROM users;
      DROP TABLE users;
      ALTER TABLE users_google_optional RENAME TO users;
    `);
    db.exec('COMMIT');
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email COLLATE NOCASE)
    WHERE email IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub)
    WHERE google_sub IS NOT NULL;

  CREATE TABLE IF NOT EXISTS user_photos (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    url        TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, url)
  );
  CREATE TABLE IF NOT EXISTS user_crushes (
    sender_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (sender_id, target_id),
    CHECK (sender_id <> target_id)
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS adult_videos (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    title        TEXT NOT NULL,
    source_type  TEXT NOT NULL CHECK (source_type IN ('upload', 'link')),
    external_url TEXT,
    file_name    TEXT,
    mime_type    TEXT,
    uploader_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    uploader_name TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    CHECK (
      (source_type = 'link' AND external_url IS NOT NULL AND file_name IS NULL AND mime_type IS NULL)
      OR
      (source_type = 'upload' AND external_url IS NULL AND file_name IS NOT NULL AND mime_type IS NOT NULL)
    )
  );
  CREATE INDEX IF NOT EXISTS idx_adult_videos_created ON adult_videos(created_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS saved_listings (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, listing_id)
  );

  CREATE TABLE IF NOT EXISTS user_reviews (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    reviewer_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating         INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    comment        TEXT NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL,
    CHECK (reviewer_id <> target_user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_user_reviews_target ON user_reviews(target_user_id, id);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint   TEXT UNIQUE NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);
  INSERT OR IGNORE INTO user_photos (user_id, url, created_at)
    SELECT id, avatar, created_at FROM users WHERE avatar IS NOT NULL;
`);

const adminPhone = process.env.APAAMAN_ADMIN_PHONE?.replace(/[^\d+]/g, '').slice(0, 20);
const adminPin = process.env.APAAMAN_ADMIN_PIN;
if (adminPhone || adminPin) {
  if (!adminPhone || !/^\d{4,6}$/.test(adminPin || '')) {
    throw new Error('Set both APAAMAN_ADMIN_PHONE and a 4–6 digit APAAMAN_ADMIN_PIN to bootstrap an admin.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const pinHash = crypto.scryptSync(adminPin, salt, 64).toString('hex');
  const existingAdmin = db.prepare('SELECT id FROM users WHERE phone = ?').get(adminPhone);
  if (!existingAdmin) {
    db.prepare(
      `INSERT INTO users (phone, name, pin_hash, salt, is_admin, role, area, bio, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(adminPhone, 'Administrator', pinHash, salt, 1, 'admin', 'Administration', 'Community administrator', Date.now());
  } else {
    db.prepare(
      `UPDATE users SET name = ?, pin_hash = ?, salt = ?, pin_reset_required = 0, is_admin = 1, role = ? WHERE phone = ?`,
    ).run('Administrator', pinHash, salt, 'admin', adminPhone);
  }
}

const botRemoved = db.prepare('SELECT value FROM app_settings WHERE key = ?').get('abigail_removed');
if (botRemoved?.value !== '1') {
  const abigail = db.prepare('SELECT id FROM users WHERE is_bot = 1 AND phone IS NULL LIMIT 1').get();
  if (!abigail) {
    db.prepare(
      `INSERT INTO users (name, role, area, bio, avatar, is_bot, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      'Abigail', 'Assistant', 'Apaaman', 'Age 22 · Community assistant',
      '/uploads/abigail-profile.jpg', Date.now());
  } else {
    db.prepare(
      `UPDATE users SET name = ?, role = ?, area = ?, bio = ?, avatar = ?
       WHERE id = ?`,
    ).run(
      'Abigail', 'Assistant', 'Apaaman', 'Age 22 · Community assistant',
      '/uploads/abigail-profile.jpg', abigail.id);
  }
}

module.exports = {
  get: (sql, ...params) => db.prepare(sql).get(...params),
  all: (sql, ...params) => db.prepare(sql).all(...params),
  run: (sql, ...params) => db.prepare(sql).run(...params),
  transaction(fn) {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  },
};
