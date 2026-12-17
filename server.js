'use strict';
const express = require('express');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { Server } = require('socket.io');
const { OAuth2Client } = require('google-auth-library');
const db = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID?.trim() || '';
const TMDB_API_KEY = process.env.TMDB_API_KEY?.trim() || '';
const googleClient = new OAuth2Client();
const storageRoot = process.env.APAAMAN_STORAGE_DIR || __dirname;
const UPLOAD_DIR = path.join(storageRoot, 'uploads');
const ADULT_VIDEO_DIR = path.join(storageRoot, 'adult-videos');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(ADULT_VIDEO_DIR, { recursive: true });
const BOT_DIR = path.join(UPLOAD_DIR, 'bots', 'abigail');
fs.mkdirSync(BOT_DIR, { recursive: true });

const CATEGORIES = ['Crops & Food', 'Livestock', 'Tools & Equipment', 'Household', 'Services', 'Other'];
const COMMUNITY_SECTIONS = ['education', 'jobs', 'health', 'news'];
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
const MAX_ADULT_VIDEO_BYTES = 18 * 1024 * 1024;
const UPLOAD_RE = /^\/uploads\/[a-f0-9]{32}\.(jpg|png|webp|gif)$/;
const MAX_PROFILE_PHOTOS = 6;
const USER_COLS = 'u.id, u.phone, u.name, u.role, u.area, u.bio, u.avatar, u.is_bot, u.created_at';
const AUTH_USER_COLS = `${USER_COLS}, u.pin_reset_required, u.is_admin, u.email, u.adult_attested_at`;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.disable('x-powered-by');
// Content-Security-Policy: allows exactly what the app uses (Google sign-in script,
// YouTube trailers, OpenStreetMap tiles, TMDB posters, blob previews for media).
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://accounts.google.com/gsi/client",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data: https://tile.openstreetmap.org https://image.tmdb.org",
  "media-src 'self' blob:",
  "connect-src 'self' https://accounts.google.com/gsi/",
  "frame-src https://accounts.google.com https://www.youtube-nocookie.com",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', CSP);
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Permissions-Policy', 'camera=(), microphone=(), payment=(), geolocation=(self)');
  next();
});

// API routes first - JSON body parser
app.use('/api', express.json({ limit: '100kb' }));

// Static files after API routes
app.use('/.well-known', express.static(path.join(__dirname, 'public', '.well-known')));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/leaflet', express.static(path.join(__dirname, 'node_modules', 'leaflet', 'dist')));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '30d', immutable: true }));

// ---------------------------------------------------------------- helpers
class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new UserError(message, status); };
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const normPhone = (v) => String(v ?? '').replace(/[^\d+]/g, '').slice(0, 20);
const hashPin = (pin, salt) => crypto.scryptSync(pin, salt, 64).toString('hex');
const pinMatches = (pin, salt, hash) =>
  crypto.timingSafeEqual(Buffer.from(hashPin(pin, salt), 'hex'), Buffer.from(hash, 'hex'));
const imageOrNull = (v) => {
  if (!v) return null;
  if (typeof v !== 'string' || !UPLOAD_RE.test(v)) fail('Invalid image.');
  return v;
};
const getUser = (id, includePinReset = false) =>
  db.get(`SELECT ${includePinReset ? AUTH_USER_COLS : USER_COLS} FROM users u WHERE u.id = ?`, id);
const getUserPhotos = (userId) =>
  db.all('SELECT id, url, created_at FROM user_photos WHERE user_id = ? ORDER BY id', userId);

// Wraps a handler: return value is sent as JSON, thrown errors go to the error handler.
const handle = (fn) => (req, res, next) => {
  try {
    const out = fn(req, res);
    if (out !== undefined) res.json(out);
  } catch (err) { next(err); }
};
function userByToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const now = Date.now();
  const user = db.get(
    `SELECT ${AUTH_USER_COLS}, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`, token);
  if (!user) return null;
  if (user.expires_at && user.expires_at < now) {
    db.run('DELETE FROM sessions WHERE token = ?', token);
    return null;
  }
  return user;
}

function auth(req, res, next) {
  const header = req.get('authorization') || '';
  const user = header.startsWith('Bearer ') ? userByToken(header.slice(7)) : null;
  if (!user) return res.status(401).json({ error: 'Please log in again.' });
  if (user.pin_reset_required &&
      !['/api/me', '/api/me/change-pin', '/api/logout'].includes(req.path)) {
    return res.status(403).json({ error: 'Change your temporary PIN before continuing.' });
  }
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user.is_admin) return res.status(403).json({ error: 'Admin access required.' });
  next();
}

function requireAdultAttestation(req, res, next) {
  if (!req.user.adult_attested_at) {
    return res.status(403).json({ error: 'Confirm that you are 18 or older to access this section.' });
  }
  next();
}

function startSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + 90 * 24 * 60 * 60 * 1000; // 90 days
  try {
    db.run('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', token, userId, now, expiresAt);
  } catch (e) {
    if (!e.message.includes('expires_at')) throw e;
    db.run('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)', token, userId, now);
  }
  return { token, user: getUser(userId, true) };
}

async function verifyGoogleIdentity(credential) {
  if (!GOOGLE_CLIENT_ID) fail('Google sign-in is not configured on this server.', 503);
  if (typeof credential !== 'string' || credential.length > 10000) {
    fail('Google sign-in could not be verified. Please try again.', 401);
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    payload = ticket.getPayload();
  } catch (error) {
    console.warn('Google ID token verification failed:', error.message);
    fail('Google sign-in could not be verified. Please try again.', 401);
  }
  if (!payload?.sub || !payload.email || payload.email_verified !== true) {
    fail('Use a Google account with a verified email address.', 401);
  }
  return {
    sub: payload.sub,
    email: payload.email.trim().toLowerCase(),
    name: text(payload.name, 40),
  };
}

// Simple protection against guessing PINs: 5 wrong tries locks the number for 5 minutes.
const attempts = new Map();
function checkLock(phone) {
  const a = attempts.get(phone);
  if (a && a.until > Date.now()) fail('Too many wrong PINs. Try again in a few minutes.', 429);
}
function recordFailure(phone) {
  const a = attempts.get(phone) || { count: 0, until: 0 };
  a.count += 1;
  if (a.count >= 5) { a.count = 0; a.until = Date.now() + 5 * 60 * 1000; }
  attempts.set(phone, a);
}

const mapSearchCache = new Map();
let mapSearchQueue = Promise.resolve();
let lastMapSearchAt = 0;
function searchOpenStreetMap(query) {
  const request = mapSearchQueue.then(async () => {
    const wait = Math.max(0, 1000 - (Date.now() - lastMapSearchAt));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastMapSearchAt = Date.now();

    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.search = new URLSearchParams({ q: query, format: 'jsonv2', limit: '5', countrycodes: 'gh' });
    let response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Apaaman/0.1 (+https://apaaman.site)',
        },
        signal: AbortSignal.timeout(10000),
      });
    } catch (err) {
      console.error('OpenStreetMap place search failed:', err);
      fail('Place search is temporarily unavailable.', 503);
    }
    if (!response.ok) {
      console.error('OpenStreetMap place search returned:', response.status);
      fail('Place search is temporarily unavailable.', 503);
    }

    let results;
    try {
      results = await response.json();
    } catch (err) {
      console.error('OpenStreetMap returned invalid place search data:', err);
      fail('Place search is temporarily unavailable.', 503);
    }
    if (!Array.isArray(results)) fail('Place search is temporarily unavailable.', 503);
    return results
      .filter((place) => place && typeof place === 'object' &&
        Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lon)) &&
        typeof place.display_name === 'string' && place.display_name)
      .slice(0, 5)
      .map((place) => ({
        name: text(place.name || place.display_name.split(',')[0], 80),
        displayName: text(place.display_name, 200),
        lat: Number(place.lat),
        lon: Number(place.lon),
      }));
  });
  mapSearchQueue = request.then(() => undefined, () => undefined);
  return request;
}

