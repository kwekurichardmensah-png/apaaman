-- Apaaman D1 Database Schema
-- Run with: wrangler d1 execute apaaman --file=schema.sql

PRAGMA foreign_keys = ON;

-- Users table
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
    email      TEXT,
    google_sub TEXT,
    created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL;

-- Sessions table
CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
);

-- Conversations
CREATE TABLE IF NOT EXISTS conversations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    type       TEXT NOT NULL CHECK (type IN ('direct', 'group')),
    name       TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL,
    last_body  TEXT,
    last_kind  TEXT,
    last_at    INTEGER,
    last_sender INTEGER
);

-- Members
CREATE TABLE IF NOT EXISTS members (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_id    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);

-- Messages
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

-- Listings (Marketplace)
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

-- Rides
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

-- Community Posts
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

-- User Photos
CREATE TABLE IF NOT EXISTS user_photos (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    url        TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, url)
);

-- User Crushes
CREATE TABLE IF NOT EXISTS user_crushes (
    sender_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (sender_id, target_id),
    CHECK (sender_id <> target_id)
);

-- App Settings
CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Adult Videos (18+)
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

-- Insert default bot if not exists
INSERT OR IGNORE INTO users (name, role, area, bio, avatar, is_bot, created_at)
VALUES ('Abigail', 'Assistant', 'Apaaman', 'Age 22 · Community assistant', '/uploads/abigail-profile.jpg', 1, strftime('%s', 'now') * 1000);
