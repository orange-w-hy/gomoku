import crypto from 'node:crypto';
import { Game } from './game.js';
import { normalizeRules, opposite, BLACK, WHITE, EMPTY } from '../shared/rules.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_ROOMS = 5000;
const MAX_SPECTATORS = 20;
const DISCONNECT_FORFEIT_MS = Math.max(30_000, Number(process.env.DISCONNECT_FORFEIT_MS || 120_000));
const WAITING_RELEASE_MS = Math.max(30_000, Number(process.env.WAITING_RELEASE_MS || 90_000));
const REQUEST_TTL_MS = 60_000;
const WAITING_TTL_MS = 30 * 60_000;
const FINISHED_TTL_MS = 30 * 60_000;
const EMPTY_ROOM_TTL_MS = 10 * 60_000;

function randomCode(len = 6) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

export function hashPassword(password, salt = crypto.randomBytes(8).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 24).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored) return true;
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(String(password), salt, 24).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(test, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function newId() {
  return crypto.randomBytes(9).toString('hex');
}

function newToken() {
  return crypto.randomBytes(18).toString('hex');
}

function cleanName(name) {
  let s = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
  if (!s) s = '访客';
  return s;
}

class Room {
  constructor({ id, rules, passwordHash, now }) {
    this.id = id;
    this.rules = rules;
    this.passwordHash = passwordHash || null;
    this.createdAt = now;
    this.updatedAt = now;
    this.status = 'waiting'; // waiting | ready | playing | finished
    this.players = new Map(); // playerId -> player
    this.spectators = new Map();
    this.hostId = null;
    this.game = null;
    this.series = new Map(); // playerId -> wins
    this.pendingUndo = null;
    this.pendingDraw = null;
    this.rematchVotes = new Set();
    this.version = 0;
    this.lastEvent = null;
    this.seedColors = null; // 随机分配时记录
  }

  /* ---------------- 玩家与座位 ---------------- */

  playerCount() {
    return this.players.size;
  }

  getPlayer(id) {
    return this.players.get(id) || this.spectators.get(id) || null;
  }

  seatColorOf(playerId) {
    for (const p of this.players.values()) if (p.id === playerId) return p.color;
    return null;
  }

  playerByColor(color) {
    for (const p of this.players.values()) if (p.color === color) return p;
    return null;
  }

  freeColor() {
    const used = new Set([...this.players.values()].map((p) => p.color).filter(Boolean));
    if (!used.has(BLACK)) return BLACK;
    if (!used.has(WHITE)) return WHITE;
    return null;
  }

  addPlayer({ name, host = false, color = null, token = null }) {
    if (this.players.size >= 2) return { error: '房间已满员' };
    const id = newId();
    const player = {
      id,
      name: cleanName(name),
      color: null,
      isHost: host,
      ready: false,
      connected: true,
      socket: null,
      token: token || newToken(),
      joinedAt: Date.now(),
      disconnectedAt: 0,
    };
    this.players.set(id, player);
    if (host) {
      this.hostId = id;
      // 房主指定颜色：直接用创建时选的颜色；先到先选：留空待选；随机：双方加入后再分配
      player.color = this.rules.colorMode === 'host' ? (color === WHITE ? WHITE : BLACK) : null;
    } else {
      this.assignGuestColor(player);
    }
    return { player };
  }

  assignGuestColor(player) {
    const mode = this.rules.colorMode;
    if (mode === 'random') {
      const hostPlayer = this.players.get(this.hostId);
      const guestIsBlack = crypto.randomInt(0, 2) === 0;
      player.color = guestIsBlack ? BLACK : WHITE;
      if (hostPlayer) hostPlayer.color = guestIsBlack ? WHITE : BLACK;
    } else if (mode === 'firstcome') {
      player.color = null; // 加入后自行选边
    } else {
      const hostColor = this.players.get(this.hostId)?.color || BLACK;
      player.color = opposite(hostColor);
    }
  }

  chooseColor(playerId, color) {
    const p = this.players.get(playerId);
    if (!p) return { error: '你不在座位上' };
    if (this.status === 'playing' || this.status === 'finished') return { error: '对局已开始，不能再换边' };
    if (this.rules.colorMode === 'random') return { error: '本房间为随机分配颜色' };
    if (this.rules.colorMode === 'host' && !p.isHost) return { error: '本房间由房主指定颜色' };
    if (color !== BLACK && color !== WHITE) return { error: '颜色不合法' };
    const other = this.playerByColor(color);
    if (other && other.id !== playerId) return { error: '该颜色已被对手选择' };
    const prev = p.color;
    p.color = color;
    // 先到先选模式下，对手尚未选边时自动让出另一色
    if (this.rules.colorMode === 'firstcome' && this.players.size === 2) {
      const otherPlayer = [...this.players.values()].find((x) => x.id !== playerId);
      if (otherPlayer && otherPlayer.color === null) otherPlayer.color = opposite(color);
    }
    p.ready = false;
    if (prev !== color) this.touch('选边');
    return { ok: true };
  }

  setReady(playerId, ready) {
    const p = this.players.get(playerId);
    if (!p) return { error: '你不在座位上' };
    if (this.status === 'playing') return { error: '对局进行中' };
    if (ready && !p.color) return { error: '请先选择黑棋或白棋' };
    if (ready && this.players.size < 2) return { error: '等待对手加入后才能准备' };
    p.ready = Boolean(ready);
    this.refreshStatus();
    // 双方都准备 → 直接开局（进入棋盘界面）
    if (this.status === 'ready') {
      const res = this.startGame(Date.now());
      if (!res.error) return { ok: true, started: true };
    }
    return { ok: true };
  }

  /** 房主在开局前修改规则 */
  updateRules(playerId, rules) {
    if (playerId !== this.hostId) return { error: '只有房主可以修改规则' };
    if (this.status === 'playing' || this.status === 'finished') return { error: '对局开始后规则锁定' };
    if (this.players.size > 1) {
      for (const p of this.players.values()) p.ready = false;
    }
    this.rules = normalizeRules(rules);
    this.refreshStatus();
    this.touch('房主更新了规则');
    return { ok: true };
  }

  refreshStatus() {
    if (this.status === 'playing') return;
    if (this.status === 'finished') return;
    const seated = [...this.players.values()].filter((p) => p.color);
    const bothReady = this.players.size === 2 && seated.length === 2 && kept(this.players);
    this.status = bothReady ? 'ready' : 'waiting';
  }

  canStart() {
    if (this.status !== 'ready') return { error: '双方未全部准备' };
    if (this.players.size !== 2) return { error: '需要两名玩家' };
    const p = [...this.players.values()];
    if (!p.every((x) => x.color && x.ready)) return { error: '双方未全部准备' };
    if (p[0].color === p[1].color) return { error: '颜色重复，请重新选边' };
    return { ok: true };
  }

  startGame(now) {
    const check = this.canStart();
    if (check.error) return check;
    this.game = new Game(this.rules, now);
    this.status = 'playing';
    this.pendingUndo = null;
    this.pendingDraw = null;
    this.rematchVotes.clear();
    this.touch('对局开始');
    return { ok: true };
  }

  touch(eventText) {
    this.updatedAt = Date.now();
    this.version += 1;
    if (eventText) this.lastEvent = { text: eventText, at: Date.now() };
  }

  /* ---------------- 对局操作 ---------------- */

  act(playerId, fn) {
    const p = this.players.get(playerId);
    if (!p) return { error: '你不在座位上', code: 'not-player' };
    if (!this.game || this.status !== 'playing') return { error: '当前没有进行中的对局', code: 'not-playing' };
    return fn(p, this.game);
  }

  move(playerId, x, y) {
    return this.act(playerId, (p, game) => {
      if (!p.color) return { error: '你还没有分配到颜色' };
      const res = game.applyMove(p.color, Number(x), Number(y), Date.now());
      if (!res.ok) return { error: res.message, code: res.code, forbidden: res.forbidden };
      this.pendingUndo = null;
      this.pendingDraw = null;
      if (game.status === 'finished') this.onGameEnd(p.color, game.result);
      else this.touch();
      return { ok: true, move: res.move };
    });
  }

  onGameEnd(winnerColor, result) {
    this.status = 'finished';
    const winnerPlayer = winnerColor ? this.playerByColor(winnerColor) : null;
    if (winnerPlayer) this.series.set(winnerPlayer.id, (this.series.get(winnerPlayer.id) || 0) + 1);
    this.rematchVotes.clear();
    this.touch(
      result.winner === 0
        ? `对局结束：平局（${result.reasonText}）`
        : `对局结束：${winnerColor === BLACK ? '黑棋' : '白棋'}胜（${result.reasonText}）`
    );
  }

  requestUndo(playerId) {
    return this.act(playerId, (p, game) => {
      if (!this.rules.allowUndo) return { error: '本局未开启悔棋' };
      if (game.moves.length === 0) return { error: '还没有落子可撤销' };
      if (this.pendingUndo) return { error: '已有待处理的悔棋申请' };
      this.pendingUndo = { by: p.id, color: p.color, name: p.name, at: Date.now() };
      this.touch(`${p.name} 请求悔棋`);
      return { ok: true };
    });
  }

  respondUndo(playerId, accept) {
    const p = this.players.get(playerId);
    if (!p) return { error: '你不在座位上' };
    if (!this.pendingUndo) return { error: '没有待处理的悔棋申请' };
    if (this.pendingUndo.by === playerId) return { error: '不能回应自己的申请' };
    const req = this.pendingUndo;
    this.pendingUndo = null;
    if (!accept) {
      this.touch(`${p.name} 拒绝悔棋`);
      return { ok: true, accepted: false };
    }
    const res = this.game.undoFor(req.color, Date.now());
    if (!res.ok) return { error: res.message };
    this.touch(`${p.name} 同意悔棋`);
    return { ok: true, accepted: true };
  }

  requestDraw(playerId) {
    return this.act(playerId, (p, game) => {
      if (!this.rules.allowDraw) return { error: '本局未开启和棋申请' };
      if (this.pendingDraw) return { error: '已有待处理的和棋申请' };
      this.pendingDraw = { by: p.id, color: p.color, name: p.name, at: Date.now() };
      this.touch(`${p.name} 请求和棋`);
      return { ok: true };
    });
  }

  respondDraw(playerId, accept) {
    const p = this.players.get(playerId);
    if (!p) return { error: '你不在座位上' };
    if (!this.pendingDraw) return { error: '没有待处理的和棋申请' };
    if (this.pendingDraw.by === playerId) return { error: '不能回应自己的申请' };
    this.pendingDraw = null;
    if (!accept) {
      this.touch(`${p.name} 拒绝和棋`);
      return { ok: true, accepted: false };
    }
    const result = this.game.agreeDraw(Date.now());
    if (result) this.onGameEnd(null, result);
    return { ok: true, accepted: true };
  }

  resign(playerId) {
    return this.act(playerId, (p, game) => {
      const result = game.resign(p.color, Date.now());
      if (!result) return { error: '对局已结束' };
      this.onGameEnd(opposite(p.color), result);
      return { ok: true };
    });
  }

  requestRematch(playerId, now) {
    const p = this.players.get(playerId);
    if (!p) return { error: '你不在座位上' };
    if (this.status !== 'finished') return { error: '对局尚未结束' };
    this.rematchVotes.add(playerId);
    if (this.rematchVotes.size >= 2 && this.players.size === 2) {
      this.rematch(now);
      return { ok: true, started: true };
    }
    this.touch(`${p.name} 请求再来一局`);
    return { ok: true, waiting: true };
  }

  rematch(now) {
    // 交换黑白，保持公平
    for (const p of this.players.values()) p.color = opposite(p.color);
    for (const p of this.players.values()) p.ready = true;
    this.game = new Game(this.rules, now);
    this.status = 'playing';
    this.pendingUndo = null;
    this.pendingDraw = null;
    this.rematchVotes.clear();
    this.touch('再来一局，双方交换黑白');
  }

  /* ---------------- 观战与连接 ---------------- */

  addSpectator({ name }) {
    if (!this.rules.allowSpectators) return { error: '本房间未开启观战' };
    if (this.spectators.size >= MAX_SPECTATORS) return { error: '观战人数已满' };
    const id = newId();
    const spectator = { id, name: cleanName(name) || '观众', socket: null, token: newToken(), connected: true };
    this.spectators.set(id, spectator);
    return { spectator };
  }

  removeSpectator(id) {
    const s = this.spectators.get(id);
    if (!s) return null;
    this.spectators.delete(id);
    return s;
  }

  markDisconnected(playerId) {
    const p = this.players.get(playerId);
    if (p) {
      p.connected = false;
      p.socket = null;
      p.disconnectedAt = Date.now();
      this.touch();
      return;
    }
    const s = this.spectators.get(playerId);
    if (s) {
      s.connected = false;
      this.spectators.delete(playerId);
    }
  }

  seatsSummary() {
    return [BLACK, WHITE].map((color) => {
      const p = this.playerByColor(color);
      return p
        ? { id: p.id, name: p.name, connected: p.connected, ready: p.ready, isHost: p.id === this.hostId }
        : null;
    });
  }

  snapshot(viewerId, viewerRole, now) {
    const self = this.players.get(viewerId) || this.spectators.get(viewerId) || null;
    const seats = { black: null, white: null };
    for (const color of [BLACK, WHITE]) {
      const p = this.playerByColor(color);
      if (!p) continue;
      seats[color === BLACK ? 'black' : 'white'] = {
        id: p.id,
        name: p.name,
        connected: p.connected,
        ready: p.ready,
        isHost: p.id === this.hostId,
        wins: this.series.get(p.id) || 0,
      };
    }
    return {
      version: this.version,
      id: this.id,
      status: this.status,
      now,
      createdAt: this.createdAt,
      hostId: this.hostId,
      rules: this.rules,
      hasPassword: Boolean(this.passwordHash),
      spectatorCount: this.spectators.size,
      allowSpectators: this.rules.allowSpectators,
      seats,
      you: {
        id: viewerId,
        role: viewerRole,
        name: self ? self.name : '',
        color: self && this.players.has(viewerId) ? self.color : null,
        ready: self && self.ready ? true : false,
        isHost: viewerId === this.hostId,
      },
      game: this.game ? this.game.serialize(now) : null,
      pending: {
        undo: this.pendingUndo
          ? { by: this.pendingUndo.by, color: this.pendingUndo.color, name: this.pendingUndo.name, at: this.pendingUndo.at }
          : null,
        draw: this.pendingDraw
          ? { by: this.pendingDraw.by, color: this.pendingDraw.color, name: this.pendingDraw.name, at: this.pendingDraw.at }
          : null,
      },
      rematch: {
        black: this.playerByColor(BLACK) ? this.rematchVotes.has(this.playerByColor(BLACK).id) : false,
        white: this.playerByColor(WHITE) ? this.rematchVotes.has(this.playerByColor(WHITE).id) : false,
      },
      series: {
        black: this.playerByColor(BLACK) ? this.series.get(this.playerByColor(BLACK).id) || 0 : 0,
        white: this.playerByColor(WHITE) ? this.series.get(this.playerByColor(WHITE).id) || 0 : 0,
      },
      lastEvent: this.lastEvent,
    };
  }

  /* ---------------- 定时维护 ---------------- */

  tick(now) {
    let changed = false;
    if (this.pendingUndo && now - this.pendingUndo.at > REQUEST_TTL_MS) {
      this.pendingUndo = null;
      this.touch('悔棋申请已过期');
      changed = true;
    }
    if (this.pendingDraw && now - this.pendingDraw.at > REQUEST_TTL_MS) {
      this.pendingDraw = null;
      this.touch('和棋申请已过期');
      changed = true;
    }
    if (this.status === 'playing' && this.game) {
      const result = this.game.checkTimeout(now);
      if (result) {
        this.onGameEnd(result.winner ? result.winner : null, result);
        changed = true;
      } else {
        // 掉线超时判负
        for (const p of this.players.values()) {
          if (!p.connected && p.disconnectedAt && now - p.disconnectedAt > DISCONNECT_FORFEIT_MS) {
            const winnerColor = opposite(p.color);
            this.game.finish(winnerColor, 'disconnect', now, { loser: p.color });
            this.onGameEnd(winnerColor, this.game.result);
            changed = true;
            break;
          }
        }
      }
    }
    // 等待阶段：断线超过 90 秒释放座位（刷新页面 90 秒内可恢复）
    if (this.status === 'waiting' || this.status === 'ready') {
      for (const p of [...this.players.values()]) {
        if (!p.connected && p.disconnectedAt && now - p.disconnectedAt > WAITING_RELEASE_MS) {
          this.players.delete(p.id);
          this.series.delete(p.id);
          changed = true;
          if (this.hostId === p.id) {
            const rest = [...this.players.values()][0];
            if (rest) this.hostId = rest.id;
          }
          if (this.players.size === 0) {
            this.status = 'closed';
          }
          this.refreshStatus();
          this.touch(`${p.name} 离开房间（断线超时）`);
        }
      }
    }
    return changed;
  }

  isExpired(now) {
    const anyConnected = [...this.players.values()].some((p) => p.connected);
    if (!anyConnected && now - this.updatedAt > EMPTY_ROOM_TTL_MS) return true;
    if (this.status === 'finished' && now - this.updatedAt > FINISHED_TTL_MS) return true;
    if ((this.status === 'waiting' || this.status === 'ready') && now - this.updatedAt > WAITING_TTL_MS) return true;
    return false;
  }
}

function kept(players) {
  const arr = [...players.values()];
  return arr.length === 2 && arr.every((p) => p.ready && p.color);
}

export class RoomManager {
  constructor() {
    this.rooms = new Map();
    this.tokens = new Map(); // token -> { roomId, playerId, role }
  }

  createRoom({ rules, password, hostName, hostColor, roomId }) {
    if (this.rooms.size >= MAX_ROOMS) return { error: '服务器房间数已达上限，请稍后再试' };
    let id = roomId || randomCode(6);
    let guard = 0;
    while (this.rooms.has(id) && guard++ < 50) id = randomCode(6);
    if (this.rooms.has(id)) return { error: '房间号生成失败，请重试' };
    const now = Date.now();
    const room = new Room({
      id,
      rules: normalizeRules(rules),
      passwordHash: password ? hashPassword(password) : null,
      now,
    });
    const { player } = room.addPlayer({ name: hostName, host: true, color: hostColor });
    room.touch('房间已创建');
    this.rooms.set(id, room);
    this.tokens.set(player.token, { roomId: id, playerId: player.id, role: 'player' });
    return { room, player };
  }

  getRoom(id) {
    return this.rooms.get(String(id || '').toUpperCase()) || null;
  }

  verify(room, password) {
    if (!room.passwordHash) return true;
    return verifyPassword(password, room.passwordHash);
  }

  joinRoom(room, { name, password, color }) {
    if (!room) return { error: '房间不存在或已过期' };
    if (!this.verify(room, password)) return { error: '房间密码错误', code: 'bad-password' };
    if (room.players.size >= 2) return { error: '房间已满员', code: 'room-full' };
    if (room.status === 'playing') return { error: '对局已开始，你可以观战', code: 'playing' };
    if (room.status === 'finished') return { error: '本房间对局已结束，请创建新房间', code: 'finished' };
    const { player, error } = room.addPlayer({ name });
    if (error) return { error, code: 'room-full' };
    // 先到先选模式下允许加入时直接指定空位颜色
    if (color && room.rules.colorMode === 'firstcome') {
      room.chooseColor(player.id, color === WHITE ? WHITE : BLACK);
    }
    room.refreshStatus();
    room.touch(`${player.name} 加入了房间`);
    this.tokens.set(player.token, { roomId: room.id, playerId: player.id, role: 'player' });
    return { player };
  }

  joinAsSpectator(room, { name }) {
    if (!room) return { error: '房间不存在或已过期' };
    const { spectator, error } = room.addSpectator({ name });
    if (error) return { error };
    this.tokens.set(spectator.token, { roomId: room.id, playerId: spectator.id, role: 'spectator' });
    return { spectator };
  }

  resume({ token }) {
    const info = this.tokens.get(String(token || ''));
    if (!info) return { error: '会话已过期，请重新加入房间' };
    const room = this.rooms.get(info.roomId);
    if (!room) {
      this.tokens.delete(token);
      return { error: '房间已关闭' };
    }
    const member = info.role === 'player' ? room.players.get(info.playerId) : room.spectators.get(info.playerId);
    if (!member) return { error: '座位已释放，请重新加入' };
    member.connected = true;
    member.disconnectedAt = 0;
    return { room, member, role: info.role };
  }

  sweep(now) {
    for (const [id, room] of this.rooms) {
      if (!room.isExpired(now)) continue;
      room.status = 'closed';
      const notice = JSON.stringify({ t: 'room-closed', message: '房间已过期或对局数据已清理，请重新创建房间' });
      for (const p of room.players.values()) {
        this.tokens.delete(p.token);
        if (p.socket && p.socket.readyState === 1) {
          try {
            p.socket.send(notice);
          } catch {
            /* ignore */
          }
        }
      }
      for (const s of room.spectators.values()) {
        this.tokens.delete(s.token);
        if (s.socket && s.socket.readyState === 1) {
          try {
            s.socket.send(notice);
          } catch {
            /* ignore */
          }
        }
      }
      this.rooms.delete(id);
    }
  }

  stats() {
    let playing = 0;
    let waiting = 0;
    for (const room of this.rooms.values()) {
      if (room.status === 'playing') playing++;
      if (room.status === 'waiting' || room.status === 'ready') waiting++;
    }
    return { rooms: this.rooms.size, playing, waiting };
  }
}