app.get('/api/map/search', auth, async (req, res, next) => {
  try {
    const query = text(req.query.q, 100);
    if (!query) fail('Enter a place to search for.');
    const key = query.toLocaleLowerCase();
    const cached = mapSearchCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return res.json({ places: cached.places });
    if (cached) mapSearchCache.delete(key);

    const places = await searchOpenStreetMap(query);
    if (mapSearchCache.size >= 500) mapSearchCache.delete(mapSearchCache.keys().next().value);
    mapSearchCache.set(key, { places, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
    return res.json({ places });
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/users', auth, requireAdmin, handle((req) => {
  const name = text(req.body?.name, 40);
  const phone = normPhone(req.body?.phone);
  const avatar = imageOrNull(req.body?.avatar);
  if (!name) fail('Please enter the member name.');
  if (phone.replace(/\D/g, '').length < 6) fail('Please enter a valid phone number.');
  if (db.get('SELECT id FROM users WHERE phone = ?', phone)) fail('This phone number is already registered.', 409);
  if (avatar && !fs.existsSync(path.join(UPLOAD_DIR, path.basename(avatar)))) {
    fail('Upload the profile photo before adding the member.');
  }
  const temporaryPin = String(crypto.randomInt(100000, 1000000));
  const salt = crypto.randomBytes(16).toString('hex');
  const userId = db.transaction(() => {
    const created = db.run(
      `INSERT INTO users (phone, name, pin_hash, salt, pin_reset_required, role, area, avatar, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      phone, name, hashPin(temporaryPin, salt), salt,
      text(req.body?.role, 40), text(req.body?.area, 40), avatar, Date.now());
    const id = Number(created.lastInsertRowid);
    if (avatar) db.run('INSERT INTO user_photos (user_id, url, created_at) VALUES (?, ?, ?)', id, avatar, Date.now());
    return id;
  });
  return { user: getUser(userId, true), temporaryPin };
}));

app.get('/api/admin/users', auth, requireAdmin, handle((req) => {
  const query = text(req.query.q, 60);
  if (!query) return { users: [] };
  const namePattern = `%${query}%`;
  const phoneQuery = /\d/.test(query) ? `%${normPhone(query)}%` : null;
  const users = phoneQuery
    ? db.all(
      `SELECT id, phone, name, role, area, is_admin FROM users
       WHERE id <> ? AND is_bot = 0 AND (name LIKE ? COLLATE NOCASE OR phone LIKE ?)
       ORDER BY name COLLATE NOCASE LIMIT 50`, req.user.id, namePattern, phoneQuery)
    : db.all(
      `SELECT id, phone, name, role, area, is_admin FROM users
       WHERE id <> ? AND is_bot = 0 AND name LIKE ? COLLATE NOCASE
       ORDER BY name COLLATE NOCASE LIMIT 50`, req.user.id, namePattern);
  return { users };
}));

app.post('/api/admin/users/:id/admin', auth, requireAdmin, handle((req) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) fail('Account not found.', 404);
  if (typeof req.body?.is_admin !== 'boolean') fail('Choose whether this account should be an administrator.');

  let updatedUser;
  db.transaction(() => {
    const user = db.get('SELECT id, name, phone, is_admin, is_bot FROM users WHERE id = ?', userId);
    if (!user || user.is_bot) fail('Account not found.', 404);
    if (user.id === req.user.id && !req.body.is_admin) {
      fail('You cannot remove your own administrator access.', 400);
    }
    if (Boolean(user.is_admin) === req.body.is_admin) {
      updatedUser = user;
      return;
    }
    if (!req.body.is_admin && db.get('SELECT COUNT(*) AS count FROM users WHERE is_admin = 1').count <= 1) {
      fail('At least one administrator must remain.', 400);
    }
    db.run('UPDATE users SET is_admin = ? WHERE id = ?', Number(req.body.is_admin), userId);
    updatedUser = db.get('SELECT id, name, phone, is_admin FROM users WHERE id = ?', userId);
  });
  return { user: updatedUser };
}));

app.get('/api/admin/bot', auth, requireAdmin, handle(() => {
  const bot = db.get(
    `SELECT id, name, role, area, bio, avatar, is_bot FROM users WHERE is_bot = 1 LIMIT 1`) || null;
  const files = fs.readdirSync(BOT_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => ({
      name: entry.name,
      url: `/uploads/bots/abigail/${encodeURIComponent(entry.name)}`,
      type: entry.name.toLowerCase(),
      size: fs.statSync(path.join(BOT_DIR, entry.name)).size,
    }));
  return { bot, files };
}));

app.delete('/api/admin/bot', auth, requireAdmin, handle(() => {
  const bot = db.get('SELECT id FROM users WHERE is_bot = 1 LIMIT 1');
  if (!bot) fail('Bot account not found.', 404);
  db.transaction(() => {
    const conversations = db.all(
      `SELECT c.id, c.type FROM conversations c
         JOIN members m ON m.conversation_id = c.id
        WHERE m.user_id = ?`, bot.id);
    for (const conversation of conversations) {
      if (conversation.type === 'direct') {
        db.run('DELETE FROM conversations WHERE id = ?', conversation.id);
      } else {
        db.run('DELETE FROM messages WHERE conversation_id = ? AND sender_id = ?', conversation.id, bot.id);
        db.run('DELETE FROM members WHERE conversation_id = ? AND user_id = ?', conversation.id, bot.id);
      }
    }
    db.run('DELETE FROM messages WHERE sender_id = ?', bot.id);
    db.run('UPDATE conversations SET created_by = NULL WHERE created_by = ?', bot.id);
    db.run('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', 'abigail_removed', '1');
    db.run('DELETE FROM users WHERE id = ?', bot.id);
  });
  return { removed: true };
}));

app.put('/api/admin/bot', auth, requireAdmin, handle((req) => {
  const bot = db.get('SELECT id FROM users WHERE is_bot = 1 LIMIT 1');
  if (!bot) fail('Bot account not found.', 404);
  const name = text(req.body.name, 40);
  if (!name) fail('Please enter a bot name.');
  db.run(
    'UPDATE users SET name = ?, role = ?, area = ?, bio = ?, avatar = ? WHERE id = ?',
    name,
    text(req.body.role, 40),
    text(req.body.area, 40),
    text(req.body.bio, 500),
    text(req.body.avatar, 300),
    bot.id);
  return {
    bot: db.get(
      'SELECT id, name, role, area, bio, avatar, is_bot FROM users WHERE id = ?',
      bot.id),
  };
}));

app.post('/api/admin/bot/knowledge', auth, requireAdmin,
  express.raw({
    limit: '10mb',
    type: [
      'text/plain',
      'text/csv',
      'text/markdown',
      'application/json',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/octet-stream',
    ],
  }),
  handle((req) => {
    const filename = path.basename(String(req.query.name || 'knowledge.txt')).replace(/[^\w.-]/g, '-').slice(0, 120);
    if (!filename) fail('Choose a file name.');
    const allowed = /\.(txt|md|csv|json|pdf|doc|docx|jpg|jpeg|png|webp)$/i.test(filename);
    if (!allowed) fail('Upload text, JSON, CSV, PDF, DOC/DOCX, or image files.');
    fs.writeFileSync(path.join(BOT_DIR, filename), req.body);
    return { ok: true, file: filename };
  }));

app.delete('/api/admin/bot/knowledge', auth, requireAdmin, handle((req) => {
  const filename = path.basename(String(req.query.name || ''));
  const filePath = path.join(BOT_DIR, filename);
  if (!filename || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    fail('Knowledge file not found.', 404);
  }
  fs.unlinkSync(filePath);
  return { ok: true };
}));

app.post('/api/admin/users/:id/reset-pin', auth, requireAdmin, handle((req) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) fail('Account not found.', 404);
  const user = db.get('SELECT id, phone FROM users WHERE id = ?', userId);
  if (!user) fail('Account not found.', 404);
  if (!user.phone) fail('This account has no phone login. The member can add one from profile settings.', 400);
  if (user.id === req.user.id) fail('Use your profile to change your own PIN.', 400);

  const temporaryPin = String(crypto.randomInt(100000, 1000000));
  const salt = crypto.randomBytes(16).toString('hex');
  db.transaction(() => {
    db.run(
      'UPDATE users SET pin_hash = ?, salt = ?, pin_reset_required = 1 WHERE id = ?',
      hashPin(temporaryPin, salt), salt, userId);
    db.run('DELETE FROM sessions WHERE user_id = ?', userId);
  });
  io.in(`user:${userId}`).disconnectSockets(true);
  return { temporaryPin };
}));

function isMember(conversationId, userId) {
  return !!db.get('SELECT 1 FROM members WHERE conversation_id = ? AND user_id = ?', conversationId, userId);
}
function memberIds(conversationId) {
  return db.all('SELECT user_id FROM members WHERE conversation_id = ?', conversationId).map((r) => r.user_id);
}
const toRooms = (ids) => ids.map((id) => `user:${id}`);

function getBotReply(question) {
  const bot = db.get('SELECT name FROM users WHERE is_bot = 1 LIMIT 1');
  const query = text(question, 2000).toLowerCase();
  if (!query) return null;
  if (/^(hi|hello|hey|good morning|good afternoon|good evening)\b/.test(query)) {
    return `Hello! I'm ${bot?.name || 'Abigail'}, your community assistant. Ask me about the information added by an administrator.`;
  }
  const stopWords = new Set(['about', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'the', 'is', 'are', 'can', 'please']);
  const terms = query.match(/[a-z0-9]+/g)?.filter((term) => term.length >= 3 && !stopWords.has(term)) || [];

  // mtime-keyed cache: [mtime string, entries array]
  if (!getBotReply._cache) getBotReply._cache = { mtime: '', entries: new Map() };
  const currentMtime = fs.statSync(BOT_DIR, { withFileTypes: true }).mtime.toISOString();
  if (getBotReply._cache.mtime !== currentMtime) {
    getBotReply._cache.entries.clear();
    getBotReply._cache.mtime = currentMtime;
  }

  const queryKey = terms.sort().join('|');
  let cached = getBotReply._cache.entries.get(queryKey);
  if (cached === undefined) {
    const matches = [];
    const cacheDir = fs.readdirSync(BOT_DIR, { withFileTypes: true });
    for (const entry of cacheDir) {
      if (!entry.isFile()) continue;
      if (!/\.(txt|md|csv|json)$/i.test(entry.name)) continue;
      const source = fs.readFileSync(path.join(BOT_DIR, entry.name), 'utf8');
      const chunks = source.split(/\n{2,}|(?<=\.)\s+/).map((chunk) => chunk.trim()).filter(Boolean);
      for (const chunk of chunks) {
        const lower = chunk.toLowerCase();
        const score = terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
        if (score > 0) matches.push({ score, chunk, file: entry.name });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    if (matches.length) {
      const best = matches[0];
      cached = { chunk: best.chunk.slice(0, 800), file: best.file };
    } else {
      cached = null;
    }
    getBotReply._cache.entries.set(queryKey, cached);
  }
  const result = cached;
  if (result?.chunk) return `${result.chunk}\n\nSource: ${result.file}`;
  return 'I could not find that in the information available to me. Try asking in a different way or ask an administrator to add a knowledge file.';
}

// Shapes a conversation row for a particular user (direct chats show the other person).
function conversationFor(row, userId) {
  const members = db.all(
    `SELECT u.id, u.name, u.phone, u.avatar, u.role, m.last_read_id FROM members m JOIN users u ON u.id = m.user_id
     WHERE m.conversation_id = ?`, row.id);
  const out = {
    id: row.id,
    type: row.type,
    created_at: row.created_at,
    member_count: members.length,
    last_body: row.last_body ?? null,
    last_kind: row.last_kind ?? null,
    last_at: row.last_at ?? null,
    last_sender: row.last_sender ?? null,
    last_sender_name: row.last_sender_name ?? null,
    unread: row.unread ?? 0,
  };
  if (row.type === 'direct') {
    const other = members.find((m) => m.id !== userId) || members[0] || {};
    Object.assign(out, {
      title: other.name || 'Unknown', avatar: other.avatar || null, avatar_id: other.id,
      other_id: other.id, other_phone: other.phone || '', other_role: other.role || '',
      other_last_read_id: other.last_read_id || 0,
    });
  } else {
    Object.assign(out, { title: row.name, avatar: null, avatar_id: row.id });
  }
  return out;
}

// ---------------------------------------------------------------- accounts
app.post('/api/register', handle((req) => {
  const phone = normPhone(req.body.phone);
  const name = text(req.body.name, 40);
  const pin = String(req.body.pin ?? '');
  if (!name) fail('Please enter your name.');
  if (phone.replace(/\D/g, '').length < 6) fail('Please enter a valid phone number.');
  if (!/^\d{4,6}$/.test(pin)) fail('Your PIN must be 4 to 6 digits.');
  if (db.get('SELECT id FROM users WHERE phone = ?', phone)) {
    fail('This phone number is already registered. Please log in instead.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const r = db.run(
    `INSERT INTO users (phone, name, pin_hash, salt, role, area, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    phone, name, hashPin(pin, salt), salt, text(req.body.role, 40), text(req.body.area, 40), Date.now());
  return startSession(Number(r.lastInsertRowid));
}));

app.get('/api/auth/google/config', handle(() => ({ clientId: GOOGLE_CLIENT_ID || null })));

app.post('/api/auth/google/reset-pin', async (req, res, next) => {
  try {
    const identity = await verifyGoogleIdentity(req.body?.credential);
    const newPin = String(req.body?.newPin ?? '');
    if (!/^\d{4,6}$/.test(newPin)) fail('Your new PIN must be 4 to 6 digits.');

    const salt = crypto.randomBytes(16).toString('hex');
    const token = crypto.randomBytes(32).toString('hex');
    const createdAt = Date.now();
    const userId = db.transaction(() => {
      let account = db.get('SELECT id, phone FROM users WHERE google_sub = ?', identity.sub);
      if (!account) {
        account = db.get(
          'SELECT id, google_sub, phone FROM users WHERE email = ? COLLATE NOCASE', identity.email);
        if (account?.google_sub && account.google_sub !== identity.sub) {
          fail('This Google account is not linked to the account that owns this email.', 409);
        }
        if (account) {
          db.run('UPDATE users SET google_sub = ? WHERE id = ?', identity.sub, account.id);
        }
      }
      if (!account) {
        fail('This Google account is not linked to an Apaaman account. Contact an administrator for help.', 404);
      }
      if (!account.phone) {
        fail('This account has no phone login. Add one from profile settings after signing in with Google.', 400);
      }

      db.run(
        'UPDATE users SET pin_hash = ?, salt = ?, pin_reset_required = 0 WHERE id = ?',
        hashPin(newPin, salt), salt, account.id);
      db.run('DELETE FROM sessions WHERE user_id = ?', account.id);
      db.run('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)',
        token, account.id, createdAt);
      return account.id;
    });

    io.in(`user:${userId}`).disconnectSockets(true);
    return res.json({ token, user: getUser(userId, true) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/login/google', async (req, res, next) => {
  try {
    const identity = await verifyGoogleIdentity(req.body?.credential);
    const account = db.transaction(() => {
      const linked = db.get('SELECT id FROM users WHERE google_sub = ?', identity.sub);
      if (linked) return { userId: linked.id };

      const emailAccount = db.get(
        'SELECT id, google_sub FROM users WHERE email = ? COLLATE NOCASE', identity.email);
      if (emailAccount) {
        if (emailAccount.google_sub && emailAccount.google_sub !== identity.sub) {
          fail('This email is linked to a different Google account. Contact an administrator.', 409);
        }
        db.run('UPDATE users SET google_sub = ? WHERE id = ?', identity.sub, emailAccount.id);
        return { userId: emailAccount.id };
      }

      const name = text(identity.name || identity.email.split('@')[0], 40) || 'Apaaman member';
      const created = db.run(
        `INSERT INTO users (name, email, google_sub, created_at)
         VALUES (?, ?, ?, ?)`,
        name, identity.email, identity.sub, Date.now());
      return { userId: Number(created.lastInsertRowid) };
    });

    return res.json(startSession(account.userId));
  } catch (error) {
    next(error);
  }
});

app.post('/api/login', handle((req) => {
  const phone = normPhone(req.body.phone);
  const pin = String(req.body.pin ?? '');
  checkLock(phone);
  const row = db.get('SELECT id, pin_hash, salt FROM users WHERE phone = ?', phone);
  const ok = row && pinMatches(pin, row.salt, row.pin_hash);
  if (!ok) { recordFailure(phone); fail('Wrong phone number or PIN.'); }
  attempts.delete(phone);
  return startSession(row.id);
}));

app.post('/api/logout', auth, handle((req) => {
  db.run('DELETE FROM sessions WHERE token = ?', req.get('authorization').slice(7));
  return { ok: true };
}));

app.get('/api/me', auth, handle((req) => ({ user: req.user })));

app.post('/api/me/link-google', auth, async (req, res, next) => {
  try {
    const identity = await verifyGoogleIdentity(req.body?.credential);
    db.transaction(() => {
      const linkedSub = db.get('SELECT id FROM users WHERE google_sub = ?', identity.sub);
      if (linkedSub && linkedSub.id !== req.user.id) {
        fail('This Google account is already linked to another Apaaman account.', 409);
      }
      const emailOwner = db.get(
        'SELECT id FROM users WHERE email = ? COLLATE NOCASE', identity.email);
      if (emailOwner && emailOwner.id !== req.user.id) {
        fail('This verified email is already used by another Apaaman account.', 409);
      }
      const current = db.get('SELECT google_sub FROM users WHERE id = ?', req.user.id);
      if (current.google_sub && current.google_sub !== identity.sub) {
        fail('A different Google account is already linked to this Apaaman account.', 409);
      }
      db.run('UPDATE users SET email = ?, google_sub = ? WHERE id = ?',
        identity.email, identity.sub, req.user.id);
    });
    return res.json({ user: getUser(req.user.id, true) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/me/phone-login', auth, handle((req) => {
  if (req.user.phone) fail('Phone login is already set up for this account.', 409);
  const phone = normPhone(req.body?.phone);
  const pin = String(req.body?.pin ?? '');
  if (phone.replace(/\D/g, '').length < 6) fail('Please enter a valid phone number.');
  if (!/^\d{4,6}$/.test(pin)) fail('Your PIN must be 4 to 6 digits.');
  if (db.get('SELECT id FROM users WHERE phone = ?', phone)) {
    fail('This phone number is already registered.', 409);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  db.run(
    'UPDATE users SET phone = ?, pin_hash = ?, salt = ?, pin_reset_required = 0 WHERE id = ?',
    phone, hashPin(pin, salt), salt, req.user.id);
  return { user: getUser(req.user.id, true) };
}));

app.post('/api/me/change-pin', auth, handle((req) => {
  const currentPin = String(req.body?.currentPin ?? '');
  const newPin = String(req.body?.newPin ?? '');
  if (!/^\d{4,6}$/.test(currentPin)) fail('Enter your current PIN.');
  if (!/^\d{4,6}$/.test(newPin)) fail('Your new PIN must be 4 to 6 digits.');
  if (currentPin === newPin) fail('Choose a different PIN.');

  const account = db.get('SELECT pin_hash, salt FROM users WHERE id = ?', req.user.id);
  if (!account?.pin_hash || !account.salt) {
    fail('This account does not have a phone login yet. Add one from profile settings.', 400);
  }
  if (!pinMatches(currentPin, account.salt, account.pin_hash)) fail('Your current PIN is incorrect.');

  const salt = crypto.randomBytes(16).toString('hex');
  const token = req.get('authorization').slice(7);
  db.transaction(() => {
    db.run(
      'UPDATE users SET pin_hash = ?, salt = ?, pin_reset_required = 0 WHERE id = ?',
      hashPin(newPin, salt), salt, req.user.id);
    db.run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', req.user.id, token);
  });
  io.in(`user:${req.user.id}`).disconnectSockets(true);
  return { user: getUser(req.user.id, true) };
}));

app.put('/api/me', auth, handle((req) => {
  const name = text(req.body.name, 40);
  if (!name) fail('Please enter your name.');
  db.run('UPDATE users SET name = ?, role = ?, area = ?, bio = ?, avatar = ? WHERE id = ?',
    name, text(req.body.role, 40), text(req.body.area, 40), text(req.body.bio, 300),
    imageOrNull(req.body.avatar), req.user.id);
  return { user: getUser(req.user.id, true) };
}));

app.get('/api/me/photos', auth, handle((req) => ({ photos: getUserPhotos(req.user.id) })));

app.post('/api/me/photos', auth, handle((req) => {
  const url = imageOrNull(req.body?.url);
  if (!url || !fs.existsSync(path.join(UPLOAD_DIR, path.basename(url)))) {
    fail('Upload a profile photo before adding it.');
  }
  const existing = db.get('SELECT id FROM user_photos WHERE user_id = ? AND url = ?', req.user.id, url);
  if (!existing) {
    const count = db.get('SELECT COUNT(*) AS count FROM user_photos WHERE user_id = ?', req.user.id).count;
    if (count >= MAX_PROFILE_PHOTOS) fail(`You can add up to ${MAX_PROFILE_PHOTOS} profile photos.`);
    db.transaction(() => {
      db.run('INSERT INTO user_photos (user_id, url, created_at) VALUES (?, ?, ?)',
        req.user.id, url, Date.now());
      db.run('UPDATE users SET avatar = COALESCE(avatar, ?) WHERE id = ?', url, req.user.id);
    });
  }
  return { photos: getUserPhotos(req.user.id), user: getUser(req.user.id, true) };
}));

app.delete('/api/me/photos/:id', auth, handle((req) => {
  const photo = db.get(
    'SELECT id, url FROM user_photos WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  if (!photo) fail('Profile photo not found.', 404);
  db.transaction(() => {
    db.run('DELETE FROM user_photos WHERE id = ?', photo.id);
    db.run(
      `UPDATE users SET avatar = (
         SELECT url FROM user_photos WHERE user_id = ? ORDER BY id LIMIT 1
       ) WHERE id = ? AND avatar = ?`,
      req.user.id, req.user.id, photo.url);
  });
  return { photos: getUserPhotos(req.user.id), user: getUser(req.user.id, true) };
}));

// ---------------------------------------------------------------- directory
app.get('/api/users', auth, handle((req) => {
  const q = `%${text(req.query.q, 60)}%`;
  return {
    users: db.all(
      `SELECT ${USER_COLS} FROM users u WHERE u.name LIKE ? OR u.role LIKE ? OR u.area LIKE ?
       ORDER BY u.name COLLATE NOCASE LIMIT 300`, q, q, q),
  };
}));

app.get('/api/chat-members', auth, handle((req) => ({
  users: db.all(
    `SELECT u.id, u.phone, u.name, u.role, u.area, u.bio, u.avatar,
            EXISTS(SELECT 1 FROM user_crushes uc
                    WHERE uc.sender_id = ? AND uc.target_id = u.id) AS has_sent_crush
       FROM users u
      WHERE u.id <> ? AND u.is_bot = 0 ORDER BY u.name COLLATE NOCASE`,
    req.user.id, req.user.id).map((user) => ({ ...user, photos: getUserPhotos(user.id) })),
})));

app.post('/api/users/:id/crush', auth, handle((req) => {
  const targetId = Number(req.params.id);
  const target = getUser(targetId);
  if (!target || target.is_bot) fail('Person not found.', 404);
  if (targetId === req.user.id) fail('You cannot send a crush message to yourself.');
  if (db.get('SELECT 1 FROM user_crushes WHERE sender_id = ? AND target_id = ?', req.user.id, targetId)) {
    fail('You already sent this person a crush message.', 409);
  }

  const result = db.transaction(() => {
    let conversation = db.get(
      `SELECT c.* FROM conversations c
         JOIN members a ON a.conversation_id = c.id AND a.user_id = ?
         JOIN members b ON b.conversation_id = c.id AND b.user_id = ?
        WHERE c.type = 'direct'`, req.user.id, targetId);
    if (!conversation) {
      const created = db.run(
        `INSERT INTO conversations (type, created_by, created_at) VALUES ('direct', ?, ?)`,
        req.user.id, Date.now());
      const conversationId = Number(created.lastInsertRowid);
      db.run('INSERT INTO members (conversation_id, user_id) VALUES (?, ?), (?, ?)',
        conversationId, req.user.id, conversationId, targetId);
      conversation = db.get('SELECT * FROM conversations WHERE id = ?', conversationId);
    }

    db.run('INSERT INTO user_crushes (sender_id, target_id, created_at) VALUES (?, ?, ?)',
      req.user.id, targetId, Date.now());
    const createdMessage = db.run(
      'INSERT INTO messages (conversation_id, sender_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)',
      conversation.id, req.user.id, 'text', 'Someone has a crush on you 💗', Date.now());
    const messageId = Number(createdMessage.lastInsertRowid);
    db.run('UPDATE members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ?',
      messageId, conversation.id, req.user.id);
    const message = db.get(
      `SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name, m.kind, m.body,
              m.created_at, m.edited_at, m.deleted_at
         FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`, messageId);
    return { conversationId: conversation.id, message };
  });
  const rooms = toRooms(memberIds(result.conversationId));
  io.to(rooms).emit('message', result.message);
  io.to(rooms).emit('refresh');
  return { message: result.message };
}));

app.get('/api/users/:id', auth, handle((req) => {
  const user = getUser(Number(req.params.id));
  if (!user) fail('Person not found.', 404);
  const listings = db.all(
    `SELECT l.*, u.name AS seller_name, u.area AS seller_area FROM listings l JOIN users u ON u.id = l.user_id
     WHERE l.user_id = ? AND l.status = 'active' ORDER BY l.id DESC`, user.id);
  return { user, listings, photos: getUserPhotos(user.id) };
}));

// ---------------------------------------------------------------- chats
app.get('/api/conversations', auth, handle((req) => {
  const rows = db.all(
    `SELECT c.id, c.type, c.name, c.created_at,
            lm.body AS last_body, lm.kind AS last_kind, lm.created_at AS last_at,
            lm.sender_id AS last_sender, lu.name AS last_sender_name,
            (SELECT COUNT(*) FROM messages x
              WHERE x.conversation_id = c.id AND x.id > m.last_read_id AND x.sender_id <> m.user_id) AS unread
       FROM members m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN messages lm ON lm.id = (SELECT MAX(id) FROM messages WHERE conversation_id = c.id)
       LEFT JOIN users lu ON lu.id = lm.sender_id
      WHERE m.user_id = ?
      ORDER BY COALESCE(lm.created_at, c.created_at) DESC`, req.user.id);
  return { conversations: rows.map((r) => conversationFor(r, req.user.id)) };
}));

app.post('/api/conversations/direct', auth, handle((req) => {
  const otherId = Number(req.body.userId);
  if (otherId === req.user.id) fail('You cannot start a chat with yourself.');
  if (!getUser(otherId)) fail('Person not found.', 404);
  let row = db.get(
    `SELECT c.* FROM conversations c
       JOIN members a ON a.conversation_id = c.id AND a.user_id = ?
       JOIN members b ON b.conversation_id = c.id AND b.user_id = ?
      WHERE c.type = 'direct'`, req.user.id, otherId);
  if (!row) {
    row = db.transaction(() => {
      const r = db.run(`INSERT INTO conversations (type, created_by, created_at) VALUES ('direct', ?, ?)`,
        req.user.id, Date.now());
      const id = Number(r.lastInsertRowid);
      db.run('INSERT INTO members (conversation_id, user_id) VALUES (?, ?), (?, ?)', id, req.user.id, id, otherId);
      return db.get('SELECT * FROM conversations WHERE id = ?', id);
    });
  }
  return { conversation: conversationFor(row, req.user.id) };
}));

app.post('/api/conversations/group', auth, handle((req) => {
  const name = text(req.body.name, 50);
  if (!name) fail('Please give the group a name.');
  const ids = [...new Set((Array.isArray(req.body.memberIds) ? req.body.memberIds : []).map(Number))]
    .filter((id) => id !== req.user.id && getUser(id));
  if (!ids.length) fail('Pick at least one person to add.');
  const row = db.transaction(() => {
    const r = db.run(`INSERT INTO conversations (type, name, created_by, created_at) VALUES ('group', ?, ?, ?)`,
      name, req.user.id, Date.now());
    const id = Number(r.lastInsertRowid);
    for (const uid of [req.user.id, ...ids]) {
      db.run('INSERT INTO members (conversation_id, user_id) VALUES (?, ?)', id, uid);
    }
    return db.get('SELECT * FROM conversations WHERE id = ?', id);
  });
  io.to(toRooms(ids)).emit('refresh');
  return { conversation: conversationFor(row, req.user.id) };
}));

app.get('/api/conversations/:id/messages', auth, handle((req) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.user.id)) fail('Chat not found.', 404);
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const messages = db.all(
    `SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name, m.kind, m.body, m.created_at, m.edited_at, m.deleted_at
       FROM messages m JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT 50`, id, before).reverse();
  return { messages };
}));

app.post('/api/conversations/:id/messages', auth, handle((req) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.user.id)) fail('Chat not found.', 404);
  const kind = req.body.kind === 'image' ? 'image' : 'text';
  const body = kind === 'image' ? imageOrNull(req.body.body) : text(req.body.body, 2000);
  if (!body) fail('Message is empty.');
  const r = db.run('INSERT INTO messages (conversation_id, sender_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)',
    id, req.user.id, kind, body, Date.now());
  const msgId = Number(r.lastInsertRowid);
  db.run('UPDATE members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ?', msgId, id, req.user.id);
  const message = db.get(
    `SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name, m.kind, m.body, m.created_at, m.edited_at, m.deleted_at
       FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`, msgId);
  io.to(toRooms(memberIds(id))).emit('message', message);
  const bot = db.get('SELECT id FROM users WHERE is_bot = 1 LIMIT 1');
  if (bot && kind === 'text' && req.user.id !== bot.id) {
    const members = db.all('SELECT user_id FROM members WHERE conversation_id = ?', id);
    if (members.some((member) => member.user_id === bot.id)) {
      const reply = getBotReply(body);
      const botRun = db.run(
        'INSERT INTO messages (conversation_id, sender_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)',
        id, bot.id, 'text', reply, Date.now());
      const botMessage = db.get(
        `SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name, m.kind, m.body, m.created_at, m.edited_at, m.deleted_at
           FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`,
        Number(botRun.lastInsertRowid));
      io.to(toRooms(memberIds(id))).emit('message', botMessage);
    }
  }
  return { message };
}));

app.patch('/api/conversations/:id/messages/:messageId', auth, handle((req) => {
  const id = Number(req.params.id);
  const messageId = Number(req.params.messageId);
  if (!isMember(id, req.user.id)) fail('Chat not found.', 404);
  const message = db.get('SELECT * FROM messages WHERE id = ? AND conversation_id = ?', messageId, id);
  if (!message) fail('Message not found.', 404);
  if (message.sender_id !== req.user.id) fail('You can only edit your own messages.', 403);
  if (message.deleted_at) fail('This message was deleted.');
  if (message.kind !== 'text') fail('Only text messages can be edited.');
  const body = text(req.body.body, 2000);
  if (!body) fail('Message is empty.');
  db.run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', body, Date.now(), messageId);
  const updated = db.get(
    `SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name, m.kind, m.body, m.created_at, m.edited_at, m.deleted_at
       FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`, messageId);
  io.to(toRooms(memberIds(id))).emit('message-edit', updated);
  return { message: updated };
}));

app.delete('/api/conversations/:id/messages/:messageId', auth, handle((req) => {
  const id = Number(req.params.id);
  const messageId = Number(req.params.messageId);
  if (!isMember(id, req.user.id)) fail('Chat not found.', 404);
  const message = db.get('SELECT * FROM messages WHERE id = ? AND conversation_id = ?', messageId, id);
  if (!message) fail('Message not found.', 404);
  if (message.sender_id !== req.user.id) fail('You can only delete your own messages.', 403);
  db.run('UPDATE messages SET deleted_at = ?, kind = ?, body = ? WHERE id = ?', Date.now(), 'text', 'This message was deleted', messageId);
  io.to(toRooms(memberIds(id))).emit('message-delete', { conversation_id: id, id: messageId });
  return { ok: true };
}));

app.post('/api/conversations/:id/read', auth, handle((req) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.user.id)) fail('Chat not found.', 404);
  db.run('UPDATE members SET last_read_id = MAX(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?',
    Number(req.body.lastId) || 0, id, req.user.id);
  io.to(toRooms(memberIds(id))).emit('receipt', {
    conversation_id: id,
    user_id: req.user.id,
    last_read_id: Number(req.body.lastId) || 0,
  });
  return { ok: true };
}));

// ---------------------------------------------------------------- photos
const uploadCounts = new Map();
app.post('/api/upload', auth,
  express.raw({ type: Object.keys(IMAGE_TYPES), limit: '8mb' }),
  handle((req) => {
    const key = `upload:${req.user.id}`;
    const record = uploadCounts.get(key) || { count: 0, resetAt: 0 };
    const now = Date.now();
    if (record.resetAt <= now) { uploadCounts.set(key, { count: 0, resetAt: now + 3600000 }); }
    const allowed = uploadCounts.get(key);
    if (allowed.count >= 40) fail('You can upload up to 40 photos per hour.', 429);
    allowed.count += 1;
    const ext = IMAGE_TYPES[req.get('content-type')];
    if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) fail('Please choose a photo (JPG, PNG, WEBP or GIF).');
    const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), req.body);
    return { url: `/uploads/${name}` };
  }));

// ---------------------------------------------------------------- marketplace
const LISTING_SELECT = `SELECT l.*, u.name AS seller_name, u.area AS seller_area, u.phone AS seller_phone,
  u.avatar AS seller_avatar FROM listings l JOIN users u ON u.id = l.user_id`;

app.get('/api/listings', auth, handle((req) => {
  const where = [];
  const params = [];
  if (req.query.mine === '1') { where.push('l.user_id = ?'); params.push(req.user.id); }
  else where.push(`l.status = 'active'`);
  const q = text(req.query.q, 60);
  if (q) { where.push('(l.title LIKE ? OR l.description LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  if (CATEGORIES.includes(req.query.category)) { where.push('l.category = ?'); params.push(req.query.category); }
  return {
    listings: db.all(`${LISTING_SELECT} WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT 200`, ...params),
  };
}));

app.get('/api/listings/:id', auth, handle((req) => {
  const listing = db.get(`${LISTING_SELECT} WHERE l.id = ?`, Number(req.params.id));
  if (!listing) fail('Listing not found.', 404);
  return { listing };
}));

app.post('/api/listings', auth, handle((req) => {
  const title = text(req.body.title, 80);
  if (!title) fail('Please say what you are selling.');
  const category = CATEGORIES.includes(req.body.category) ? req.body.category : 'Other';
  const r = db.run(
    `INSERT INTO listings (user_id, title, description, price, category, image, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    req.user.id, title, text(req.body.description, 1000), text(req.body.price, 30), category,
    imageOrNull(req.body.image), Date.now());
  return { listing: db.get(`${LISTING_SELECT} WHERE l.id = ?`, Number(r.lastInsertRowid)) };
}));

function ownListing(req) {
  const listing = db.get('SELECT * FROM listings WHERE id = ?', Number(req.params.id));
  if (!listing) fail('Listing not found.', 404);
  if (listing.user_id !== req.user.id) fail('Only the seller can change this listing.', 403);
  return listing;
}

app.patch('/api/listings/:id', auth, handle((req) => {
  const listing = ownListing(req);
  const status = req.body.status === 'sold' ? 'sold' : 'active';
  db.run('UPDATE listings SET status = ? WHERE id = ?', status, listing.id);
  return { listing: db.get(`${LISTING_SELECT} WHERE l.id = ?`, listing.id) };
}));

app.delete('/api/listings/:id', auth, handle((req) => {
  const listing = ownListing(req);
  db.run('DELETE FROM listings WHERE id = ?', listing.id);
  return { ok: true };
}));

// --------------------------------------------------------- community sections
const COMMUNITY_POST_SELECT = `SELECT p.*, u.name AS author_name, u.area AS author_area
  FROM community_posts p JOIN users u ON u.id = p.user_id`;

function communitySection(value) {
  if (!COMMUNITY_SECTIONS.includes(value)) fail('Community section not found.', 404);
  return value;
}

function communityLink(value) {
  const link = text(value, 500);
  if (!link) return '';
  let parsed;
  try {
    parsed = new URL(link);
  } catch {
    fail('Enter a valid secure web link.');
  }
  if (parsed.protocol !== 'https:') fail('Resource links must use HTTPS.');
  return parsed.href;
}

app.get('/api/community/:section', auth, handle((req) => {
  const section = communitySection(req.params.section);
  return {
    posts: db.all(
      `${COMMUNITY_POST_SELECT} WHERE p.section = ? ORDER BY p.id DESC LIMIT 100`, section),
  };
}));

app.post('/api/community/:section', auth, handle((req) => {
  const section = communitySection(req.params.section);
  if (['education', 'health'].includes(section) && !req.user.is_admin) {
    fail('Only an administrator can add trusted resources.', 403);
  }
  const title = text(req.body.title, 100);
  const body = text(req.body.body, 3000);
  if (!title) fail('Please add a title.');
  if (!body) fail('Please add details.');
  const organization = section === 'jobs' ? text(req.body.organization, 100) : '';
  const area = ['jobs', 'news'].includes(section) ? text(req.body.area, 100) : '';
  const link = communityLink(req.body.link);
  const result = db.run(
    `INSERT INTO community_posts (section, user_id, title, body, organization, area, link, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    section, req.user.id, title, body, organization, area, link, Date.now());
  return { post: db.get(`${COMMUNITY_POST_SELECT} WHERE p.id = ?`, Number(result.lastInsertRowid)) };
}));

async function tmdbRequest(endpoint, params = {}) {
  if (!TMDB_API_KEY) {
    const error = new Error('Entertainment is not configured on this server.');
    error.status = 503;
    throw error;
  }
  const url = new URL(`https://api.themoviedb.org/3${endpoint}`);
  url.searchParams.set('api_key', TMDB_API_KEY);
  url.searchParams.set('language', 'en-US');
  url.searchParams.set('include_adult', 'false');
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`TMDB returned ${response.status}`);
  return response.json();
}

app.get('/api/entertainment/trending', auth, async (req, res, next) => {
  try {
    const data = await tmdbRequest('/trending/movie/day');
    res.json({
      titles: data.results.filter((item) => item.poster_path).slice(0, 18).map((item) => ({
        tmdbId: item.id,
        mediaType: 'movie',
        title: item.title,
        year: (item.release_date || '').slice(0, 4),
        rating: item.vote_average ? `${item.vote_average.toFixed(1)}★` : 'NR',
        overview: item.overview || 'No description is available.',
        poster: `https://image.tmdb.org/t/p/w500${item.poster_path}`,
      })),
    });
  } catch (error) {
    next(error.status ? error : new Error('Entertainment data is temporarily unavailable.'));
  }
});

app.get('/api/entertainment/search', auth, async (req, res, next) => {
  try {
    const query = text(req.query.q, 100);
    if (query.length < 2) return res.json({ titles: [] });
    const data = await tmdbRequest('/search/multi', { query });
    res.json({
      titles: data.results
        .filter((item) => (item.media_type === 'movie' || item.media_type === 'tv') && item.poster_path)
        .slice(0, 18)
        .map((item) => ({
          tmdbId: item.id,
          mediaType: item.media_type,
          title: item.title || item.name,
          year: (item.release_date || item.first_air_date || '').slice(0, 4),
          rating: item.vote_average ? `${item.vote_average.toFixed(1)}★` : 'NR',
          overview: item.overview || 'No description is available.',
          poster: `https://image.tmdb.org/t/p/w500${item.poster_path}`,
        })),
    });
  } catch (error) {
    next(error.status ? error : new Error('Entertainment search is temporarily unavailable.'));
  }
});

app.get('/api/entertainment/title/:mediaType/:tmdbId', auth, async (req, res, next) => {
  try {
    const mediaType = req.params.mediaType === 'tv' ? 'tv' : 'movie';
    const tmdbId = Number(req.params.tmdbId);
    if (!Number.isSafeInteger(tmdbId) || tmdbId < 1) {
      return res.status(400).json({ error: 'Title not found.' });
    }
    const [details, providerData] = await Promise.all([
      tmdbRequest(`/${mediaType}/${tmdbId}`, { append_to_response: 'videos,watch/providers' }),
      tmdbRequest(`/${mediaType}/${tmdbId}/watch/providers`),
    ]);
    const video = (details.videos?.results || [])
      .filter((item) => item.site === 'YouTube')
      .sort((a, b) => Number(b.official) - Number(a.official))
      .find((item) => item.type === 'Trailer' || item.type === 'Teaser');
    const provider = providerData.results?.US;
    const providers = [
      ...(provider?.flatrate || []),
      ...(provider?.rent || []),
      ...(provider?.buy || []),
    ].map((item) => item.provider_name)
      .filter((value, index, values) => values.indexOf(value) === index)
      .slice(0, 6);
    res.json({
      trailerKey: video?.key || null,
      watchUrl: provider?.link || `https://www.themoviedb.org/${mediaType}/${tmdbId}/watch`,
      providers,
    });
  } catch (error) {
    next(error.status ? error : new Error('Title details are temporarily unavailable.'));
  }
});

app.post('/api/entertainment18/attest', auth, handle((req) => {
  if (req.body?.confirmed !== true) fail('Confirm that you are 18 or older to continue.');
  db.run(
    'UPDATE users SET adult_attested_at = COALESCE(NULLIF(adult_attested_at, 0), ?) WHERE id = ?',
    Date.now(), req.user.id);
  return { user: getUser(req.user.id, true) };
}));

app.get('/api/entertainment18/search', auth, requireAdultAttestation, handle((req) => {
  const query = text(req.query.q, 100);
  const videos = db.all(
    `SELECT id, title, source_type, external_url, file_name, mime_type, uploader_name, created_at
       FROM adult_videos
      WHERE ? = '' OR title LIKE ? COLLATE NOCASE OR uploader_name LIKE ? COLLATE NOCASE
      ORDER BY created_at DESC, id DESC LIMIT 100`,
    query, `%${query}%`, `%${query}%`);
  return {
    videos: videos.map((video) => ({
      id: video.id,
      title: video.title,
      source_type: video.source_type,
      video_url: video.source_type === 'upload'
        ? `/api/entertainment18/media/${video.id}`
        : video.external_url,
      uploader: video.uploader_name,
      uploaded_at: video.created_at,
    })),
  };
}));

app.post('/api/entertainment18', auth, requireAdultAttestation, requireAdmin, handle((req) => {
  const title = text(req.body?.title, 120);
  if (!title) fail('Please enter a video title.');
  const externalUrl = text(req.body?.url, 2048);
  let parsedUrl;
  try {
    parsedUrl = new URL(externalUrl);
  } catch {
    fail('Enter a valid HTTPS video link.');
  }
  if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname || parsedUrl.username || parsedUrl.password) {
    fail('Video links must use HTTPS and cannot include a username or password.');
  }
  const created = db.run(
    `INSERT INTO adult_videos (title, source_type, external_url, uploader_id, uploader_name, created_at)
     VALUES (?, 'link', ?, ?, ?, ?)`,
    title, parsedUrl.href, req.user.id, req.user.name, Date.now());
  return { video: { id: Number(created.lastInsertRowid), title, source_type: 'link', video_url: parsedUrl.href } };
}));

app.post('/api/entertainment18/upload', auth, requireAdultAttestation, requireAdmin,
  express.raw({ type: Object.keys(VIDEO_TYPES), limit: MAX_ADULT_VIDEO_BYTES }),
  handle((req) => {
    const mimeType = (req.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    const extension = VIDEO_TYPES[mimeType];
    const title = text(req.get('x-video-title'), 120);
    const data = req.body;
    if (!extension || !Buffer.isBuffer(data) || !data.length) {
      fail('Choose an MP4 or WebM video file.');
    }
    if (!title) fail('Please enter a video title.');
    const validSignature = mimeType === 'video/webm'
      ? data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
      : data.length >= 12 && data.toString('ascii', 4, 8) === 'ftyp';
    if (!validSignature) fail('That file does not look like a valid MP4 or WebM video.');

    const fileName = `${crypto.randomBytes(16).toString('hex')}.${extension}`;
    const filePath = path.join(ADULT_VIDEO_DIR, fileName);
    fs.writeFileSync(filePath, data, { flag: 'wx' });
    try {
      const created = db.run(
        `INSERT INTO adult_videos (title, source_type, file_name, mime_type, uploader_id, uploader_name, created_at)
         VALUES (?, 'upload', ?, ?, ?, ?, ?)`,
        title, fileName, mimeType, req.user.id, req.user.name, Date.now());
      return { video: { id: Number(created.lastInsertRowid), title, source_type: 'upload' } };
    } catch (error) {
      fs.unlinkSync(filePath);
      throw error;
    }
  }));

app.get('/api/entertainment18/media/:id', auth, requireAdultAttestation, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) fail('Video not found.', 404);
    const video = db.get(
      'SELECT file_name, mime_type FROM adult_videos WHERE id = ? AND source_type = ?',
      id, 'upload');
    if (!video) fail('Video not found.', 404);
    res.set('Cache-Control', 'private, no-store');
    res.type(video.mime_type);
    res.sendFile(video.file_name, { root: ADULT_VIDEO_DIR }, (error) => {
      if (error && !res.headersSent) next(error);
    });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/entertainment18/:id', auth, requireAdultAttestation, requireAdmin, handle((req) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) fail('Video not found.', 404);
  const video = db.get('SELECT file_name FROM adult_videos WHERE id = ?', id);
  if (!video) fail('Video not found.', 404);
  if (video.file_name) {
    const filePath = path.join(ADULT_VIDEO_DIR, video.file_name);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
  db.run('DELETE FROM adult_videos WHERE id = ?', id);
  return { ok: true };
}));

app.delete('/api/community/:id', auth, handle((req) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) fail('Post not found.', 404);
  const post = db.get('SELECT id, user_id FROM community_posts WHERE id = ?', id);
  if (!post) fail('Post not found.', 404);
  if (post.user_id !== req.user.id && !req.user.is_admin) {
    fail('You can only remove your own post.', 403);
  }
  db.run('DELETE FROM community_posts WHERE id = ?', id);
  return { ok: true };
}));

// ---------------------------------------------------------------- rides
const RIDE_SELECT = `SELECT r.*, u.name AS owner_name, u.phone AS owner_phone, u.area AS owner_area,
  u.avatar AS owner_avatar, a.name AS accepted_name, a.phone AS accepted_phone
  FROM rides r JOIN users u ON u.id = r.user_id
  LEFT JOIN users a ON a.id = r.accepted_by`;

app.get('/api/rides', auth, handle((req) => {
  const mine = req.query.mine === '1';
  const pickup = text(req.query.pickup, 120);
  const destination = text(req.query.destination, 120);
  const kind = ['offer', 'request'].includes(req.query.kind) ? req.query.kind : '';
  const where = [mine ? '(r.user_id = ? OR r.accepted_by = ?)' : 'r.status = ?'];
  const params = mine ? [req.user.id, req.user.id] : ['open'];
  if (!mine && kind) {
    where.push('r.kind = ?');
    params.push(kind);
  }
  if (pickup) {
    where.push('instr(lower(r.pickup), lower(?)) > 0');
    params.push(pickup);
  }
  if (destination) {
    where.push('instr(lower(r.destination), lower(?)) > 0');
    params.push(destination);
  }
  return {
    rides: db.all(`${RIDE_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT 200`, ...params),
  };
}));

app.post('/api/rides', auth, handle((req) => {
  const pickup = text(req.body.pickup, 120);
  const destination = text(req.body.destination, 120);
  const kind = req.body.kind === 'offer' ? 'offer' : 'request';
  if (!pickup || !destination) fail('Please enter both pickup and destination.');
  const seats = Math.max(1, Math.min(8, Number(req.body.seats) || 1));
  const r = db.run(
    `INSERT INTO rides (user_id, kind, pickup, destination, ride_time, seats, fare, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    req.user.id, kind, pickup, destination, text(req.body.ride_time, 60), seats,
    text(req.body.fare, 30), text(req.body.notes, 500), Date.now());
  return { ride: db.get(`${RIDE_SELECT} WHERE r.id = ?`, Number(r.lastInsertRowid)) };
}));

app.get('/api/rides/:id', auth, handle((req) => {
  const ride = db.get(`${RIDE_SELECT} WHERE r.id = ?`, Number(req.params.id));
  if (!ride) fail('Ride not found.', 404);
  return { ride };
}));

app.patch('/api/rides/:id', auth, handle((req) => {
  const ride = db.get('SELECT * FROM rides WHERE id = ?', Number(req.params.id));
  if (!ride) fail('Ride not found.', 404);
  if (req.body.action === 'accept') {
    if (ride.user_id === req.user.id) fail('You cannot accept your own ride.');
    if (ride.status !== 'open') fail('This ride is no longer available.');
    db.run('UPDATE rides SET accepted_by = ?, status = ? WHERE id = ?', req.user.id, 'accepted', ride.id);
  } else if (req.body.action === 'complete') {
    if (ride.user_id !== req.user.id && ride.accepted_by !== req.user.id) fail('Only ride members can complete it.', 403);
    db.run('UPDATE rides SET status = ? WHERE id = ?', 'completed', ride.id);
  } else if (req.body.action === 'cancel') {
    if (ride.user_id !== req.user.id && ride.accepted_by !== req.user.id) fail('Only ride members can cancel it.', 403);
    db.run('UPDATE rides SET status = ? WHERE id = ?', 'cancelled', ride.id);
  } else {
    fail('Unknown ride action.');
  }
  return { ride: db.get(`${RIDE_SELECT} WHERE r.id = ?`, ride.id) };
}));

// ---------------------------------------------------------------- errors
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => {
  if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That file is too big.' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

// ---------------------------------------------------------------- realtime
io.use((socket, next) => {
  const user = userByToken(socket.handshake.auth?.token);
  if (!user || user.pin_reset_required) return next(new Error('unauthorized'));
  socket.user = user;
  next();
});
const onlineUsers = new Map();

io.on('connection', (socket) => {
  const userId = socket.user.id;
  socket.join(`user:${userId}`);
  const count = onlineUsers.get(userId) || 0;
  onlineUsers.set(userId, count + 1);
  io.emit('presence', { user_id: userId, online: true });

  socket.on('presence:list', () => {
    socket.emit('presence-list', [...onlineUsers.keys()]);
  });

  socket.on('join-conversation', (conversationId) => {
    const id = Number(conversationId);
    if (isMember(id, userId)) socket.join(`conversation:${id}`);
  });

  socket.on('typing', ({ conversationId, typing }) => {
    const id = Number(conversationId);
    if (!isMember(id, userId)) return;
    socket.to(`conversation:${id}`).emit('typing', {
      conversation_id: id,
      user_id: userId,
      typing: !!typing,
    });
  });

  socket.on('disconnect', () => {
    const remaining = (onlineUsers.get(userId) || 1) - 1;
    if (remaining > 0) onlineUsers.set(userId, remaining);
    else {
      onlineUsers.delete(userId);
      io.emit('presence', { user_id: userId, online: false });
    }
  });
});

// ---------------------------------------------------------------- maintenance
setInterval(() => {
  const now = Date.now();
  const deleted = db.run('DELETE FROM sessions WHERE expires_at < ?', now);
  if (deleted.changes > 0) console.log(`Cleaned up ${deleted.changes} expired sessions`);
}, 60 * 60 * 1000);

// ---------------------------------------------------------------- start
server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  Apaaman is running!\n');
  console.log(`  On this computer:        http://localhost:${PORT}`);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  On phones (same Wi-Fi):  http://${a.address}:${PORT}`);
    }
  }
  console.log('\n  Press Ctrl+C to stop.\n');
});
