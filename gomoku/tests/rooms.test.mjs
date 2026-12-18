import assert from 'node:assert/strict';
import { RoomManager } from '../server/rooms.js';
import { Game } from '../server/game.js';
import { normalizeRules, BLACK, WHITE, idx, createBoard } from '../shared/rules.js';

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push(`✔ ${name}`);
  } catch (err) {
    results.push(`✘ ${name}\n   ${err.message}`);
    process.exitCode = 1;
  }
}

/* ---------------- 房间与落子校验 ---------------- */

test('创建房间 + 加入 + 准备 + 开局', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({
    rules: { boardSize: 13, forbidden: false },
    hostName: '房主',
    hostColor: BLACK,
  });
  assert.equal(room.status, 'waiting');
  const guestRes = mgr.joinRoom(room, { name: '客人' });
  assert.ok(guestRes.player);
  assert.equal(room.players.size, 2);
  assert.equal(room.playerByColor(WHITE).name, '客人');

  // 未准备不能手动开局
  assert.ok(room.startGame(Date.now()).error);
  room.setReady(host.id, true);
  assert.ok(room.startGame(Date.now()).error);
  // 双方准备后自动开局
  const readyRes = room.setReady(guestRes.player.id, true);
  assert.ok(readyRes.started);
  assert.equal(room.status, 'playing');
});

test('房主可改规则，非房主不行，开局后锁定', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  assert.ok(room.updateRules(guest.id, { boardSize: 19 }).error);
  assert.ok(room.updateRules(host.id, { boardSize: 19, totalTime: 300 }).ok);
  assert.equal(room.rules.boardSize, 19);
  assert.equal(room.rules.totalTime, 300);
  room.setReady(host.id, true);
  room.setReady(guest.id, true);
  assert.equal(room.status, 'playing');
  assert.ok(room.updateRules(host.id, { boardSize: 9 }).error);
});

test('房间满员第三人不允许加入', () => {
  const mgr = new RoomManager();
  const { room } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK });
  mgr.joinRoom(room, { name: 'B' });
  const third = mgr.joinRoom(room, { name: 'C' });
  assert.ok(third.error);
  assert.equal(third.code, 'room-full');
});

test('房间密码错误拒绝加入', () => {
  const mgr = new RoomManager();
  const { room } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK, password: 'secret' });
  const bad = mgr.joinRoom(room, { name: 'B', password: 'wrong' });
  assert.equal(bad.code, 'bad-password');
  const ok = mgr.joinRoom(room, { name: 'B', password: 'secret' });
  assert.ok(ok.player);
});

test('落子合法性：轮次、空位、越界', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  room.setReady(host.id, true);
  room.setReady(guest.id, true);
  room.startGame(Date.now());

  assert.equal(room.move(guest.id, 7, 7).code, 'not-your-turn');
  assert.ok(room.move(host.id, 7, 7).ok);
  assert.equal(room.move(guest.id, 7, 7).code, 'occupied');
  assert.equal(room.move(guest.id, 99, 99).code, 'out-of-range');
  assert.ok(room.move(guest.id, 8, 8).ok);
  // 重复落子（轮次不对）
  assert.equal(room.move(host.id, 8, 8).code, 'occupied');
  assert.ok(room.move(host.id, 9, 9).ok);
});

test('五连判胜并累计比分', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  room.setReady(host.id, true);
  room.setReady(guest.id, true);
  room.startGame(Date.now());
  // 黑：(0..4, 0)；白在另一行
  for (let i = 0; i < 4; i++) {
    room.move(host.id, i, 0);
    room.move(guest.id, i, 5);
  }
  const res = room.move(host.id, 4, 0);
  assert.ok(res.ok);
  assert.equal(room.status, 'finished');
  assert.equal(room.game.result.winner, BLACK);
  assert.equal(room.game.result.reason, 'five');
  assert.equal(room.series.get(host.id), 1);
  // 结束后不能再落子
  assert.ok(room.move(guest.id, 10, 10).error);
});

test('悔棋需对手同意，撤销到请求方回合', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: { allowUndo: true }, hostName: 'A', hostColor: BLACK });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  room.setReady(host.id, true);
  room.setReady(guest.id, true);
  room.startGame(Date.now());
  room.move(host.id, 7, 7);
  room.move(guest.id, 8, 8);

  assert.ok(room.requestUndo(host.id).ok);
  assert.equal(room.pendingUndo.by, host.id);
  assert.ok(room.respondUndo(guest.id, true).accepted);
  assert.equal(room.game.moves.length, 0);
  assert.equal(room.game.turn, BLACK);
  assert.equal(room.status, 'playing');

  // 拒绝悔棋不改变棋盘
  room.move(host.id, 7, 7);
  room.move(guest.id, 8, 8);
  room.requestUndo(host.id);
  assert.ok(room.respondUndo(guest.id, false).ok);
  assert.equal(room.game.moves.length, 2);
});

