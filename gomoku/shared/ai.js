/**
 * 人机对战引擎（纯前端，复用 shared/rules.js 的规则）
 *
 * 设计：候选点只取"已有棋子周围 2 格"，用形状分做排序 + 深度搜索，难度控制搜索深度、
 * 候选宽度、随机扰动和思考时间预算。等级越高越会做双威胁和防守。
 *
 * 说明：这是启发式 AI，不是穷举求解器；禁手模式下黑棋会过滤非法点（递归判定较贵，
 * 只在最终候选上校验，而不是在搜索树内部）。
 */
import { BLACK, WHITE, EMPTY, idx, inBoard, findWin, evaluateBlackMove } from './rules.js';

const DIRS = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

const WIN_SCORE = 10_000_000;

/**
 * 等级设计：所有等级共用同一套"能赢就赢 / 挡五 / 挡双威胁 / 安全过滤"的基础判断，
 * 差异体现在「搜索深度」「候选宽度」和「故意走次优棋的概率 blunder」。
 * 这样高等级一定不比低等级弱（低等级只是更常犯错）。
 */
export const AI_LEVELS = [
  { id: 1, name: '入门', desc: '会下但经常漏防，适合第一次玩', depth: 0, branch: 5, blunder: 0.62, time: 120 },
  { id: 2, name: '简单', desc: '能挡住明显的四，偶尔失误', depth: 0, branch: 6, blunder: 0.34, time: 200 },
  { id: 3, name: '普通', desc: '会算两步，攻防比较均衡', depth: 2, branch: 8, blunder: 0.14, time: 400 },
  { id: 4, name: '困难', desc: '两步搜索 + 更宽的候选，很少失误', depth: 2, branch: 12, blunder: 0.03, time: 700 },
  { id: 5, name: '大师', desc: '四步搜索 + 时间预算，基本不失误', depth: 4, branch: 10, blunder: 0, time: 1300 },
];

export function levelInfo(level) {
  return AI_LEVELS.find((l) => l.id === Number(level)) || AI_LEVELS[2];
}

function other(color) {
  return color === BLACK ? WHITE : BLACK;
}

/** 连子数与两端开放度的形状分（不做断点识别，够用且快） */
function shapeValue(run, open) {
  if (run >= 5) return WIN_SCORE;
  if (run === 4) return open === 2 ? 500_000 : open === 1 ? 60_000 : 0;
  if (run === 3) return open === 2 ? 20_000 : open === 1 ? 2_400 : 0;
  if (run === 2) return open === 2 ? 900 : open === 1 ? 90 : 0;
  if (run === 1) return open === 2 ? 30 : open === 1 ? 6 : 0;
  return 0;
}

/** 落子后各方向形成的威胁：四（能一手成五）与活三（能一手成活四） */
function moveThreats(board, size, x, y, color) {
  const i = idx(size, x, y);
  if (board[i] !== EMPTY) return { fours: 0, openThrees: 0 };
  board[i] = color;
  let fours = 0;
  let openThrees = 0;
  for (const [dx, dy] of DIRS) {
    let run = 1;
    let open = 0;
    for (const sign of [1, -1]) {
      let step = 1;
      while (true) {
        const nx = x + dx * step * sign;
        const ny = y + dy * step * sign;
        if (!inBoard(size, nx, ny) || board[idx(size, nx, ny)] !== color) break;
        run++;
        step++;
      }
      const nx = x + dx * step * sign;
      const ny = y + dy * step * sign;
      if (inBoard(size, nx, ny) && board[idx(size, nx, ny)] === EMPTY) open++;
    }
    if (run === 4 && open >= 1) fours++;
    else if (run === 3 && open === 2) openThrees++;
  }
  board[i] = EMPTY;
  return { fours, openThrees };
}

