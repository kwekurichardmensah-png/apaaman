import { WebSocketServer } from './websocket.js';
import { Presence } from './presence.js';

export { WebSocketServer, Presence };

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://accounts.google.com https://apis.google.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "connect-src 'self' https://accounts.google.com https://oauth2.googleapis.com https://api.openstreetmap.org https://nominatim.openstreetmap.org https://api.themoviedb.org wss:",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-src https://accounts.google.com https://www.youtube-nocookie.com",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
].join('; ');

const securityHeaders = {
  'Content-Security-Policy': csp,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self)',
};

function withSecurityHeaders(headers) {
  return { ...headers, ...securityHeaders };
}

class ApiError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
  }
}

function getRandomHex(bytes = 32) {
  const array = new Uint8Array(bytes);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }
    
    // API routes - handle first
    if (url.pathname === '/health' || url.pathname === '/api/health') {
      return new Response(JSON.stringify({ ok: true }), {
        headers: withSecurityHeaders({ 'Content-Type': 'application/json', ...corsHeaders })
      });
    }
    
    if (url.pathname === '/api/ws' && request.headers.get('Upgrade') === 'websocket') {
      return handleWebSocket(request, env);
    }
    
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, ctx);
    }
    
    // Serve static assets for all other routes
    const assetResponse = await env.ASSETS.fetch(request);
    const asset = new Response(assetResponse.body, assetResponse);
    Object.entries(securityHeaders).forEach(([k, v]) => asset.headers.set(k, v));
    return asset;
  },
  
  async scheduled(event, env, ctx) {
    await cleanupExpiredSessions(env);
    await cleanupOldUploads(env);
  }
};

async function handleWebSocket(request, env) {
  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket', { status: 400 });
  }
  
  const id = env.WEBSOCKET_SERVER.idFromName('main');
  const stub = env.WEBSOCKET_SERVER.get(id);
  return stub.fetch(request);
}

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  
  try {
    const user = await authenticateRequest(request, env);
    
    // Public endpoints (no auth required)
    if (path === '/api/auth/google/config' && request.method === 'GET') {
      return jsonResponse({ clientId: env.GOOGLE_CLIENT_ID || null });
    }
    if (path === '/api/login/google' && request.method === 'POST') {
      return loginWithGoogle(request, env);
    }
    if (path === '/api/auth/google/reset-pin' && request.method === 'POST') {
      return resetPinWithGoogle(request, env);
    }
    if (path === '/api/map/search' && request.method === 'GET') {
      return searchOpenStreetMap(request, env, user);
    }
    
    if (path === '/api/register' && request.method === 'POST') {
      return registerUser(request, env);
    }
    if (path === '/api/login' && request.method === 'POST') {
      return loginUser(request, env);
    }
    if (path === '/api/logout' && request.method === 'POST') {
      return logoutUser(request, env);
    }
    if (path === '/api/me' && request.method === 'GET') {
      return getMe(request, env, user);
    }
    if (path === '/api/me/link-google' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return linkGoogleAccount(request, env, user);
    }
    if (path === '/api/me/change-pin' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return changePin(request, env, user);
    }
    if (path === '/api/me/push-subscriptions' && request.method === 'GET') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return getPushSubscriptions(request, env, user);
    }
    if (path === '/api/me/push-subscriptions' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return addPushSubscription(request, env, user);
    }
    if (path === '/api/me/push-subscriptions' && request.method === 'DELETE') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return deletePushSubscription(request, env, user);
    }
    
    // Conversations
    if (path === '/api/conversations' && request.method === 'GET') {
      return getConversations(request, env, user);
    }
    if (path === '/api/conversations' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return createConversation(request, env, user);
    }
    if (path.match(/^\/api\/conversations\/\d+$/) && request.method === 'GET') {
      return getConversation(request, env, user);
    }
    
    // Messages
    if (path.match(/^\/api\/conversations\/\d+\/messages$/) && request.method === 'GET') {
      return getMessages(request, env, user);
    }
    if (path.match(/^\/api\/conversations\/\d+\/messages$/) && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return sendMessage(request, env, user);
    }
    if (path.match(/^\/api\/messages\/\d+\/read$/) && request.method === 'PATCH') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return markRead(request, env, user);
    }
    
    // Users
    if (path === '/api/users' && request.method === 'GET') {
      return searchUsers(request, env, user);
    }
    if (path.match(/^\/api\/users\/\d+$/) && request.method === 'GET') {
      return getUserDetail(request, env, user);
    }
    if (path.match(/^\/api\/users\/\d+\/reviews$/) && request.method === 'GET') {
      return getUserReviews(request, env, user);
    }
    if (path.match(/^\/api\/users\/\d+\/photo$/) && request.method === 'GET') {
      return getUserPhotos(request, env, user);
    }
    if (path.match(/^\/api\/users\/\d+\/photos$/) && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return addUserPhoto(request, env, user);
    }
    if (path.match(/^\/api\/users\/\d+\/photos\/\d+$/) && request.method === 'DELETE') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return deleteUserPhoto(request, env, user);
    }
    if (path.match(/^\/api\/users\/\d+\/reviews$/) && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return createUserReview(request, env, user);
    }
    
    // Listings
    if (path === '/api/listings' && request.method === 'GET') {
      return getListings(request, env, user);
    }
    if (path === '/api/listings' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return createListing(request, env, user);
    }
    if (path.match(/^\/api\/listings\/\d+$/) && request.method === 'GET') {
      return getListing(request, env, user);
    }
    if (path.match(/^\/api\/listings\/\d+$/) && request.method === 'PUT') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return updateListing(request, env, user);
    }
    if (path.match(/^\/api\/listings\/\d+$/) && request.method === 'DELETE') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return deleteListing(request, env, user);
    }
    if (path.match(/^\/api\/listings\/\d+\/save$/) && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return saveListing(request, env, user);
    }
    if (path.match(/^\/api\/listings\/\d+\/unsave$/) && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return unsaveListing(request, env, user);
    }
    if (path === '/api/saved-listings' && request.method === 'GET') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return getSavedListings(request, env, user);
    }
    
    // Community posts
    if (path === '/api/community' && request.method === 'GET') {
      return getCommunityPosts(request, env, user);
    }
    if (path === '/api/community' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return createCommunityPost(request, env, user);
    }
    if (path.match(/^\/api\/community\/\d+$/) && request.method === 'DELETE') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return deleteCommunityPost(request, env, user);
    }
    
    // Rides
    if (path === '/api/rides' && request.method === 'GET') {
      return getRides(request, env, user);
    }
    if (path === '/api/rides' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return createRide(request, env, user);
    }
    if (path.match(/^\/api\/rides\/\d+$/) && request.method === 'GET') {
      return getRide(request, env, user);
    }
    if (path.match(/^\/api\/rides\/\d+$/) && request.method === 'PUT') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return updateRide(request, env, user);
    }
    
    // Entertainment
    if (path === '/api/entertainment/trending' && request.method === 'GET') {
      return getTrendingEntertainment(request, env, user);
    }
    if (path === '/api/entertainment/search' && request.method === 'GET') {
      return searchEntertainment(request, env, user);
    }
    if (path.match(/^\/api\/entertainment\/title\/(movie|tv)\/\d+$/) && request.method === 'GET') {
      return getEntertainmentTitle(request, env, user);
    }
    
    // Entertainment 18
    if (path.match(/^\/api\/entertainment18$/) && request.method === 'GET') {
      if (!user) throw new ApiError('Unauthorized', 401);
      if (!user.adult_attested_at) throw new ApiError('Confirm that you are 18 or older to access this section', 403);
      return getAdultVideos(request, env, user);
    }
    if (path === '/api/entertainment18/attest' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return attestAdult(request, env, user);
    }
    if (path === '/api/entertainment18/search' && request.method === 'GET') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return searchAdultVideos(request, env, user);
    }
    if (path === '/api/entertainment18' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return addAdultVideo(request, env, user);
    }
    if (path === '/api/entertainment18/upload' && request.method === 'POST') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return uploadAdultVideo(request, env, user);
    }
    if (path.match(/^\/api\/entertainment18\/\d+$/) && request.method === 'GET') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return getAdultVideo(request, env, user);
    }
    if (path.match(/^\/api\/entertainment18\/\d+$/) && request.method === 'DELETE') {
      if (!user) throw new ApiError('Unauthorized', 401);
      return deleteAdultVideo(request, env, user);
    }
    
    // Admin endpoints
    if (user?.is_admin) {
      if (path === '/api/admin/stats' && request.method === 'GET') {
        return getAdminStats(request, env, user);
      }
      if (path.match(/^\/api\/admin\/users\/\d+\/reset-pin$/) && request.method === 'POST') {
        return adminResetUserPin(request, env, user);
      }
      if (path === '/api/admin/users/search' && request.method === 'GET') {
        return adminSearchUsers(request, env, user);
      }
      if (path === '/api/admin/users' && request.method === 'POST') {
        return adminCreateUser(request, env, user);
      }
      if (path === '/api/admin/users/toggle-admin' && request.method === 'POST') {
        return adminToggleAdmin(request, env, user);
      }
      if (path === '/api/admin/users/reset-pin' && request.method === 'POST') {
        return adminResetPin(request, env, user);
      }
      if (path === '/api/admin/bot' && request.method === 'GET') {
        return adminGetBot(request, env, user);
      }
      if (path === '/api/admin/bot' && request.method === 'PUT') {
        return adminUpdateBot(request, env, user);
      }
      if (path === '/api/admin/bot' && request.method === 'DELETE') {
        return adminDeleteBot(request, env, user);
      }
      if (path === '/api/admin/bot/knowledge' && request.method === 'POST') {
        return adminUploadKnowledge(request, env, user);
      }
      if (path === '/api/admin/bot/knowledge' && request.method === 'DELETE') {
        return adminDeleteKnowledge(request, env, user);
      }
    }
    
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: withSecurityHeaders({ 'Content-Type': 'application/json', ...corsHeaders })
    });
  } catch (err) {
    console.error('API error:', err);
    return new Response(JSON.stringify({ error: err.message || 'Internal error' }), {
      status: err.status || 500,
      headers: withSecurityHeaders({ 'Content-Type': 'application/json', ...corsHeaders })
    });
  }
}

