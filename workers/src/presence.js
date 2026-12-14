export class Presence {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.online = new Map(); // userId -> { count, lastSeen }
  }
  
  async fetch(request) {
    const url = new URL(request.url);
    
    if (url.pathname === '/online' && request.method === 'GET') {
      const onlineUsers = Array.from(this.online.keys());
      return new Response(JSON.stringify({ users: onlineUsers }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
    
    if (url.pathname === '/heartbeat' && request.method === 'POST') {
      const body = await request.json();
      const userId = body.userId;
      if (userId) {
        const existing = this.online.get(userId) || { count: 0, lastSeen: Date.now() };
        existing.count += 1;
        existing.lastSeen = Date.now();
        this.online.set(userId, existing);
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
    
    if (url.pathname === '/offline' && request.method === 'POST') {
      const body = await request.json();
      const userId = body.userId;
      if (userId) {
        const existing = this.online.get(userId);
        if (existing) {
          existing.count -= 1;
          if (existing.count <= 0) {
            this.online.delete(userId);
          } else {
            this.online.set(userId, existing);
          }
        }
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
    
    return new Response('Not found', { status: 404 });
  }
}