/** 在 (x,y) 落下 color 后的形状分（不修改棋盘：自己临时放置再还原） */
function pointScore(board, size, x, y, color) {
  const i = idx(size, x, y);
  if (board[i] !== EMPTY) return 0;
  board[i] = color;
  let total = 0;
  for (const [dx, dy] of DIRS) {
    let run = 1;
    let open = 0;
    for (const sign of [1, -1]) {
      let step = 1;
      while (true) {
        const nx = x + dx * step * sign;
        const ny = y + dy * step * sign;
        if (!inBoard(size, nx, ny) || board[idx(size, nx, ny)] !== color) break;
        run++;
        step++;
      }
      const nx = x + dx * step * sign;
      const ny = y + dy * step * sign;
      if (inBoard(size, nx, ny) && board[idx(size, nx, ny)] === EMPTY) open++;
    }
    total += shapeValue(run, open);
  }
  // 轻微偏好中心，避免开局贴边
  const c = (size - 1) / 2;
  total += Math.max(0, 12 - (Math.abs(x - c) + Math.abs(y - c)));
  board[i] = EMPTY;
  return total;
}

/** 候选点：已有棋子周围 radius 格内的空点 */
function candidates(board, size, radius = 2) {
  const seen = new Set();
  const out = [];
  let hasStone = false;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (board[idx(size, x, y)] === EMPTY) continue;
      hasStone = true;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (!inBoard(size, nx, ny)) continue;
          const ni = idx(size, nx, ny);
          if (board[ni] !== EMPTY || seen.has(ni)) continue;
          seen.add(ni);
          out.push([nx, ny]);
        }
      }
    }
  }
  if (!hasStone) return [[Math.floor(size / 2), Math.floor(size / 2)]];
  return out;
}

function rankMoves(board, size, color, limit) {
  const list = candidates(board, size, 2).map(([x, y]) => {
    const attack = pointScore(board, size, x, y, color);
    const defend = pointScore(board, size, x, y, other(color));
    const mine = moveThreats(board, size, x, y, color);
    const theirs = moveThreats(board, size, x, y, other(color));
    // 双威胁（双四/四三/双三）才是赢棋手段，单点堵四只能和棋
    let bonus = 0;
    bonus += mine.fours * 40_000 + mine.openThrees * 3_000;
    if (mine.fours >= 2) bonus += 300_000;
    if (mine.fours >= 1 && mine.openThrees >= 1) bonus += 120_000;
    if (mine.openThrees >= 2) bonus += 40_000;
    // 顺手挡掉对手的双威胁
    bonus += theirs.fours * 20_000 + theirs.openThrees * 1_500;
    return { x, y, attack, defend, value: attack + defend * 0.92 + bonus };
  });
  list.sort((a, b) => b.value - a.value);
  return list.slice(0, limit);
}

/** 静态局面评估：双方所有棋串形状分之差 */
function boardScore(board, size, color) {
  let mine = 0;
  let theirs = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = board[idx(size, x, y)];
      if (c === EMPTY) continue;
      for (const [dx, dy] of DIRS) {
        const px = x - dx;
        const py = y - dy;
        if (inBoard(size, px, py) && board[idx(size, px, py)] === c) continue; // 只在棋串起点统计
        let run = 1;
        while (inBoard(size, x + dx * run, y + dy * run) && board[idx(size, x + dx * run, y + dy * run)] === c) run++;
        let open = 0;
        if (inBoard(size, px, py) && board[idx(size, px, py)] === EMPTY) open++;
        const ex = x + dx * run;
        const ey = y + dy * run;
        if (inBoard(size, ex, ey) && board[idx(size, ex, ey)] === EMPTY) open++;
        const v = shapeValue(run, open);
        if (c === color) mine += v;
        else theirs += v;
      }
    }
  }
  return mine - theirs;
}