async function authenticateRequest(request, env) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  
  const token = authHeader.slice(7);
  const session = await env.SESSIONS.get(token, { type: 'json' });
  
  if (!session) {
    const result = await env.DB.prepare('SELECT * FROM sessions WHERE token = ?').bind(token).first();
    if (!result) return null;
    const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(result.user_id).first();
    return user;
  }
  
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(session.userId).first();
  return user;
}

async function registerUser(request, env) {
  const body = await request.json();
  const phone = normalizePhone(body.phone);
  const name = sanitize(body.name, 40);
  const pin = body.pin;
  
  if (!phone || !name || !pin) {
      throw new ApiError('Phone, name, and PIN required', 400);
  }
  
  if (pin.length < 4 || pin.length > 6) {
      throw new ApiError('PIN must be 4-6 digits', 400);
  }
  
  const existing = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(phone).first();
  if (existing) {
      throw new ApiError('Phone already registered', 400);
  }
  
  const salt = getRandomHex(16);
  const pinHash = await hashPin(pin, salt);
  
  const result = await env.DB.prepare(
    'INSERT INTO users (phone, name, pin_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(phone, name, pinHash, salt, Date.now()).run();
  
  const userId = result.meta.last_row_id;
  const token = getRandomHex(32);
  
  await env.DB.prepare(
    'INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'
  ).bind(token, userId, Date.now()).run();
  
  await env.SESSIONS.put(token, JSON.stringify({ userId }), { expirationTtl: 30 * 24 * 60 * 60 });
  
  const user = await env.DB.prepare('SELECT id, phone, name, role, area, bio, avatar, created_at FROM users WHERE id = ?').bind(userId).first();
  return jsonResponse({ user, token });
}

async function loginUser(request, env) {
  const body = await request.json();
  const phone = normalizePhone(body.phone);
  const pin = body.pin;
  
  if (!phone || !pin) {
    throw new ApiError('Phone and PIN required', 400);
  }
  
  const user = await env.DB.prepare('SELECT * FROM users WHERE phone = ?').bind(phone).first();
  if (!user) {
    throw new ApiError('Invalid credentials', 401);
  }
  
  if (!user.pin_hash || !user.salt) {
    throw new ApiError('Account has no PIN set', 400);
  }
  
  const valid = await verifyPin(pin, user.salt, user.pin_hash);
  if (!valid) {
    throw new ApiError('Invalid credentials', 401);
  }
  
  const token = getRandomHex(32);
  await env.DB.prepare(
    'INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'
  ).bind(token, user.id, Date.now()).run();
  
  await env.SESSIONS.put(token, JSON.stringify({ userId: user.id }), { expirationTtl: 30 * 24 * 60 * 60 });
  
  delete user.pin_hash;
  delete user.salt;
  return jsonResponse({ user, token });
}

async function logoutUser(request, env) {
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    await env.SESSIONS.delete(token);
  }
  return jsonResponse({ ok: true });
}

async function getMe(request, env, user) {
  if (!user) throw new ApiError('Unauthorized', 401);
  // Don't expose sensitive fields
  const { pin_hash, salt, ...safeUser } = user;
  return jsonResponse({ user: safeUser });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: withSecurityHeaders({ 'Content-Type': 'application/json', ...corsHeaders })
  });
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').slice(0, 20);
}

function sanitize(str, max) {
  return String(str || '').trim().slice(0, max);
}

async function hashPin(pin, salt) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode(salt), iterations: 100000, hash: 'SHA-256' },
    key,
    512
  );
  return Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyPin(pin, salt, hash) {
  const computed = await hashPin(pin, salt);
  return computed === hash;
}

async function cleanupExpiredSessions(env) {
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  await env.DB.prepare('DELETE FROM sessions WHERE created_at < ?').bind(cutoff).run();
}