test('禁手规则：黑棋双三被判禁手', () => {
  const game = new Game(normalizeRules({ forbidden: true, winRule: 'exact5' }), Date.now());
  const b = game.board;
  const size = game.size;
  for (const [x, y] of [[6, 7], [5, 7], [7, 6], [7, 5]]) b[idx(size, x, y)] = BLACK;
  const res = game.applyMove(BLACK, 7, 7, Date.now());
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.match(res.message, /三三/);
});

test('禁手规则：长连判负（禁手）而不是获胜', () => {
  const game = new Game(normalizeRules({ forbidden: true }), Date.now());
  const b = game.board;
  for (const [x, y] of [[3, 5], [4, 5], [5, 5], [6, 5], [7, 5]]) b[idx(15, x, y)] = BLACK;
  const res = game.applyMove(BLACK, 8, 5, Date.now());
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.match(res.message, /长连/);
});

test('自由规则下长连算胜', () => {
  const game = new Game(normalizeRules({ forbidden: false }), Date.now());
  for (const [x, y] of [[3, 5], [4, 5], [5, 5], [6, 5], [7, 5]]) game.board[idx(15, x, y)] = BLACK;
  const res = game.applyMove(BLACK, 8, 5, Date.now());
  assert.ok(res.ok);
  assert.equal(game.result.winner, BLACK);
});

test('超时判负', () => {
  const game = new Game(normalizeRules({ totalTime: 1 }), Date.now() - 1500);
  const result = game.checkTimeout(Date.now());
  assert.ok(result);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.winner, WHITE);
});

test('和棋申请需对方同意', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: { allowDraw: true }, hostName: 'A', hostColor: BLACK });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  room.setReady(host.id, true);
  room.setReady(guest.id, true);
  room.startGame(Date.now());
  room.move(host.id, 7, 7);
  room.requestDraw(host.id);
  assert.ok(room.pendingDraw);
  const res = room.respondDraw(guest.id, true);
  assert.ok(res.accepted);
  assert.equal(room.status, 'finished');
  assert.equal(room.game.result.winner, 0);
});

test('再来一局交换黑白', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  room.setReady(host.id, true);
  room.setReady(guest.id, true);
  room.startGame(Date.now());
  room.resign(host.id);
  assert.equal(room.status, 'finished');
  assert.equal(room.game.result.winner, WHITE);
  room.requestRematch(host.id, Date.now());
  assert.equal(room.status, 'finished');
  room.requestRematch(guest.id, Date.now());
  assert.equal(room.status, 'playing');
  assert.equal(room.playerByColor(WHITE).id, host.id);
  assert.equal(room.game.moves.length, 0);
});

test('先到先选与随机选边', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: { colorMode: 'firstcome' }, hostName: 'A' });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  assert.equal(host.color, null);
  assert.ok(room.chooseColor(host.id, WHITE).ok);
  assert.equal(guest.color, BLACK); // 对手自动获得另一色
  assert.equal(room.chooseColor(host.id, BLACK).error !== undefined, true);

  const mgr2 = new RoomManager();
  const r2 = mgr2.createRoom({ rules: { colorMode: 'random' }, hostName: 'C' });
  const g2 = mgr2.joinRoom(r2.room, { name: 'D' }).player;
  const colors = [r2.player.color, g2.color].sort();
  assert.deepEqual(colors, [BLACK, WHITE]);
});

test('规则清洗：非法参数被拒绝/回退', () => {
  const r = normalizeRules({ boardSize: 1000, totalTime: -5, perMove: 9999, winRule: 'exact5', forbidden: false });
  assert.equal(r.boardSize, 15);
  assert.equal(r.totalTime, 0);
  assert.equal(r.perMove, 0);
  assert.equal(r.forbidden, false);
  assert.equal(r.winRule, 'free');
});

test('房间过期清理', () => {
  const mgr = new RoomManager();
  const { room } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK });
  const now = Date.now();
  assert.equal(room.isExpired(now), false);
  assert.equal(room.isExpired(now + 31 * 60_000), true);
  room.updatedAt = now;
  mgr.sweep(now + 31 * 60_000);
  assert.equal(mgr.rooms.size, 0);
  assert.equal(mgr.getRoom(room.id), null);
});

test('掉线超过阈值判负', () => {
  const mgr = new RoomManager();
  const { room, player: host } = mgr.createRoom({ rules: {}, hostName: 'A', hostColor: BLACK });
  const guest = mgr.joinRoom(room, { name: 'B' }).player;
  room.setReady(host.id, true);
  room.setReady(guest.id, true);
  room.startGame(Date.now());
  room.move(host.id, 7, 7);
  room.markDisconnected(guest.id);
  const now = Date.now() + 121_000;
  const changed = room.tick(now);
  assert.equal(changed, true);
  assert.equal(room.status, 'finished');
  assert.equal(room.game.result.reason, 'disconnect');
  assert.equal(room.game.result.winner, BLACK);
});

console.log(results.join('\n'));
if (process.exitCode) {
  console.error('\n存在失败用例');
  process.exit(1);
}
console.log('\n全部通过');
