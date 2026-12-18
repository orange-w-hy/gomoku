/** 端到端联机测试：两个真实 WebSocket 客户端跑完创建/加入/准备/开局/落子/结算/重连/禁手/观战/超时 */
import WebSocket from 'ws';

const URL = process.env.WS_URL || 'ws://127.0.0.1:8787/ws';
let failures = 0;
const log = (...a) => console.log('·', ...a);
function check(cond, label) {
  if (cond) console.log('✔', label);
  else {
    failures++;
    console.log('✘', label);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(tag) {
    this.tag = tag;
    this.msgs = [];
    this.waiters = [];
    this.ws = null;
    this.token = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(URL);
      this.ws = ws;
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        this.msgs.push(msg);
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const w = this.waiters[i];
          if (w.pred(msg)) {
            this.waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      });
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  wait(pred, timeout = 8000) {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`[${this.tag}] 等待消息超时`));
      }, timeout);
      this.waiters.push(w);
    });
  }
  waitSnap(pred, timeout = 8000, afterVersion = 0) {
    return this.wait(
      (m) => m.t === 'snapshot' && (m.snapshot.version || 0) > afterVersion && pred(m.snapshot),
      timeout
    );
  }
  snaps() {
    return this.msgs.filter((m) => m.t === 'snapshot').map((m) => m.snapshot);
  }
  lastSnap() {
    const all = this.snaps();
    return all[all.length - 1] || null;
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

const clients = [];
async function client(tag) {
  const c = new Client(tag);
  await c.connect();
  await c.wait((m) => m.t === 'hello');
  clients.push(c);
  return c;
}

async function main() {
  const A = await client('A');
  const B = await client('B');
  log('两个客户端已连接', URL);

  // ---------- 创建房间 ----------
  A.send({
    t: 'create',
    name: '房主甲',
    rules: { boardSize: 15, forbidden: false, allowSpectators: true, totalTime: 600, increment: 5, colorMode: 'host' },
    color: 1,
  });
  const joinedA = await A.wait((m) => m.t === 'joined');
  const roomId = joinedA.roomId;
  A.token = joinedA.token;
  check(!!roomId, `创建房间成功，房间号 ${roomId}`);
  check(joinedA.snapshot.seats.black?.name === '房主甲', '房主自动坐黑位');

  // ---------- 加入与满员 ----------
  B.send({ t: 'join', roomId, name: '对手乙' });
  const joinedB = await B.wait((m) => m.t === 'joined');
  B.token = joinedB.token;
  check(joinedB.snapshot.seats.white?.name === '对手乙', '第二名玩家加入白位');
  check(joinedB.snapshot.you.color === 2, '加入者颜色为白棋');

  const C = await client('C');
  C.send({ t: 'join', roomId, name: '第三人' });
  const fullErr = await C.wait((m) => m.t === 'error');
  check(fullErr.code === 'room-full', `满员拒绝第三人：${fullErr.message}`);

  // ---------- 准备与开局 ----------
  A.send({ t: 'start' });
  const startErr = await A.wait((m) => m.t === 'error' && m.code === 'start-failed');
  check(Boolean(startErr), `未准备时开局被拒：${startErr.message}`);

  B.send({ t: 'ready', ready: true });
  A.send({ t: 'ready', ready: true });
  await A.waitSnap((s) => s.status === 'playing');
  check(true, '双方准备后自动开局（无需房主手动开始）');
  check((A.lastSnap() || {}).game?.turn === 1, '黑棋先手');

  // ---------- 非法落子 ----------
  B.send({ t: 'move', x: 0, y: 0 });
  const turnErr = await B.wait((m) => m.t === 'error' && m.code === 'not-your-turn');
  check(Boolean(turnErr), `轮次校验生效：${turnErr.message}`);

  // ---------- 正常对弈 ----------
  const seq = [
    [1, 1, 7],
    [2, 0, 7],
    [1, 1, 8],
    [2, 0, 8],
    [1, 1, 9],
    [2, 0, 9],
    [1, 1, 10],
    [2, 0, 10],
  ];
  let n = 0;
  for (const [who, x, y] of seq) {
    (who === 1 ? A : B).send({ t: 'move', x, y });
    n += 1;
    await A.waitSnap((s) => s.game && s.game.moves.length === n);
  }
  check(true, '双方落子逐手同步（8 手）');

  A.send({ t: 'move', x: 1, y: 7 });
  const dupErr = await A.wait((m) => m.t === 'error' && m.code === 'occupied');
  check(Boolean(dupErr), `重复落子被拒：${dupErr.message}`);

  A.send({ t: 'move', x: 1, y: 11 });
  const endSnapMsg = await B.waitSnap((s) => s.status === 'finished');
  const endSnap = endSnapMsg.snapshot;
  check(endSnap.status === 'finished', '黑棋五连后对局结束');
  check(endSnap.game.result?.winner === 1, '结算获胜方为黑棋');
  check(endSnap.game.result?.reason === 'five', `结束原因：${endSnap.game.result?.reasonText}`);
  check(endSnap.game.result?.moves === 9, `落子记录手数：${endSnap.game.result?.moves}`);
  check(endSnap.series.black === 1, '比分：黑棋 1 分');

  B.send({ t: 'move', x: 5, y: 5 });
  const overErr = await B.wait((m) => m.t === 'error' && m.code === 'not-playing');
  check(Boolean(overErr), '对局结束后落子被拒绝');

  // ---------- 断线重连 ----------
  const tokenA = A.token;
  A.close();
  await sleep(400);
  const A2 = await client('A2');
  A2.send({ t: 'resume', token: tokenA });
  const resumed = await A2.wait((m) => m.t === 'joined');
  check(resumed.roomId === roomId, '断线重连回到原房间');
  check(resumed.snapshot.game.board.filter(Boolean).length === 9, '重连后棋盘状态完整恢复');
  check(resumed.snapshot.game.result?.winner === 1, '重连后仍能看到结算结果');

  // ---------- 再来一局 ----------
  const baseVersion = B.lastSnap()?.version || 0;
  A2.send({ t: 'rematch' });
  B.send({ t: 'rematch' });
  const rematchMsg = await B.waitSnap(
    (s) => s.status === 'playing' && Boolean(s.game) && s.game.moves.length === 0,
    8000,
    baseVersion
  );
  const rematchSnap = rematchMsg.snapshot;
  check(true, '双方同意后开新局，棋盘清空');
  check(rematchSnap.seats.black.name === '对手乙', '新局双方交换黑白');

  // ---------- 悔棋流程 ----------
  const blackClient = B;
  const whiteClient = A2;
  blackClient.send({ t: 'move', x: 6, y: 7 });
  await A2.waitSnap((s) => Boolean(s.game) && s.game.moves.length === 1);
  whiteClient.send({ t: 'move', x: 6, y: 8 });
  await A2.waitSnap((s) => Boolean(s.game) && s.game.moves.length === 2);
  blackClient.send({ t: 'undoRequest' });
  await A2.waitSnap((s) => Boolean(s.pending.undo));
  check(true, '悔棋申请已同步给双方');
  whiteClient.send({ t: 'undoRespond', accept: true });
  await B.waitSnap((s) => Boolean(s.game) && s.game.moves.length === 0);
  check(true, '同意悔棋后撤销两次落子，回到 0 手');

  // ---------- 房主改规则 ----------
  const K = await client('K');
  const L = await client('L');
  K.send({ t: 'create', name: '规则房主', rules: { boardSize: 15, colorMode: 'host' }, color: 1 });
  const kJoin = await K.wait((m) => m.t === 'joined');
  L.send({ t: 'join', roomId: kJoin.roomId, name: '规则客人' });
  await L.wait((m) => m.t === 'joined');
  L.send({ t: 'updateRules', rules: { boardSize: 19 } });
  const ruleErr = await L.wait((m) => m.t === 'error' && m.code === 'rules-failed');
  check(Boolean(ruleErr), `非房主不能改规则：${ruleErr.message}`);
  K.send({ t: 'updateRules', rules: { boardSize: 19, forbidden: true } });
  await L.waitSnap((s) => s.rules.boardSize === 19 && s.rules.forbidden === true);
  check(true, '房主改规则后双方同步');

  // ---------- 对局中离开 = 认输 ----------
  const D = await client('D');
  const E = await client('E');
  D.send({ t: 'create', name: '计时1', rules: { totalTime: 60, colorMode: 'host' }, color: 1 });
  const dJoin = await D.wait((m) => m.t === 'joined');
  E.send({ t: 'join', roomId: dJoin.roomId, name: '计时2' });
  await E.wait((m) => m.t === 'joined');
  D.send({ t: 'ready', ready: true });
  E.send({ t: 'ready', ready: true });
  await E.waitSnap((s) => s.status === 'playing');
  check(true, '计时房间自动开局成功');
  D.send({ t: 'leave' });
  await E.waitSnap((s) => s.status === 'finished');
  check(E.lastSnap().game.result?.reason === 'resign', '对局中退出按认输处理');

  // ---------- 超时判负 ----------
  const F = await client('F');
  const G = await client('G');
  F.send({ t: 'create', name: '超时1', rules: { totalTime: 1, colorMode: 'host' }, color: 1 });
  const fJoin = await F.wait((m) => m.t === 'joined');
  G.send({ t: 'join', roomId: fJoin.roomId, name: '超时2' });
  await G.wait((m) => m.t === 'joined');
  F.send({ t: 'ready', ready: true });
  G.send({ t: 'ready', ready: true });
  await G.waitSnap((s) => s.status === 'playing');
  const timeoutMsg = await G.waitSnap((s) => s.status === 'finished', 8000);
  const timeoutSnap = timeoutMsg.snapshot;
  check(timeoutSnap.game.result?.reason === 'timeout', `超时判负原因：${timeoutSnap.game.result?.reasonText}`);
  check(timeoutSnap.game.result?.winner === 2, '黑棋超时，白棋获胜');

  // ---------- 禁手与伪造数据 ----------
  const H = await client('H');
  const I = await client('I');
  H.send({ t: 'create', name: '禁手1', rules: { forbidden: true, colorMode: 'host' }, color: 1 });
  const hJoin = await H.wait((m) => m.t === 'joined');
  I.send({ t: 'join', roomId: hJoin.roomId, name: '禁手2' });
  await I.wait((m) => m.t === 'joined');
  H.send({ t: 'ready', ready: true });
  I.send({ t: 'ready', ready: true });
  await I.waitSnap((s) => s.status === 'playing');
  const setup = [
    [H, 0, 10],
    [I, 14, 0],
    [H, 6, 7],
    [I, 13, 2],
    [H, 5, 7],
    [I, 14, 4],
    [H, 7, 6],
    [I, 13, 6],
    [H, 7, 5],
    [I, 14, 8],
  ];
  let m = 0;
  for (const [who, x, y] of setup) {
    who.send({ t: 'move', x, y });
    m += 1;
    await H.waitSnap((s) => s.game && s.game.moves.length === m);
  }
  H.send({ t: 'move', x: 7, y: 7 });
  const forbidErr = await H.wait((msg) => msg.t === 'error' && msg.code === 'forbidden');
  check(Boolean(forbidErr), `服务端拒绝禁手落子：${forbidErr.message}`);

  H.send({ t: 'move', x: 7.5, y: 7 });
  const coordErr = await H.wait((msg) => msg.t === 'error' && msg.code === 'out-of-range');
  check(Boolean(coordErr), `服务端拒绝非法坐标：${coordErr.message}`);
  H.send({ t: 'move', x: 'abc', y: 'def' });
  const coordErr2 = await H.wait((msg) => msg.t === 'error' && msg.code === 'out-of-range' && msg !== coordErr);
  check(Boolean(coordErr2), '服务端拒绝非数字坐标');

  // ---------- 观战 ----------
  const J = await client('J');
  J.send({ t: 'spectate', roomId: hJoin.roomId, name: '观众' });
  const jJoin = await J.wait((m) => m.t === 'joined');
  check(jJoin.role === 'spectator', '第三人以观战身份进入');
  J.send({ t: 'move', x: 3, y: 3 });
  const specErr = await J.wait((msg) => msg.t === 'error' && msg.code === 'not-player');
  check(Boolean(specErr), `观战者落子被拒：${specErr.message}`);

  for (const c of clients) c.close();

  console.log(failures ? `\n${failures} 项失败` : '\n联机端到端测试全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('测试异常：', err);
  for (const c of clients) c.close();
  process.exit(1);
});