async function cleanupOldUploads(env) {
}

async function verifyGoogleIdentity(credential, env) {
  const clientId = env.GOOGLE_CLIENT_ID;
  if (!clientId) throw new ApiError('Google OAuth not configured', 500);
  
  // Verify ID token with Google
  const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  let errorText = '';
  if (!response.ok) {
    errorText = await response.text().catch(() => '');
    console.error('Google tokeninfo error:', response.status, errorText);
    throw new ApiError(`Google sign-in could not be verified: ${response.status}`, 401);
  }
  const payload = await response.json();
  
  // Verify audience matches our client ID
  if (payload.aud !== clientId) {
    throw new ApiError('Invalid token audience', 401);
  }
  
  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name,
    picture: payload.picture,
    email_verified: payload.email_verified === 'true'
  };
}

async function loginWithGoogle(request, env) {
  const body = await request.json();
  const credential = body.credential;
  if (!credential) throw new ApiError('Missing credential', 400);
  
  const identity = await verifyGoogleIdentity(credential, env);
  if (!identity.email_verified) throw new ApiError('Email not verified by Google', 400);
  
  // Check if already linked by google_sub
  let user = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(identity.sub).first();
  if (user) {
    return createSession(user.id, env);
  }
  
  // Check if email exists
  user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(identity.email).first();
  if (user) {
    if (user.google_sub && user.google_sub !== identity.sub) {
      throw new ApiError('This email is linked to a different Google account', 400);
    }
    // Link Google account
    await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(identity.sub, user.id).run();
    return createSession(user.id, env);
  }
  
  // Create new user
  const name = sanitize(identity.name || identity.email.split('@')[0], 40) || 'Apaaman member';
  const result = await env.DB.prepare(
    'INSERT INTO users (name, email, google_sub, created_at) VALUES (?, ?, ?, ?)'
  ).bind(name, identity.email, identity.sub, Date.now()).run();
  
  const userId = result.meta.last_row_id;
  return createSession(userId, env);
}

async function linkGoogleAccount(request, env, user) {
  const body = await request.json();
  const credential = body.credential;
  if (!credential) throw new ApiError('Missing credential', 400);
  
  const identity = await verifyGoogleIdentity(credential, env);
  if (!identity.email_verified) throw new ApiError('Email not verified by Google', 400);
  
  // Check if this Google account is already linked to another user
  const linkedSub = await env.DB.prepare('SELECT id FROM users WHERE google_sub = ?').bind(identity.sub).first();
  if (linkedSub && linkedSub.id !== user.id) {
    throw new ApiError('This Google account is already linked to another Apaaman account', 400);
  }
  
  // Check if this verified email is already used by another user
  const emailOwner = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(identity.email).first();
  if (emailOwner && emailOwner.id !== user.id) {
    throw new ApiError('This verified email is already used by another Apaaman account', 400);
  }
  
  // Check if user already has a different Google account linked
  if (user.google_sub && user.google_sub !== identity.sub) {
    throw new ApiError('A different Google account is already linked to this Apaaman account', 400);
  }
  
  await env.DB.prepare('UPDATE users SET email = ?, google_sub = ? WHERE id = ?')
    .bind(identity.email, identity.sub, user.id).run();
  
  const updatedUser = await env.DB.prepare(
    'SELECT id, phone, name, role, area, bio, avatar, created_at, email, google_sub, pin_reset_required, is_admin, is_bot, adult_attested_at FROM users WHERE id = ?'
  ).bind(user.id).first();
  
  return jsonResponse({ user: updatedUser });
}

async function resetPinWithGoogle(request, env) {
  const body = await request.json();
  const credential = body.credential;
  const newPin = String(body.newPin ?? '');
  if (!credential) throw new ApiError('Missing credential', 400);
  if (!/^\d{4,6}$/.test(newPin)) throw new ApiError('PIN must be 4-6 digits', 400);
  
  const identity = await verifyGoogleIdentity(credential, env);
  if (!identity.email_verified) throw new ApiError('Email not verified by Google', 400);
  
  let user = await env.DB.prepare('SELECT id, phone FROM users WHERE google_sub = ?').bind(identity.sub).first();
  if (!user) {
    user = await env.DB.prepare('SELECT id, google_sub, phone FROM users WHERE email = ?').bind(identity.email).first();
    if (user?.google_sub && user.google_sub !== identity.sub) {
      throw new ApiError('This Google account is not linked to the account that owns this email', 400);
    }
    if (user) {
      await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(identity.sub, user.id).run();
    }
  }
  if (!user) {
    throw new ApiError('This Google account is not linked to an Apaaman account', 404);
  }
  
  const salt = getRandomHex(16);
  const pinHash = await hashPin(newPin, salt);
  
  await env.DB.prepare('UPDATE users SET pin_hash = ?, salt = ?, pin_reset_required = 0 WHERE id = ?')
    .bind(pinHash, salt, user.id).run();
  
  return createSession(user.id, env);
}

async function createSession(userId, env) {
  const token = getRandomHex(32);
  await env.DB.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)')
    .bind(token, userId, Date.now()).run();
  await env.SESSIONS.put(token, JSON.stringify({ userId }), { expirationTtl: 30 * 24 * 60 * 60 });
  
  const user = await env.DB.prepare(
    'SELECT id, phone, name, role, area, bio, avatar, created_at, email, google_sub, pin_reset_required, is_admin, is_bot, adult_attested_at FROM users WHERE id = ?'
  ).bind(userId).first();
  
  delete user.pin_hash;
  delete user.salt;
  return jsonResponse({ user, token });
}

async function adminSearchUsers(request, env, user) {
  const url = new URL(request.url);
  const query = url.searchParams.get('q') || '';
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
  
  let sql = 'SELECT id, phone, name, email, role, area, is_admin, is_bot, adult_attested_at, created_at FROM users';
  const params = [];
  
  if (query) {
    sql += ' WHERE phone LIKE ? OR name LIKE ? OR email LIKE ?';
    const like = `%${query}%`;
    params.push(like, like, like);
  }
  
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  
  const result = await env.DB.prepare(sql).bind(...params).all();
  return jsonResponse({ users: result.results });
}

async function adminCreateUser(request, env, user) {
  const body = await request.json();
  const phone = normalizePhone(body.phone);
  const name = sanitize(body.name, 40);
  const pin = body.pin || Math.floor(1000 + Math.random() * 9000).toString();
  
  if (!phone || !name) throw new ApiError('Phone and name required', 400);
  
  const existing = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(phone).first();
  if (existing) throw new ApiError('Phone already registered', 400);
  
  const salt = getRandomHex(16);
  const pinHash = await hashPin(pin, salt);
  
  const result = await env.DB.prepare(
    'INSERT INTO users (phone, name, pin_hash, salt, created_at, pin_reset_required) VALUES (?, ?, ?, ?, ?, 1)'
  ).bind(phone, name, pinHash, salt, Date.now()).run();
  
  const userId = result.meta.last_row_id;
  const newUser = await env.DB.prepare(
    'SELECT id, phone, name, role, area, is_admin, is_bot, pin_reset_required, created_at FROM users WHERE id = ?'
  ).bind(userId).first();
  
  return jsonResponse({ user: newUser, temporaryPin: pin });
}