function negamax(board, size, side, depth, alpha, beta, deadline, branch) {
  if (depth <= 0 || Date.now() > deadline) return boardScore(board, size, side);
  const moves = rankMoves(board, size, side, depth >= 3 ? Math.max(5, branch - 2) : branch);
  if (!moves.length) return 0;
  let best = -Infinity;
  for (const m of moves) {
    const i = idx(size, m.x, m.y);
    board[i] = side;
    const win = findWin(board, size, m.x, m.y, side, { winRule: 'free' });
    const value = win ? WIN_SCORE - (10 - depth) : -negamax(board, size, other(side), depth - 1, -beta, -alpha, deadline, branch);
    board[i] = EMPTY;
    if (value > best) best = value;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

/**
 * 计算 AI 落子。
 * @param {number[]} board 棋盘数组（不会被修改）
 * @param {number} size 棋盘边长
 * @param {number} color AI 执子颜色
 * @param {{level?:number, rules?:object}} options
 * @returns {{x:number,y:number}|null} 无合法点时返回 null
 */
export function chooseAiMove(board, size, color, options = {}) {
  const cfg = levelInfo(options.level ?? 3);
  const rules = options.rules || {};
  const legal = (x, y) => {
    if (rules.forbidden && color === BLACK) {
      return !evaluateBlackMove(board, size, x, y).forbidden;
    }
    return true;
  };

  const work = board.slice();
  const ranked = rankMoves(work, size, color, 40).filter((m) => legal(m.x, m.y));
  if (!ranked.length) {
    // 全被禁手/占满时兜底：任意合法空点
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (work[idx(size, x, y)] === EMPTY && legal(x, y)) return { x, y };
      }
    }
    return null;
  }

  // 1) 能赢就赢（按实际胜利条件判断）
  for (const m of ranked) {
    work[idx(size, m.x, m.y)] = color;
    const win = findWin(work, size, m.x, m.y, color, rules);
    work[idx(size, m.x, m.y)] = EMPTY;
    if (win) return { x: m.x, y: m.y };
  }

  // 2) 对手下一手能赢就堵（优先堵价值最高的点）
  const opp = other(color);
  for (const m of ranked) {
    work[idx(size, m.x, m.y)] = opp;
    const threat = findWin(work, size, m.x, m.y, opp, rules);
    work[idx(size, m.x, m.y)] = EMPTY;
    if (threat) return { x: m.x, y: m.y };
  }

  // 2.5) 安全过滤：绝不走"对手下一手就能成五"的点（除非自己已赢）
  const safe = ranked.filter((m) => {
    work[idx(size, m.x, m.y)] = color;
    const opponentWins = rankMoves(work, size, opp, 4).some((reply) => {
      work[idx(size, reply.x, reply.y)] = opp;
      const w = findWin(work, size, reply.x, reply.y, opp, rules);
      work[idx(size, reply.x, reply.y)] = EMPTY;
      return Boolean(w);
    });
    work[idx(size, m.x, m.y)] = EMPTY;
    return !opponentWins;
  });
  const pool = safe.length ? safe : ranked;

  // 3) 低难度：直接按一步排序取，带随机扰动
  if (cfg.depth <= 0) {
    if (Math.random() < cfg.blunder && pool.length > 1) {
      // 故意走一手"看着还行但不是最佳"的棋
      const alt = pool[Math.min(pool.length - 1, 1 + Math.floor(Math.random() * Math.min(5, pool.length - 1)))];
      return { x: alt.x, y: alt.y };
    }
    const top = pool.slice(0, Math.max(1, cfg.branch));
    return { x: top[0].x, y: top[0].y };
  }

  // 4) 高难度：negamax + 时间预算
  const deadline = Date.now() + cfg.time;
  let bestMove = pool[0];
  let bestScore = -Infinity;
  const width = Math.min(cfg.branch, pool.length);
  for (let idxMove = 0; idxMove < width; idxMove++) {
    const m = pool[idxMove];
    work[idx(size, m.x, m.y)] = color;
    let score;
    if (findWin(work, size, m.x, m.y, color, rules)) {
      score = WIN_SCORE;
    } else {
      score = -negamax(work, size, opp, cfg.depth - 1, -Infinity, Infinity, deadline, cfg.branch);
    }
    work[idx(size, m.x, m.y)] = EMPTY;
    // 同分时随机一点点，避免每局都一模一样
    // 搜索分只看"局面形状"，容易过度保守；叠回一点进攻/造威胁的倾向
    score += m.value * 0.35;
    score += Math.random() * (cfg.noise * 1000);
    if (score > bestScore) {
      bestScore = score;
      bestMove = m;
    }
    if (Date.now() > deadline) break;
  }
  if (cfg.blunder > 0 && pool.length > 1 && Math.random() < cfg.blunder) {
    const alt = pool[Math.min(pool.length - 1, 1 + Math.floor(Math.random() * Math.min(4, pool.length - 1)))];
    return { x: alt.x, y: alt.y };
  }
  return { x: bestMove.x, y: bestMove.y };
}

/** 估算一手棋的强度，用于界面提示（可选） */
export function hintMove(board, size, color, rules) {
  return chooseAiMove(board, size, color, { level: 4, rules });
}
