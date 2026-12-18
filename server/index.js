import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { RoomManager } from './rooms.js';
import { normalizeRules } from '../shared/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARED_DIR = path.join(ROOT, 'shared');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
// WebSocket 心跳：越短越容易发现假死连接，代价是多一点点流量
const HEARTBEAT_MS = Math.max(10_000, Number(process.env.HEARTBEAT_MS || 25_000));

const manager = new RoomManager();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function safeJoin(base, target) {
  const p = path.normalize(path.join(base, target));
  return p.startsWith(base) ? p : null;
}

function sendFile(res, filePath, req) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, ...manager.stats(), uptime: process.uptime() }));
    return;
  }
  if (pathname === '/api/stats') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ...manager.stats(), publicUrl: PUBLIC_URL || null }));
    return;
  }

  if (pathname.startsWith('/shared/')) {
    const target = safeJoin(SHARED_DIR, pathname.slice('/shared/'.length));
    if (!target) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    sendFile(res, target, req);
    return;
  }

  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = safeJoin(PUBLIC_DIR, rel);
  if (!target) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  sendFile(res, target, req);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

function send(conn, payload) {
  if (conn.ws.readyState === 1) {
    try {
      conn.ws.send(JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }
}

function broadcast(room) {
  const now = Date.now();
  for (const p of room.players.values()) {
    if (p.socket && p.socket.readyState === 1) {
      send({ ws: p.socket }, { t: 'snapshot', snapshot: room.snapshot(p.id, 'player', now) });
    }
  }
  for (const s of room.spectators.values()) {
    if (s.socket && s.socket.readyState === 1) {
      send({ ws: s.socket }, { t: 'snapshot', snapshot: room.snapshot(s.id, 'spectator', now) });
    }
  }
}

function fail(conn, code, message) {
  send(conn, { t: 'error', code, message });
}

function attach(conn, room, member, role) {
  conn.room = room;
  conn.role = role;
  conn.memberId = member.id;
  conn.token = member.token;
  if (role === 'player') member.socket = conn.ws;
  else member.socket = conn.ws;
  send(conn, {
    t: 'joined',
    roomId: room.id,
    role,
    token: member.token,
    youId: member.id,
    snapshot: room.snapshot(member.id, role, Date.now()),
  });
  broadcast(room);
}

function detach(conn) {
  const room = conn.room;
  if (!room) return;
  const member = conn.role === 'player' ? room.players.get(conn.memberId) : room.spectators.get(conn.memberId);
  if (member && member.socket === conn.ws) {
    member.socket = null;
    member.connected = false;
    member.disconnectedAt = Date.now();
  }
  conn.room = null;
  conn.role = null;
  conn.memberId = null;
  room.touch();
  broadcast(room);
}

const rate = { windowMs: 5000, max: 120 };

wss.on('connection', (ws, req) => {
  const conn = { ws, room: null, role: null, memberId: null, token: null, alive: true, count: 0, windowStart: Date.now() };
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  send(conn, { t: 'hello', serverNow: Date.now(), publicUrl: PUBLIC_URL || null });

  ws.on('message', (raw) => {
    if (Date.now() - conn.windowStart > rate.windowMs) {
      conn.windowStart = Date.now();
      conn.count = 0;
    }
    if (++conn.count > rate.max) {
      fail(conn, 'rate-limit', '操作过于频繁，请稍候');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return fail(conn, 'bad-json', '消息格式错误');
    }
    if (!msg || typeof msg.t !== 'string') return fail(conn, 'bad-message', '消息格式错误');
    try {
      handle(conn, msg);
    } catch (err) {
      console.error('[ws] handler error', err);
      fail(conn, 'server-error', '服务器处理异常');
    }
  });

  ws.on('close', () => {
    detach(conn);
  });
  ws.on('error', () => {});
});

function requireRoom(conn) {
  if (!conn.room) {
    fail(conn, 'no-room', '你还没有加入任何房间');
    return null;
  }
  return conn.room;
}

function handle(conn, msg) {
  const now = Date.now();
  switch (msg.t) {
    case 'ping':
      send(conn, { t: 'pong', ts: msg.ts || null, serverNow: now });
      return;

    case 'resume': {
      if (conn.room) return fail(conn, 'busy', '已经在房间中');
      const res = manager.resume({ token: msg.token });
      if (res.error) return fail(conn, 'resume-failed', res.error);
      attach(conn, res.room, res.member, res.role);
      return;
    }

    case 'create': {
      if (conn.room) return fail(conn, 'busy', '已经在房间中，请先退出');
      const rules = normalizeRules(msg.rules || {});
      const name = String(msg.name || '').slice(0, 16);
      const res = manager.createRoom({
        rules,
        password: msg.password ? String(msg.password).slice(0, 32) : null,
        hostName: name,
        hostColor: msg.color,
      });
      if (res.error) return fail(conn, 'create-failed', res.error);
      attach(conn, res.room, res.player, 'player');
      return;
    }

    case 'join': {
      if (conn.room) return fail(conn, 'busy', '已经在房间中，请先退出');
      const room = manager.getRoom(msg.roomId);
      if (!room) return fail(conn, 'not-found', '房间不存在或已过期');
      const res = manager.joinRoom(room, {
        name: String(msg.name || '').slice(0, 16),
        password: msg.password ? String(msg.password).slice(0, 32) : '',
        color: msg.color,
      });
      if (res.error) return fail(conn, res.code || 'join-failed', res.error);
      attach(conn, room, res.player, 'player');
      return;
    }

    case 'spectate': {
      if (conn.room) return fail(conn, 'busy', '已经在房间中，请先退出');
      const room = manager.getRoom(msg.roomId);
      if (!room) return fail(conn, 'not-found', '房间不存在或已过期');
      const res = manager.joinAsSpectator(room, { name: String(msg.name || '').slice(0, 16) });
      if (res.error) return fail(conn, 'spectate-failed', res.error);
      attach(conn, room, res.spectator, 'spectator');
      return;
    }

    case 'chooseColor': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return;
      const res = room.chooseColor(conn.memberId, msg.color === 2 ? 2 : 1);
      if (res.error) return fail(conn, 'color-failed', res.error);
      broadcast(room);
      return;
    }

    case 'ready': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return;
      const res = room.setReady(conn.memberId, Boolean(msg.ready));
      if (res.error) return fail(conn, 'ready-failed', res.error);
      broadcast(room);
      return;
    }

    case 'updateRules': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能修改规则');
      const res = room.updateRules(conn.memberId, msg.rules);
      if (res.error) return fail(conn, 'rules-failed', res.error);
      broadcast(room);
      return;
    }

    case 'start': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return;
      if (conn.memberId !== room.hostId) return fail(conn, 'not-host', '只有房主可以开始对局');
      const res = room.startGame(Date.now());
      if (res.error) return fail(conn, 'start-failed', res.error);
      broadcast(room);
      return;
    }

    case 'move': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能落子');
      const res = room.move(conn.memberId, msg.x, msg.y);
      if (res.error) {
        fail(conn, res.code || 'move-failed', res.error);
        return;
      }
      broadcast(room);
      return;
    }

    case 'undoRequest': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能操作');
      const res = room.requestUndo(conn.memberId);
      if (res.error) return fail(conn, 'undo-failed', res.error);
      broadcast(room);
      return;
    }

    case 'undoRespond': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能操作');
      const res = room.respondUndo(conn.memberId, Boolean(msg.accept));
      if (res.error) return fail(conn, 'undo-failed', res.error);
      broadcast(room);
      return;
    }

    case 'drawRequest': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能操作');
      const res = room.requestDraw(conn.memberId);
      if (res.error) return fail(conn, 'draw-failed', res.error);
      broadcast(room);
      return;
    }

    case 'drawRespond': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能操作');
      const res = room.respondDraw(conn.memberId, Boolean(msg.accept));
      if (res.error) return fail(conn, 'draw-failed', res.error);
      broadcast(room);
      return;
    }

    case 'resign': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能操作');
      const res = room.resign(conn.memberId);
      if (res.error) return fail(conn, 'resign-failed', res.error);
      broadcast(room);
      return;
    }

    case 'rematch': {
      const room = requireRoom(conn);
      if (!room || conn.role !== 'player') return fail(conn, 'not-player', '观战者不能操作');
      const res = room.requestRematch(conn.memberId, Date.now());
      if (res.error) return fail(conn, 'rematch-failed', res.error);
      broadcast(room);
      return;
    }

    case 'dissolve': {
      const room = requireRoom(conn);
      if (!room) return;
      if (conn.memberId !== room.hostId) return fail(conn, 'not-host', '只有房主可以解散房间');
      for (const p of room.players.values()) {
        if (p.socket && p.socket.readyState === 1) {
          send({ ws: p.socket }, { t: 'room-closed', message: '房主已解散房间' });
        }
      }
      for (const s of room.spectators.values()) {
        if (s.socket && s.socket.readyState === 1) {
          send({ ws: s.socket }, { t: 'room-closed', message: '房主已解散房间' });
        }
      }
      for (const p of room.players.values()) manager.tokens.delete(p.token);
      for (const s of room.spectators.values()) manager.tokens.delete(s.token);
      manager.rooms.delete(room.id);
      conn.room = null;
      return;
    }

    case 'leave': {
      const room = requireRoom(conn);
      if (!room) return;
      const wasPlayer = conn.role === 'player';
      if (wasPlayer && room.status === 'playing') {
        room.resign(conn.memberId);
      }
      if (conn.role === 'spectator') {
        room.removeSpectator(conn.memberId);
        manager.tokens.delete(conn.token);
        conn.room = null;
        send(conn, { t: 'left' });
        broadcast(room);
        return;
      }
      const member = room.players.get(conn.memberId);
      if (member) {
        manager.tokens.delete(member.token);
        member.connected = false;
        member.socket = null;
        if (room.status === 'waiting' || room.status === 'ready') {
          room.players.delete(member.id);
          if (room.players.size === 0) {
            manager.rooms.delete(room.id);
            conn.room = null;
            send(conn, { t: 'left' });
            return;
          }
          const remaining = [...room.players.values()][0];
          room.hostId = remaining.id;
          room.refreshStatus();
        }
      }
      conn.room = null;
      send(conn, { t: 'left' });
      broadcast(room);
      return;
    }

    default:
      fail(conn, 'unknown-type', '未知指令');
  }
}

/* ---------- 定时任务：超时判定、状态广播、房间清理 ---------- */
let tickCount = 0;
setInterval(() => {
  const now = Date.now();
  tickCount++;
  for (const [id, room] of manager.rooms) {
    const changed = room.tick(now);
    if (room.status === 'closed') {
      for (const p of room.players.values()) manager.tokens.delete(p.token);
      for (const s of room.spectators.values()) manager.tokens.delete(s.token);
      manager.rooms.delete(id);
      continue;
    }
    const needsSync = changed || (room.status === 'playing' && tickCount % 3 === 0);
    if (needsSync) broadcast(room);
  }
  if (tickCount % 30 === 0) manager.sweep(now);
}, 1000);

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, HEARTBEAT_MS);

server.listen(PORT, HOST, () => {
  console.log(`[gomoku] http://${HOST}:${PORT}  (public: ${PUBLIC_URL || '未配置 PUBLIC_URL'})`);
});

function shutdown() {
  clearInterval(heartbeat);
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