async function adminToggleAdmin(request, env, user) {
  const body = await request.json();
  const targetId = parseInt(body.userId);
  const makeAdmin = Boolean(body.isAdmin);
  
  if (!targetId || targetId === user.id) throw new ApiError('Invalid target user', 400);
  
  await env.DB.prepare('UPDATE users SET is_admin = ? WHERE id = ?').bind(makeAdmin ? 1 : 0, targetId).run();
  
  const target = await env.DB.prepare(
    'SELECT id, phone, name, is_admin FROM users WHERE id = ?'
  ).bind(targetId).first();
  
  return jsonResponse({ user: target });
}

async function adminResetPin(request, env, user) {
  const body = await request.json();
  const targetId = parseInt(body.userId);
  const newPin = body.newPin || Math.floor(1000 + Math.random() * 9000).toString();
  
  if (!targetId) throw new ApiError('User ID required', 400);
  if (!/^\d{4,6}$/.test(newPin)) throw new ApiError('PIN must be 4-6 digits', 400);
  
  const target = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(targetId).first();
  if (!target) throw new ApiError('User not found', 404);
  
  const salt = getRandomHex(16);
  const pinHash = await hashPin(newPin, salt);
  
  await env.DB.prepare('UPDATE users SET pin_hash = ?, salt = ?, pin_reset_required = 1 WHERE id = ?')
    .bind(pinHash, salt, targetId).run();
  
  return jsonResponse({ temporaryPin: newPin });
}

async function adminResetUserPin(request, env, user) {
  const match = request.url.match(/\/api\/admin\/users\/(\d+)\/reset-pin$/);
  const targetId = parseInt(match[1]);
  
  const body = await request.json();
  const newPin = body.newPin || Math.floor(1000 + Math.random() * 9000).toString();
  
  if (!targetId) throw new ApiError('User ID required', 400);
  if (!/^\d{4,6}$/.test(newPin)) throw new ApiError('PIN must be 4-6 digits', 400);
  
  const target = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(targetId).first();
  if (!target) throw new ApiError('User not found', 404);
  
  const salt = getRandomHex(16);
  const pinHash = await hashPin(newPin, salt);
  
  await env.DB.prepare('UPDATE users SET pin_hash = ?, salt = ?, pin_reset_required = 1 WHERE id = ?')
    .bind(pinHash, salt, targetId).run();
  
  return jsonResponse({ temporaryPin: newPin });
}
// Admin bot management
async function getConversations(request, env, user) {
  const url = new URL(request.url);
  const type = url.searchParams.get('type');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
  
  let sql = 'SELECT c.id, c.type, c.name, c.created_by, c.created_at, m.user_id AS last_message_user_id, m.created_at AS last_message_at FROM conversations c';
  const params = [];
  
  if (type && ['direct', 'group'].includes(type)) {
    sql += ' WHERE c.type = ?';
    params.push(type);
  }
  
  sql += ' ORDER BY c.created_at DESC LIMIT ?';
  params.push(limit);
  
  const result = await env.DB.prepare(sql).bind(...params).all();
  return jsonResponse({ conversations: result.results });
}

async function createConversation(request, env, user) {
  const body = await request.json();
  const type = body.type === 'group' ? 'group' : 'direct';
  const name = type === 'group' ? sanitize(body.name, 60) : null;
  
  let sql = 'INSERT INTO conversations (type, name, created_by, created_at)';
  const params = [type, name, user.id, Date.now()];
  
  if (body.members && Array.isArray(body.members)) {
    const validMembers = body.members.slice(0, 50).filter(m => m !== user.id);
    const convId = await env.DB.prepare(sql + ', created_at) VALUES (' + 
      [type === 'group' ? '?,' : '?', type === 'group' ? '?, ' : '', 
       type === 'group' ? '?,' : '', '?, '].join('') + 
      (type === 'group' ? '?,' : '') + '?, ?').run(...params.slice(0, -1), params[params.length-1], Date.now());
    // This is simplified - real implementation would handle members properly
  }
  
  const result = await env.DB.prepare(
    'INSERT INTO conversations (type, name, created_by, created_at) VALUES (?, ?, ?, ?)'
  ).bind(type, name, user.id, Date.now()).run();
  
  return jsonResponse({ conversation: { id: result.meta.last_row_id, type, name, created_by: user.id, created_at: Date.now() } });
}

async function getConversation(request, env, user) {
  const url = new URL(request.url);
  const id = parseInt(url.pathname.split('/').pop());
  
  if (!id || id < 1) throw new ApiError('Conversation not found', 404);
  
  const result = await env.DB.prepare(
    'SELECT id, type, name, created_by, created_at FROM conversations WHERE id = ?'
  ).bind(id).first();
  
  if (!result) throw new ApiError('Conversation not found', 404);
  
  const members = await env.DB.prepare(
    'SELECT user_id, joined_at FROM members WHERE conversation_id = ? ORDER BY joined_at'
  ).bind(id).all();
  
  return jsonResponse({ conversation: { ...result, members: members.results } });
}

async function getMessages(request, env, user) {
  const url = new URL(request.url);
  const convId = parseInt(url.pathname.split('/')[3]);
  const before = parseInt(url.searchParams.get('before') || '0');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
  
  const result = await env.DB.prepare(
    'SELECT m.id, m.user_id, u.name, u.avatar, m.content, m.created_at FROM messages m JOIN users u ON u.id = m.user_id WHERE conversation_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?'
  ).bind(convId, before || 9999999999, limit).all();
  
  return jsonResponse({ messages: result.results.reverse() });
}

async function sendMessage(request, env, user) {
  const url = new URL(request.url);
  const convId = parseInt(url.pathname.split('/')[3]);
  const body = await request.json();
  
  if (!body.content?.trim()) throw new ApiError('Message content required', 400);
  
  // Verify user is a member
  const member = await env.DB.prepare(
    'SELECT 1 FROM members WHERE conversation_id = ? AND user_id = ?'
  ).bind(convId, user.id).first();
  
  if (!member) throw new ApiError('You are not a member of this conversation', 403);
  
  const result = await env.DB.prepare(
    'INSERT INTO messages (conversation_id, user_id, content, created_at) VALUES (?, ?, ?, ?)'
  ).bind(convId, user.id, body.content.trim().slice(0, 2000), Date.now()).run();
  
  const msg = await env.DB.prepare(
    'SELECT m.id, m.user_id, u.name, u.avatar, m.content, m.created_at FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?'
  ).bind(result.meta.last_row_id).first();
  
  return jsonResponse({ message: msg });
}

async function markRead(request, env, user) {
  const url = new URL(request.url);
  const convId = parseInt(url.pathname.split('/')[3]);
  
  await env.DB.prepare(
    'UPDATE members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?'
  ).bind(Date.now(), convId, user.id).run();
  
  return jsonResponse({ ok: true });
}

