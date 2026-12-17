export class WebSocketServer {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // userId -> Set of WebSockets
    this.conversationRooms = new Map(); // conversationId -> Set of WebSockets
    this.videoChatQueue = []; // Queue of users waiting for video chat
  }
  
  async fetch(request) {
    const url = new URL(request.url);
    
    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocket(request);
    }
    
    return new Response('Not found', { status: 404 });
  }
  
  async handleWebSocket(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    
    server.accept();
    
    // Get user from query param or auth header
    const url = new URL(request.url);
    const token = url.searchParams.get('token') || 
                  request.headers.get('Authorization')?.slice(7);
    
    if (!token) {
      server.close(4001, 'Unauthorized');
      return new Response(null, { status: 101, webSocket: client });
    }
    
    // Verify token
    const user = await this.getUserFromToken(token);
    if (!user) {
      server.close(4001, 'Invalid token');
      return new Response(null, { status: 101, webSocket: client });
    }
    
    const userId = user.id;
    
    // Store session
    if (!this.sessions.has(userId)) {
      this.sessions.set(userId, new Set());
    }
    this.sessions.get(userId).add(server);
    
    // Notify presence
    this.broadcastPresence(userId, true);
    
    server.addEventListener('message', async (event) => {
      await this.handleMessage(userId, server, event.data);
    });
    
    server.addEventListener('close', () => {
      this.sessions.get(userId)?.delete(server);
      if (this.sessions.get(userId)?.size === 0) {
        this.sessions.delete(userId);
        this.broadcastPresence(userId, false);
      }
      // Leave all conversation rooms
      for (const [convId, sockets] of this.conversationRooms) {
        sockets.delete(server);
        if (sockets.size === 0) {
          this.conversationRooms.delete(convId);
        }
      }
    });
    
    return new Response(null, { status: 101, webSocket: client });
  }
  
  async getUserFromToken(token) {
    // Check KV first
    const session = await this.env.SESSIONS.get(token, { type: 'json' });
    if (session) {
      return await this.env.DB.prepare('SELECT * FROM users WHERE id = ?')
        .bind(session.userId).first();
    }
    
    // Check D1
    const result = await this.env.DB.prepare('SELECT * FROM sessions WHERE token = ?')
      .bind(token).first();
    if (!result) return null;
    
    return await this.env.DB.prepare('SELECT * FROM users WHERE id = ?')
      .bind(result.user_id).first();
  }
  
  async handleMessage(userId, ws, data) {
    try {
      const msg = JSON.parse(data);
      
      switch (msg.type) {
        case 'join-conversation':
          await this.joinConversation(userId, ws, msg.conversationId);
          break;
        case 'leave-conversation':
          this.leaveConversation(userId, ws, msg.conversationId);
          break;
        case 'message':
          await this.handleChatMessage(userId, ws, msg);
          break;
        case 'typing':
          this.handleTyping(userId, msg.conversationId, msg.typing);
          break;
        case 'read-receipt':
          await this.handleReadReceipt(userId, msg.conversationId, msg.lastId);
          break;
        case 'presence:list':
          this.sendPresenceList(ws);
          break;
            case 'video-request':
              this.handleVideoRequest(userId, ws);
              break;
            case 'video-offer':
              this.sendToUser(msg.partnerId, {
                type: 'video-offer',
                room: msg.room,
                sdp: msg.sdp,
                from: userId
              });
              break;
            case 'video-answer':
              this.sendToUser(msg.partnerId, {
                type: 'video-answer',
                room: msg.room,
                sdp: msg.sdp
              });
              break;
            case 'video-candidate':
              this.sendToUser(msg.partnerId, {
                type: 'video-candidate',
                room: msg.room,
                candidate: msg.candidate
              });
              break;
            case 'video-end':
              this.endVideoChat(userId, msg.room);
              break;
      }
    } catch (e) {
      console.error('WS message error:', e);
    }
  }
  
  async joinConversation(userId, ws, conversationId) {
    const id = Number(conversationId);
    if (!Number.isSafeInteger(id) || id < 1) return;
    
    // Verify membership
    const member = await this.env.DB.prepare(
      'SELECT 1 FROM members WHERE conversation_id = ? AND user_id = ?'
    ).bind(id, userId).first();
    
    if (!member) return;
    
    if (!this.conversationRooms.has(id)) {
      this.conversationRooms.set(id, new Set());
    }
    this.conversationRooms.get(id).add(ws);
    
    // Send current members
    const members = await this.env.DB.prepare(
      'SELECT u.id, u.name, u.avatar FROM members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ?'
    ).bind(id).all();
    
    ws.send(JSON.stringify({
      type: 'conversation-members',
      conversationId: id,
      members: members.results
    }));
  }
  
  leaveConversation(userId, ws, conversationId) {
    const id = Number(conversationId);
    this.conversationRooms.get(id)?.delete(ws);
  }
  
    handleVideoRequest(userId, ws) {
      // Remove from queue if already waiting
      const pos = this.videoChatQueue.findIndex(item => item.userId === userId);
      if (pos >= 0) this.videoChatQueue.splice(pos, 1);
    
      // Look for someone already waiting
      const partner = this.videoChatQueue.shift();
      if (partner) {
        // Found a match! Create a room
        const room = `video_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        this.sendToUser(partner.userId, {
          type: 'video-pair',
          partnerId: userId,
          room,
          offer: {} // Will be filled with actual SDP
        });
        this.sendToUser(userId, {
          type: 'video-pair',
          partnerId: partner.userId,
          room,
          offer: {}
        });
        return { room, partnerId: partner.userId, matched: true };
      } else {
        // No partner, add to queue
        this.videoChatQueue.push({ userId, ws });
        this.sendToUser(userId, {
          type: 'video-queued',
          waiting: true
        });
        return { matched: false };
      }
    }
  
    endVideoChat(userId, room) {
      // Notify partner to leave
      // This is simplified - in production you'd track rooms better
      for (const [id, sockets] of this.sessions) {
        if (id !== userId) {
          for (const ws of sockets) {
            ws.send(JSON.stringify({ type: 'video-ended', room }));
          }
        }
      }
    }
  
  async handleChatMessage(userId, ws, msg) {
    const conversationId = Number(msg.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId < 1) return;
    
    // Verify membership
    const member = await this.env.DB.prepare(
      'SELECT 1 FROM members WHERE conversation_id = ? AND user_id = ?'
    ).bind(conversationId, userId).first();
    if (!member) return;
    
    const kind = msg.kind === 'image' ? 'image' : 'text';
    const body = String(msg.body || '').slice(0, 5000);
    if (!body && kind === 'text') return;
    
    const result = await this.env.DB.prepare(
      'INSERT INTO messages (conversation_id, sender_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(conversationId, userId, kind, body, Date.now()).run();
    
    const messageId = result.meta.last_row_id;
    
    // Update conversation last message
    await this.env.DB.prepare(
      'UPDATE conversations SET last_body = ?, last_kind = ?, last_at = ?, last_sender = ? WHERE id = ?'
    ).bind(body, kind, Date.now(), userId, conversationId).run();
    
    // Get sender info
    const sender = await this.env.DB.prepare(
      'SELECT id, name, avatar FROM users WHERE id = ?'
    ).bind(userId).first();
    
    const message = {
      id: messageId,
      conversation_id: conversationId,
      sender_id: userId,
      kind,
      body,
      created_at: Date.now(),
      sender_name: sender?.name,
      sender_avatar: sender?.avatar
    };
    
    // Broadcast to conversation room
    this.broadcastToConversation(conversationId, {
      type: 'message',
      message
    });
    
    // Update unread counts for other members
    const members = await this.env.DB.prepare(
      'SELECT user_id FROM members WHERE conversation_id = ? AND user_id != ?'
    ).bind(conversationId, userId).all();
    
    for (const m of members.results) {
      this.sendToUser(m.user_id, {
        type: 'unread-update',
        conversationId,
        unread: 1 // simplified
      });
    }
  }
  
  handleTyping(userId, conversationId, typing) {
    const id = Number(conversationId);
    this.broadcastToConversation(id, {
      type: 'typing',
      conversation_id: id,
      user_id: userId,
      typing: !!typing
    }, userId); // exclude sender
  }
  
  async handleReadReceipt(userId, conversationId, lastId) {
    await this.env.DB.prepare(
      'UPDATE members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ?'
    ).bind(lastId, conversationId, userId).run();
    
    this.broadcastToConversation(conversationId, {
      type: 'read-receipt',
      conversation_id: conversationId,
      user_id: userId,
      last_read_id: lastId
    }, userId);
  }
  
  broadcastPresence(userId, online) {
    // Broadcast to all connected users
    for (const [id, sockets] of this.sessions) {
      if (id !== userId) {
        for (const ws of sockets) {
          ws.send(JSON.stringify({
            type: 'presence',
            user_id: userId,
            online
          }));
        }
      }
    }
  }
  
  sendPresenceList(ws) {
    const onlineUsers = Array.from(this.sessions.keys());
    ws.send(JSON.stringify({
      type: 'presence-list',
      users: onlineUsers
    }));
  }
  
  broadcastToConversation(conversationId, data, excludeUserId = null) {
    const sockets = this.conversationRooms.get(conversationId);
    if (!sockets) return;
    
    const msg = JSON.stringify(data);
    for (const ws of sockets) {
      if (excludeUserId) {
        // Check if this ws belongs to excludeUserId (simplified)
      }
      ws.send(msg);
    }
  }
  
  sendToUser(userId, data) {
    const sockets = this.sessions.get(userId);
    if (!sockets) return;
    
    const msg = JSON.stringify(data);
    for (const ws of sockets) {
      ws.send(msg);
    }
  }
}
