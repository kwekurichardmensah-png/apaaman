export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };
    
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }
    
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json', ...corsHeaders }
      });
    }
    
    if (url.pathname === '/api/ws' && request.headers.get('Upgrade') === 'websocket') {
      return handleWebSocket(request, env);
    }
    
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, ctx);
    }
    
    return new Response('Not found', { status: 404, headers: corsHeaders });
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
    
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  } catch (err) {
    console.error('API error:', err);
    return new Response(JSON.stringify({ error: err.message || 'Internal error' }), {
      status: err.status || 500,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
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
    throw new Error('Phone, name, and PIN required');
  }
  
  if (pin.length < 4 || pin.length > 6) {
    throw new Error('PIN must be 4-6 digits');
  }
  
  const existing = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(phone).first();
  if (existing) {
    throw new Error('Phone already registered');
  }
  
  const salt = crypto.randomBytes(16).toString('hex');
  const pinHash = await hashPin(pin, salt);
  
  const result = await env.DB.prepare(
    'INSERT INTO users (phone, name, pin_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(phone, name, pinHash, salt, Date.now()).run();
  
  const userId = result.meta.last_row_id;
  const token = crypto.randomBytes(32).toString('hex');
  
  await env.DB.prepare(
    'INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'
  ).bind(token, userId, Date.now()).run();
  
  await env.SESSIONS.put(token, JSON.stringify({ userId }), { expirationTtl: 30 * 24 * 60 * 60 });
  
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  return jsonResponse({ user, token });
}

async function loginUser(request, env) {
  const body = await request.json();
  const phone = normalizePhone(body.phone);
  const pin = body.pin;
  
  if (!phone || !pin) {
    throw new Error('Phone and PIN required');
  }
  
  const user = await env.DB.prepare('SELECT * FROM users WHERE phone = ?').bind(phone).first();
  if (!user) {
    throw new Error('Invalid credentials');
  }
  
  if (!user.pin_hash || !user.salt) {
    throw new Error('Account has no PIN set');
  }
  
  const valid = await verifyPin(pin, user.salt, user.pin_hash);
  if (!valid) {
    throw new Error('Invalid credentials');
  }
  
  const token = crypto.randomBytes(32).toString('hex');
  await env.DB.prepare(
    'INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'
  ).bind(token, user.id, Date.now()).run();
  
  await env.SESSIONS.put(token, JSON.stringify({ userId: user.id }), { expirationTtl: 30 * 24 * 60 * 60 });
  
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
  if (!user) throw new Error('Unauthorized', { status: 401 });
  return jsonResponse({ user });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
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

// Placeholder handlers
async function searchOpenStreetMap(request, env, user) { return jsonResponse({ places: [] }); }
async function getConversations(request, env, user) { return jsonResponse({ conversations: [] }); }
async function createConversation(request, env, user) { return jsonResponse({ conversation: {} }); }
async function getConversation(request, env, user) { return jsonResponse({ conversation: {} }); }
async function getMessages(request, env, user) { return jsonResponse({ messages: [] }); }
async function sendMessage(request, env, user) { return jsonResponse({ message: {} }); }
async function markRead(request, env, user) { return jsonResponse({ ok: true }); }
async function searchUsers(request, env, user) { return jsonResponse({ users: [] }); }
async function getUserPhotos(request, env, user) { return jsonResponse({ photos: [] }); }
async function addUserPhoto(request, env, user) { return jsonResponse({ photo: {} }); }
async function deleteUserPhoto(request, env, user) { return jsonResponse({ ok: true }); }
async function getListings(request, env, user) { return jsonResponse({ listings: [] }); }
async function createListing(request, env, user) { return jsonResponse({ listing: {} }); }
async function getListing(request, env, user) { return jsonResponse({ listing: {} }); }
async function updateListing(request, env, user) { return jsonResponse({ listing: {} }); }
async function deleteListing(request, env, user) { return jsonResponse({ ok: true }); }
async function getCommunityPosts(request, env, user) { return jsonResponse({ posts: [] }); }
async function createCommunityPost(request, env, user) { return jsonResponse({ post: {} }); }
async function deleteCommunityPost(request, env, user) { return jsonResponse({ ok: true }); }
async function getRides(request, env, user) { return jsonResponse({ rides: [] }); }
async function createRide(request, env, user) { return jsonResponse({ ride: {} }); }
async function getRide(request, env, user) { return jsonResponse({ ride: {} }); }
async function updateRide(request, env, user) { return jsonResponse({ ride: {} }); }
async function getTrendingEntertainment(request, env, user) { return jsonResponse({ titles: [] }); }
async function searchEntertainment(request, env, user) { return jsonResponse({ titles: [] }); }
async function getEntertainmentTitle(request, env, user) { return jsonResponse({}); }
async function attestAdult(request, env, user) { return jsonResponse({ user: {} }); }
async function searchAdultVideos(request, env, user) { return jsonResponse({ videos: [] }); }
async function addAdultVideo(request, env, user) { return jsonResponse({ video: {} }); }
async function uploadAdultVideo(request, env, user) { return jsonResponse({ video: {} }); }
async function getAdultVideo(request, env, user) { return jsonResponse({}); }
async function deleteAdultVideo(request, env, user) { return jsonResponse({ ok: true }); }
async function adminSearchUsers(request, env, user) { return jsonResponse({ users: [] }); }
async function adminCreateUser(request, env, user) { return jsonResponse({ user: {}, temporaryPin: '' }); }
async function adminToggleAdmin(request, env, user) { return jsonResponse({ user: {} }); }
async function adminResetPin(request, env, user) { return jsonResponse({ temporaryPin: '' }); }
async function adminGetBot(request, env, user) { return jsonResponse({ bot: null, files: [] }); }
async function adminUpdateBot(request, env, user) { return jsonResponse({ bot: {} }); }
async function adminDeleteBot(request, env, user) { return jsonResponse({ removed: true }); }
async function adminUploadKnowledge(request, env, user) { return jsonResponse({ ok: true, file: '' }); }
async function adminDeleteKnowledge(request, env, user) { return jsonResponse({ ok: true }); }
async function uploadImage(request, env, user) { return jsonResponse({ url: '' }); }