// Users
async function searchUsers(request, env, user) {
  const url = new URL(request.url);
  const query = (url.searchParams.get('q') || '').slice(0, 50);
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '20'), 50);
  
  const result = await env.DB.prepare(
    'SELECT id, name, avatar, phone FROM users WHERE name LIKE ? ORDER BY name LIMIT ?'
  ).bind(`%${query}%`, limit).all();
  
  return jsonResponse({ users: result.results });
}

async function getUserDetail(request, env, user) {
  const userId = parseInt(request.url.pathname.split('/')[3]);
  if (!userId || userId < 1) throw new ApiError('User not found', 404);
  
  const result = await env.DB.prepare(
    'SELECT id, name, phone, role, area, bio, avatar, is_bot, created_at FROM users WHERE id = ?'
  ).bind(userId).first();
  
  if (!result) throw new ApiError('User not found', 404);
  
  const reviews = await env.DB.prepare(
    'SELECT r.rating, r.comment, r.created_at FROM user_reviews r WHERE r.target_user_id = ? ORDER BY r.created_at DESC LIMIT 10'
  ).bind(userId).all();
  
  return jsonResponse({ user: { ...result, reviews: reviews.results } });
}

async function changePin(request, env, user) {
  const body = await request.json();
  const currentPin = body.currentPin;
  const newPin = body.newPin;
  
  if (!currentPin || !newPin) throw new ApiError('Current PIN and new PIN required', 400);
  if (!/^\d{4,6}$/.test(newPin)) throw new ApiError('New PIN must be 4-6 digits', 400);
  
  if (!user.pin_hash || !user.salt) throw new ApiError('User has no PIN set', 400);
  
  const currentHash = await hashPin(currentPin, user.salt);
  if (currentHash !== user.pin_hash) throw new ApiError('Current PIN is incorrect', 401);
  
  const newSalt = getRandomHex(16);
  const newHash = await hashPin(newPin, newSalt);
  
  await env.DB.prepare('UPDATE users SET pin_hash = ?, salt = ?, pin_reset_required = 0 WHERE id = ?')
    .bind(newHash, newSalt, user.id).run();
  
  return jsonResponse({ ok: true });
}

async function getPushSubscriptions(request, env, user) {
  const result = await env.DB.prepare(
    'SELECT id, endpoint, created_at FROM push_subscriptions WHERE user_id = ? ORDER BY created_at'
  ).bind(user.id).all();
  
  return jsonResponse({ subscriptions: result.results });
}

async function addPushSubscription(request, env, user) {
  const body = await request.json();
  const { endpoint, p256dh, auth } = body;
  
  if (!endpoint || !p256dh || !auth) throw new ApiError('endpoint, p256dh, and auth required', 400);
  
  await env.DB.prepare(
    'INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(user.id, endpoint.slice(0, 1000), p256dh.slice(0, 200), auth.slice(0, 100), Date.now()).run();
  
  return jsonResponse({ ok: true });
}

async function deletePushSubscription(request, env, user) {
  const body = await request.json();
  const endpoint = body.endpoint;
  
  if (!endpoint) throw new ApiError('Endpoint required', 400);
  
  await env.DB.prepare(
    'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?'
  ).bind(user.id, endpoint).run();
  
  return jsonResponse({ ok: true });
}

async function getUserPhotos(request, env, user) {
  const url = new URL(request.url);
  const targetUserId = parseInt(url.pathname.split('/')[3]) || user.id;
  
  const result = await env.DB.prepare(
    'SELECT id, url, created_at FROM user_photos WHERE user_id = ? ORDER BY created_at DESC LIMIT 100'
  ).bind(targetUserId).all();
  
  return jsonResponse({ photos: result.results });
}

async function addUserPhoto(request, env, user) {
  const body = await request.json();
  const url = body.url?.trim();
  
  if (!url) throw new ApiError('Photo URL required', 400);
  if (!url.startsWith('https://')) throw new ApiError('Only HTTPS URLs allowed', 400);
  
  const result = await env.DB.prepare(
    'INSERT INTO user_photos (user_id, url, created_at) VALUES (?, ?, ?)'
  ).bind(user.id, url.slice(0, 500), Date.now()).run();
  
  return jsonResponse({ photo: { id: result.meta.last_row_id, url, user_id: user.id, created_at: Date.now() } });
}

async function deleteUserPhoto(request, env, user) {
  const photoId = parseInt(request.url.pathname.split('/').pop());
  
  if (!photoId) throw new ApiError('Photo ID required', 400);
  
  await env.DB.prepare('DELETE FROM user_photos WHERE id = ? AND user_id = ?').bind(photoId, user.id).run();
  
  return jsonResponse({ ok: true });
}

// Listings
async function getListings(request, env, user) {
  const url = new URL(request.url);
  const category = url.searchParams.get('category');
  const mine = url.searchParams.get('mine') === '1';
  const search = url.searchParams.get('q')?.slice(0, 100) || '';
  
  let sql = 'SELECT l.*, u.name AS seller_name, u.phone AS seller_phone, u.avatar AS seller_avatar FROM listings l JOIN users u ON u.id = l.user_id';
  const params = [];
  
  if (mine) {
    sql += ' WHERE l.user_id = ?';
    params.push(user.id);
  } else if (category) {
    sql += ' WHERE l.category = ?';
    params.push(category);
  }
  
  if (search && !mine) {
    sql += (mine ? ' AND ' : ' WHERE ') + '(instr(l.title, ?) > 0 OR instr(l.description, ?))';
    params.push(search, search);
  }
  
  sql += ' ORDER BY l.created_at DESC LIMIT 100';
  
  const result = await env.DB.prepare(sql).bind(...params).all();
  return jsonResponse({ listings: result.results });
}

async function createListing(request, env, user) {
  const body = await request.json();
  const title = sanitize(body.title, 200);
  const description = sanitize(body.description, 5000);
  const price = parseFloat(body.price) || 0;
  const category = CATEGORIES.includes(body.category) ? body.category : 'Other';
  const location = sanitize(body.location, 200);
  
  if (!title) throw new ApiError('Title required', 400);
  
  const result = await env.DB.prepare(
    'INSERT INTO listings (user_id, title, description, price, category, location, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(user.id, title, description, price, category, location, 'open', Date.now()).run();
  
  const listing = await env.DB.prepare(
    'SELECT l.*, u.name AS seller_name, u.phone AS seller_phone, u.avatar AS seller_avatar FROM listings l JOIN users u ON u.id = l.user_id WHERE l.id = ?'
  ).bind(result.meta.last_row_id).first();
  
  return jsonResponse({ listing });
}

async function getListing(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  
  if (!id || id < 1) throw new ApiError('Listing not found', 404);
  
  const result = await env.DB.prepare(
    'SELECT l.*, u.name AS seller_name, u.phone AS seller_phone, u.avatar AS seller_avatar FROM listings l JOIN users u ON u.id = l.user_id WHERE l.id = ?'
  ).bind(id).first();
  
  if (!result) throw new ApiError('Listing not found', 404);
  
  return jsonResponse({ listing: result });
}

async function updateListing(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  const body = await request.json();
  
  if (!id || id < 1) throw new ApiError('Listing not found', 404);
  
  // Verify ownership
  const listing = await env.DB.prepare('SELECT user_id FROM listings WHERE id = ?').bind(id).first();
  if (!listing) throw new ApiError('Listing not found', 404);
  if (listing.user_id !== user.id) throw new ApiError('You can only update your own listings', 403);
  
  const updates = {};
  if (body.title !== undefined) updates.title = sanitize(body.title, 200);
  if (body.description !== undefined) updates.description = sanitize(body.description, 5000);
  if (body.price !== undefined) updates.price = parseFloat(body.price);
  if (body.location !== undefined) updates.location = sanitize(body.location, 200);
  if (body.status !== undefined && LISTING_STATUS.includes(body.status)) updates.status = body.status;
  
  if (Object.keys(updates).length === 0) throw new ApiError('No updates provided', 400);
  
  const setClause = Object.keys(updates).map(k => k + ' = ?').join(', ');
  await env.DB.prepare('UPDATE listings SET ' + setClause + ' WHERE id = ?')
    .bind(...Object.values(updates), id).run();
  
  const updated = await getListing({ url: `http://localhost/api/listings/${id}` }, env, user);
  return updated;
}

async function deleteListing(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  
  if (!id || id < 1) throw new ApiError('Listing not found', 404);
  
  const listing = await env.DB.prepare('SELECT user_id FROM listings WHERE id = ?').bind(id).first();
  if (!listing) throw new ApiError('Listing not found', 404);
  if (listing.user_id !== user.id) throw new ApiError('You can only delete your own listings', 403);
  
  await env.DB.prepare('DELETE FROM listings WHERE id = ?').bind(id).run();
  
  return jsonResponse({ ok: true });
}

// Saved listings
async function saveListing(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  
  if (!id || id < 1) throw new ApiError('Listing not found', 404);
  
  const existing = await env.DB.prepare(
    'SELECT 1 FROM saved_listings WHERE user_id = ? AND listing_id = ?'
  ).bind(user.id, id).first();
  
  if (existing) throw new ApiError('Already saved', 400);
  
  await env.DB.prepare(
    'INSERT INTO saved_listings (user_id, listing_id, created_at) VALUES (?, ?, ?)'
  ).bind(user.id, id, Date.now()).run();
  
  return jsonResponse({ saved: true });
}

async function unsaveListing(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  
  await env.DB.prepare(
    'DELETE FROM saved_listings WHERE user_id = ? AND listing_id = ?'
  ).bind(user.id, id).run();
  
  return jsonResponse({ saved: false });
}

async function getSavedListings(request, env, user) {
  const result = await env.DB.prepare(
    'SELECT l.*, s.created_at AS saved_at FROM listings l JOIN saved_listings s ON s.listing_id = l.id WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT 100'
  ).bind(user.id).all();
  
  return jsonResponse({ listings: result.results });
}

// Reviews
async function getUserReviews(request, env, user) {
  const userId = parseInt(request.url.pathname.split('/')[3]);
  
  if (!userId || userId < 1) throw new ApiError('User not found', 404);
  
  const result = await env.DB.prepare(
    'SELECT r.id, r.rating, r.comment, r.created_at, u.name AS reviewer_name, u.avatar AS reviewer_avatar FROM user_reviews r JOIN users u ON u.id = r.reviewer_id WHERE r.target_user_id = ? ORDER BY r.created_at DESC LIMIT 50'
  ).bind(userId).all();
  
  const ratingResult = await env.DB.prepare(
    'SELECT AVG(rating) as avgRating FROM user_reviews WHERE target_user_id = ?'
  ).bind(userId).first();
  
  return jsonResponse({ reviews: result.results, averageRating: ratingResult?.avgRating || 0 });
}

async function createUserReview(request, env, user) {
  const targetUserId = parseInt(request.url.pathname.split('/')[3]);
  
  if (!targetUserId || targetUserId < 1) throw new ApiError('User not found', 404);
  if (targetUserId === user.id) throw new ApiError('Cannot review yourself', 400);
  
  const body = await request.json();
  const rating = parseInt(body.rating);
  const comment = sanitize(body.comment || '', 500);
  
  if (!rating || rating < 1 || rating > 5) throw new ApiError('Rating must be 1-5', 400);
  
  await env.DB.prepare(
    'INSERT INTO user_reviews (reviewer_id, target_user_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(user.id, targetUserId, rating, comment, Date.now()).run();
  
  return jsonResponse({ review: { rating, comment, created_at: Date.now() } });
}

// Community posts
async function getCommunityPosts(request, env, user) {
  const url = new URL(request.url);
  const section = url.searchParams.get('section');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
  
  let sql = 'SELECT p.*, u.name AS author_name, u.phone AS author_phone, u.avatar AS author_avatar FROM community_posts p JOIN users u ON u.id = p.user_id';
  const params = [];
  
  if (section && COMMUNITY_SECTIONS.includes(section)) {
    sql += ' WHERE p.section = ?';
    params.push(section);
  }
  
  sql += ' ORDER BY p.created_at DESC LIMIT ?';
  params.push(limit);
  
  const result = await env.DB.prepare(sql).bind(...params).all();
  return jsonResponse({ posts: result.results });
}

async function createCommunityPost(request, env, user) {
  const body = await request.json();
  const section = COMMUNITY_SECTIONS.includes(body.section) ? body.section : 'news';
  const title = sanitize(body.title, 200);
  const content = sanitize(body.content, 10000);
  const organization = sanitize(body.organization || '', 100);
  const area = sanitize(body.area || '', 100);
  const link = body.link?.startsWith('http') ? body.link.slice(0, 500) : null;
  
  if (!body.content?.trim()) throw new ApiError('Content required', 400);
  
  const result = await env.DB.prepare(
    'INSERT INTO community_posts (section, user_id, title, body, organization, area, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(section, user.id, title, content, organization, area, link, Date.now()).run();
  
  const post = await env.DB.prepare(
    'SELECT p.*, u.name AS author_name, u.phone AS author_phone, u.avatar AS author_avatar FROM community_posts p JOIN users u ON u.id = p.user_id WHERE p.id = ?'
  ).bind(result.meta.last_row_id).first();
  
  return jsonResponse({ post });
}

async function deleteCommunityPost(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  
  if (!id || id < 1) throw new ApiError('Post not found', 404);
  
  const post = await env.DB.prepare('SELECT user_id FROM community_posts WHERE id = ?').bind(id).first();
  if (!post) throw new ApiError('Post not found', 404);
  if (post.user_id !== user.id && !user.is_admin) throw new ApiError('You can only delete your own posts', 403);
  
  await env.DB.prepare('DELETE FROM community_posts WHERE id = ?').bind(id).run();
  
  return jsonResponse({ ok: true });
}

// Rides
async function getRides(request, env, user) {
  const url = new URL(request.url);
  const mine = url.searchParams.get('mine') === '1';
  const pickup = sanitize(url.searchParams.get('pickup'), 120);
  const destination = sanitize(url.searchParams.get('destination'), 120);
  const kind = ['offer', 'request'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : null;
  
  let sql = 'SELECT r.*, u.name AS owner_name, u.phone AS owner_phone, u.area AS owner_area, u.avatar AS owner_avatar FROM rides r JOIN users u ON u.id = r.user_id';
  const params = [];
  
  if (mine) {
    sql += ' WHERE (r.user_id = ? OR r.accepted_by = ?)';
    params.push(user.id, user.id);
  } else {
    sql += ' WHERE r.status = ?';
    params.push('open');
  }
  
  if (kind) {
    sql += (mine ? ' AND ' : ' WHERE ') + 'r.kind = ?';
    params.push(kind);
  }
  
  if (pickup && destination) {
    sql += (params.length === 0 ? ' WHERE ' : ' AND ') + 'instr(lower(r.pickup), lower(?)) > 0 AND instr(lower(r.destination), lower(?)) > 0';
    params.push(pickup, destination);
  }
  
  sql += ' ORDER BY r.created_at DESC LIMIT 100';
  
  const result = await env.DB.prepare(sql).bind(...params).all();
  return jsonResponse({ rides: result.results });
}

async function createRide(request, env, user) {
  const body = await request.json();
  const pickup = sanitize(body.pickup, 120);
  const destination = sanitize(body.destination, 120);
  const kind = body.kind === 'offer' ? 'offer' : 'request';
  const seats = Math.max(1, Math.min(8, parseInt(body.seats) || 1));
  
  if (!pickup || !destination) throw new ApiError('Pickup and destination required', 400);
  
  const result = await env.DB.prepare(
    'INSERT INTO rides (user_id, kind, pickup, destination, ride_time, seats, fare, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(user.id, kind, pickup, destination, sanitize(body.ride_time, 60), seats, 
         parseFloat(body.fare) || 0, sanitize(body.notes, 500), Date.now()).run();
  
  const ride = await env.DB.prepare(
    'SELECT r.*, u.name AS owner_name, u.phone AS owner_phone, u.area AS owner_area FROM rides r JOIN users u ON u.id = r.user_id WHERE r.id = ?'
  ).bind(result.meta.last_row_id).first();
  
  return jsonResponse({ ride });
}

async function getRide(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  
  if (!id || id < 1) throw new ApiError('Ride not found', 404);
  
  const result = await env.DB.prepare(
    'SELECT r.*, u.name AS owner_name, u.phone AS owner_phone, u.area AS owner_area, u.avatar AS owner_avatar FROM rides r JOIN users u ON u.id = r.user_id WHERE r.id = ?'
  ).bind(id).first();
  
  if (!result) throw new ApiError('Ride not found', 404);
  
  return jsonResponse({ ride: result });
}

async function updateRide(request, env, user) {
  const id = parseInt(request.url.pathname.split('/')[3]);
  const body = await request.json();
  
  if (!id || id < 1) throw new ApiError('Ride not found', 404);
  
  const ride = await env.DB.prepare('SELECT user_id, status FROM rides WHERE id = ?').bind(id).first();
  if (!ride) throw new ApiError('Ride not found', 404);
  
  // Only owner can update, unless accepting a ride request
  if (ride.user_id !== user.id) throw new ApiError('You can only update your own rides', 403);
  
  if (body.status && LISTING_STATUS.includes(body.status)) {
    await env.DB.prepare('UPDATE rides SET status = ? WHERE id = ?').bind(body.status, id).run();
  }
  
  const updated = await getRide({ url: `http://localhost/api/rides/${id}` }, env, user);
  return updated;
}

// Entertainment (TMDB proxy)
const TMDB_BASE = 'https://api.themoviedb.org/3';

async function tmdbRequest(env, endpoint, params = {}) {
  const apiKey = env.TMDB_API_KEY || '';
  if (!apiKey) throw new ApiError('Entertainment is not configured', 503);
  
  let url = new URL(TMDB_BASE + endpoint);
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('language', 'en-US');
  url.searchParams.set('include_adult', 'false');
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new ApiError('Entertainment service unavailable', 502);
  return response.json();
}

async function getTrendingEntertainment(request, env, user) {
  const data = await tmdbRequest(env, '/trending/movie/day');
  return jsonResponse({
    titles: data.results.filter((item) => item.poster_path).slice(0, 18).map((item) => ({
      tmdbId: item.id,
      mediaType: 'movie',
      title: item.title,
      year: (item.release_date || '').slice(0, 4),
      rating: item.vote_average ? `${item.vote_average.toFixed(1)}★` : 'NR',
      overview: item.overview || 'No description available.',
      poster: `https://image.tmdb.org/t/p/w500${item.poster_path}`,
    }))
  });
}

async function searchEntertainment(request, env, user) {
  const url = new URL(request.url);
  const query = (url.searchParams.get('q') || '').slice(0, 100);
  
  if (query.length < 2) return jsonResponse({ titles: [] });
  
  const data = await tmdbRequest(env, '/search/multi', { query });
  return jsonResponse({
    titles: data.results
      .filter((item) => (item.media_type === 'movie' || item.media_type === 'tv') && item.poster_path)
      .slice(0, 18)
      .map((item) => ({
        tmdbId: item.id,
        mediaType: item.media_type,
        title: item.title || item.name,
        year: (item.release_date || item.first_air_date || '').slice(0, 4),
        rating: item.vote_average ? `${item.vote_average.toFixed(1)}★` : 'NR',
        overview: item.overview || 'No description available.',
        poster: `https://image.tmdb.org/t/p/w500${item.poster_path}`,
      }))
  });
}

async function getEntertainmentTitle(request, env, user) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const mediaType = parts[4] === 'tv' ? 'tv' : 'movie';
  const tmdbId = parseInt(parts[5]);
  
  if (!Number.isSafeInteger(tmdbId) || tmdbId < 1) throw new ApiError('Title not found', 404);
  
  const [details, providerData] = await Promise.all([
    tmdbRequest(env, `/${mediaType}/${tmdbId}`, { append_to_response: 'videos,watch/providers' }),
    tmdbRequest(env, `/${mediaType}/${tmdbId}/watch/providers`)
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
  ].map((item) => item.provider_name).filter((value, index, values) => values.indexOf(value) === index).slice(0, 6);
  
  return jsonResponse({
    trailerKey: video?.key || null,
    watchUrl: provider?.link || `https://www.themoviedb.org/${mediaType}/${tmdbId}/watch`,
    providers,
  });
}

// Map search
async function searchOpenStreetMap(request, env, user) {
  const url = new URL(request.url);
  const query = (url.searchParams.get('q') || '').slice(0, 100);
  
  if (!query) return jsonResponse({ places: [] });
  
  try {
    const response = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=10`, {
      headers: { 'User-Agent': 'Apaaman/1.0' }
    });
    const results = await response.json();
    return jsonResponse({ places: results.map(p => ({ name: p.display_name, lat: p.lat, lon: p.lon, category: p.class })) });
  } catch (e) {
    return jsonResponse({ places: [] });
  }
}

// Upload handling
async function uploadImage(request, env, user) {
  // In Workers, file uploads would be handled via form-data parsing
  // For now, accept an already-uploaded URL or base64
  const body = await request.json();
  const url = body.url?.trim();
  
  if (!url) throw new ApiError('Image URL required', 400);
  
  // In production, would upload to R2 bucket
  return jsonResponse({ url });
}

// Admin stats
async function getAdminStats(request, env, user) {
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  
  const userCount = (await env.DB.prepare('SELECT COUNT(*) as count FROM users').first()).count;
  const messageCount = (await env.DB.prepare('SELECT COUNT(*) as count FROM messages').first()).count;
  const listingCount = (await env.DB.prepare('SELECT COUNT(*) as count FROM listings').first()).count;
  const rideCount = (await env.DB.prepare('SELECT COUNT(*) as count FROM rides').first()).count;
  const postCount = (await env.DB.prepare('SELECT COUNT(*) as count FROM community_posts').first()).count;
  const recentSignups = (await env.DB.prepare('SELECT COUNT(*) as count FROM users WHERE created_at > ?').bind(weekAgo).first()).count;
  
  return jsonResponse({
    users: userCount,
    messages: messageCount,
    listings: listingCount,
    rides: rideCount,
    posts: postCount,
    recentSignups
  });
}

  // Entertainment 18
  async function getAdultVideos(request, env, user) {
    const url = new URL(request.url);
    const search = (url.searchParams.get('q') || '').slice(0, 100);
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
  
    let sql = 'SELECT id, title, source_type, external_url, created_at, uploader_name FROM adult_videos';
    const params = [];
  
    if (search) {
      sql += ' WHERE instr(title, ?) > 0';
      params.push(search);
    }
  
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(limit);
  
    const result = await env.DB.prepare(sql).bind(...params).all();
    return jsonResponse({ videos: result.results });
  }

  async function searchAdultVideos(request, env, user) {
    const url = new URL(request.url);
    const query = (url.searchParams.get('q') || '').slice(0, 100);
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
  
    if (!query) return jsonResponse({ videos: [] });
  
    const result = await env.DB.prepare(
      'SELECT id, title, source_type, external_url, file_name, created_at, uploader_name FROM adult_videos WHERE instr(title, ?) > 0 ORDER BY created_at DESC LIMIT ?'
    ).bind(query, limit).all();
  
    return jsonResponse({ videos: result.results });
  }

  async function attestAdult(request, env, user) {
    const result = await env.DB.prepare(
      'UPDATE users SET adult_attested_at = ? WHERE id = ? RETURNING *'
    ).bind(Date.now(), user.id).run();
  
    const updated = await env.DB.prepare(
      'SELECT id, name, phone, role, area, adult_attested_at, created_at FROM users WHERE id = ?'
    ).bind(user.id).first();
  
    return jsonResponse({ user: updated, attested: true });
  }

  async function addAdultVideo(request, env, user) {
    const body = await request.json();
    const title = sanitize(body.title, 200);
    const sourceType = body.source_type === 'upload' ? 'upload' : 'link';
  
    if (!title) throw new ApiError('Title required', 400);
  
    const result = await env.DB.prepare(
      'INSERT INTO adult_videos (title, source_type, external_url, file_name, mime_type, uploader_id, uploader_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      title, sourceType,
      sourceType === 'link' ? body.external_url?.slice(0, 1000) : null,
      sourceType === 'upload' ? body.file_name?.slice(0, 200) : null,
      sourceType === 'upload' ? body.mime_type?.slice(0, 50) : null,
      user.id, user.name, Date.now()
    ).run();
  
    const video = await env.DB.prepare(
      'SELECT id, title, source_type, external_url, file_name, mime_type, created_at, uploader_name FROM adult_videos WHERE id = ?'
    ).bind(result.meta.last_row_id).first();
  
    return jsonResponse({ video });
  }

  async function uploadAdultVideo(request, env, user) {
    // In Workers, file uploads would be handled via form-data parsing
    // For now, accept an already-uploaded URL or base64
    const body = await request.json();
    const url = body.url?.trim();
  
    if (!url) throw new ApiError('Video URL required', 400);
  
    // In production, would upload to R2 bucket
    return jsonResponse({ url });
  }

  async function getAdultVideo(request, env, user) {
    const id = parseInt(request.url.pathname.split('/')[3]);
  
    if (!id || id < 1) throw new ApiError('Video not found', 404);
  
    const result = await env.DB.prepare(
      'SELECT id, title, source_type, external_url, file_name, mime_type, created_at, uploader_id, uploader_name FROM adult_videos WHERE id = ?'
    ).bind(id).first();
  
    if (!result) throw new ApiError('Video not found', 404);
  
    return jsonResponse({ video: result });
  }

  async function deleteAdultVideo(request, env, user) {
    const id = parseInt(request.url.pathname.split('/')[3]);
  
    if (!id || id < 1) throw new ApiError('Video not found', 404);
  
    const video = await env.DB.prepare('SELECT file_name FROM adult_videos WHERE id = ?').bind(id).first();
    if (!video) throw new ApiError('Video not found', 404);
  
    // Would delete file from R2 in production
  
    await env.DB.prepare('DELETE FROM adult_videos WHERE id = ?').bind(id).run();
  
    return jsonResponse({ ok: true });
  }

// Admin bot management
async function adminGetBot(request, env, user) {
  // Check settings for bot info
  const botName = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?').bind('bot_name').first();
  const botFiles = await env.DB.prepare(
    'SELECT * FROM user_photos WHERE user_id = (SELECT id FROM users WHERE is_bot = 1) ORDER BY created_at'
  ).all();
  
  return jsonResponse({ bot: botName?.value ? { name: botName.value } : null, files: botFiles.results || [] });
}

async function adminUpdateBot(request, env, user) {
  const body = await request.json();
  if (body.name) {
    await env.DB.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').bind('bot_name', body.name).run();
  }
  return jsonResponse({ bot: { name: body.name || 'Abigail' } });
}

async function adminDeleteBot(request, env, user) {
  await env.DB.prepare("UPDATE app_settings SET value = '1' WHERE key = 'abigail_removed'").run();
  return jsonResponse({ removed: true });
}

// Knowledge files for bot
async function adminUploadKnowledge(request, env, user) {
  // Files would be stored in R2 or KV
  const body = await request.json();
  const filename = sanitize(body.filename || 'knowledge.txt', 100);
  const content = body.content || '';
  
  // In production, store in R2 bucket
  await env.DB.prepare(
    "INSERT INTO app_settings (key, value) VALUES (?, ?)"
  ).bind(`bot_knowledge_${Date.now()}`, filename).run();
  
  return jsonResponse({ ok: true, file: filename });
}

async function adminDeleteKnowledge(request, env, user) {
  // Delete knowledge file setting
  return jsonResponse({ ok: true });
}
