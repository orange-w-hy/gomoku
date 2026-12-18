/**
 * 五子棋核心规则（前端本地对局与服务端在线对局共用同一份实现）
 *
 * 规则版本说明：
 *  - 禁手采用 RIF 连珠规则（Renju）中的黑棋禁手：长连、四四、三三。
 *  - 黑棋"恰好五连"判胜，长连（6 子及以上）一律判禁手，不判胜。
 *  - 白棋长连照样判胜（RIF 规则：白棋无禁手）。
 *  - 计算三三 / 四四时，会递归排除"假禁手点"（即：如果形成活四的那个点本身是禁手点，
 *    则该活三不成立）。受递归深度限制，极端复杂棋形可能与人工裁判存在差异。
 */

export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;

export const BOARD_SIZES = [9, 13, 15, 19];
export const DEFAULT_SIZE = 15;

export const WIN_RULES = {
  exact5: {
    id: 'exact5',
    name: '标准五连（禁手模式）',
    desc: '恰好连成五子获胜；黑棋长连判禁手，白棋长连算胜。',
  },
  free: {
    id: 'free',
    name: '自由规则（五子或以上）',
    desc: '横竖斜连成五子或更多即获胜，无禁手。',
  },
};

const DIRS = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

export function createBoard(size) {
  return new Array(size * size).fill(EMPTY);
}

export function idx(size, x, y) {
  return y * size + x;
}

export function inBoard(size, x, y) {
  return x >= 0 && y >= 0 && x < size && y < size;
}

export function getCell(board, size, x, y) {
  if (!inBoard(size, x, y)) return -1;
  return board[idx(size, x, y)];
}

export function stoneCount(board) {
  let n = 0;
  for (const v of board) if (v !== EMPTY) n++;
  return n;
}

export function isBoardFull(board) {
  return board.every((v) => v !== EMPTY);
}

export function colorName(color) {
  return color === BLACK ? '黑棋' : color === WHITE ? '白棋' : '空';
}

/** 从 (x,y) 起沿一个方向取连续同色棋串 */
export function lineRun(board, size, x, y, dx, dy, color) {
  let sx = x;
  let sy = y;
  while (inBoard(size, sx - dx, sy - dy) && getCell(board, size, sx - dx, sy - dy) === color) {
    sx -= dx;
    sy -= dy;
  }
  const cells = [];
  let cx = sx;
  let cy = sy;
  while (inBoard(size, cx, cy) && getCell(board, size, cx, cy) === color) {
    cells.push([cx, cy]);
    cx += dx;
    cy += dy;
  }
  return { cells, start: { x: sx, y: sy } };
}

/**
 * 判断在 (x,y) 落子后是否成五。
 * @returns {{cells:number[][], length:number}|null} 成五的棋串
 */
export function findWin(board, size, x, y, color, cfg = {}) {
  const exactBlack = cfg.forbidden && color === BLACK && (cfg.winRule || 'exact5') === 'exact5';
  for (const [dx, dy] of DIRS) {
    const run = lineRun(board, size, x, y, dx, dy, color);
    const len = run.cells.length;
    const ok = exactBlack ? len === 5 : len >= 5;
    if (ok) return { cells: run.cells, length: len };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 禁手分析                                                            */
/* ------------------------------------------------------------------ */

function emptyAt(b, size, x, y) {
  return inBoard(size, x, y) && b[idx(size, x, y)] === EMPTY;
}

/** 黑棋在 (x,y) 已落子的前提下，该方向是否为长连 */
function dirOverline(b, size, x, y, dx, dy) {
  return lineRun(b, size, x, y, dx, dy, BLACK).cells.length >= 6;
}

/** 该方向是否恰好成五（成五优先于禁手） */
function dirExactFive(b, size, x, y, dx, dy) {
  return lineRun(b, size, x, y, dx, dy, BLACK).cells.length === 5;
}

/**
 * 该方向上的"四"：能一手补成恰好五连的空点集合。
 * 长度 2 表示活四（两端都能成五）。注意：活四仍是"一个四"，
 * 连珠规则里只有两个不同方向各成四才是四四禁手。
 */
function fourPoints(b, size, x, y, dx, dy) {
  const points = [];
  for (let k = -4; k <= 4; k++) {
    if (k === 0) continue;
    const px = x + dx * k;
    const py = y + dy * k;
    if (!emptyAt(b, size, px, py)) continue;
    b[idx(size, px, py)] = BLACK;
    const run = lineRun(b, size, px, py, dx, dy, BLACK);
    const len = run.cells.length;
    const includesOrigin = run.cells.some(([cx, cy]) => cx === x && cy === y);
    b[idx(size, px, py)] = EMPTY;
    if (len === 5 && includesOrigin) points.push([px, py]);
  }
  return points;
}

/** (px,py) 已落黑子后，该方向是否形成活四（恰好 4 连且两端皆空） */
function createsOpenFour(b, size, px, py, dx, dy) {
  const run = lineRun(b, size, px, py, dx, dy, BLACK);
  if (run.cells.length !== 4) return false;
  const end = run.cells[run.cells.length - 1];
  const before = [run.start.x - dx, run.start.y - dy];
  const after = [end[0] + dx, end[1] + dy];
  return emptyAt(b, size, before[0], before[1]) && emptyAt(b, size, after[0], after[1]);
}

/**
 * 该方向上的活三点：补一手能形成活四，且该补点本身不是禁手点。
 * 返回补点数组。
 */
function threePoints(b, size, x, y, dx, dy, depth) {
  const points = [];
  for (let k = -4; k <= 4; k++) {
    if (k === 0) continue;
    const px = x + dx * k;
    const py = y + dy * k;
    if (!emptyAt(b, size, px, py)) continue;
    b[idx(size, px, py)] = BLACK;
    const isOpenFour = createsOpenFour(b, size, px, py, dx, dy);
    b[idx(size, px, py)] = EMPTY;
    if (!isOpenFour) continue;
    // 递归排除假三：补点本身是禁手点（如三三/四四）时，这个活三不成立
    if (depth < 2 && evaluateBlackMove(b, size, px, py, { depth: depth + 1 }).forbidden) continue;
    points.push([px, py]);
  }
  return points;
}

/**
 * 评估黑棋在 (x,y) 落子后的禁手情况（假定该点为空）。
 * @returns {{forbidden:boolean, reason:string|null, overline:boolean, five:boolean,
 *            fours:number, threes:number, detail:object}}
 */
export function evaluateBlackMove(board, size, x, y, opts = {}) {
  const depth = opts.depth || 0;
  const b = board.slice();
  if (!emptyAt(b, size, x, y)) {
    return { forbidden: true, reason: 'occupied', overline: false, five: false, fours: 0, threes: 0, detail: {} };
  }
  b[idx(size, x, y)] = BLACK;

  // 1) 长连最高优先级
  let overline = false;
  let five = false;
  for (const [dx, dy] of DIRS) {
    if (dirOverline(b, size, x, y, dx, dy)) overline = true;
    else if (dirExactFive(b, size, x, y, dx, dy)) five = true;
  }
  if (overline) {
    return { forbidden: true, reason: 'overline', overline: true, five, fours: 0, threes: 0, detail: {} };
  }
  // 2) 成五优先于四四 / 三三
  if (five) {
    return { forbidden: false, reason: null, overline: false, five: true, fours: 0, threes: 0, detail: {} };
  }

  // 3) 四四 / 三三
  let fours = 0;
  let threes = 0;
  for (const [dx, dy] of DIRS) {
    const f = fourPoints(b, size, x, y, dx, dy);
    if (f.length >= 1) fours += 1; // 同一方向最多计一个四（活四也是一个四）
    const t = threePoints(b, size, x, y, dx, dy, depth);
    if (t.length >= 1) threes += 1;
  }
  if (fours >= 2) {
    return { forbidden: true, reason: 'double-four', overline: false, five, fours, threes, detail: {} };
  }
  if (threes >= 2) {
    return { forbidden: true, reason: 'double-three', overline: false, five, fours, threes, detail: {} };
  }
  return { forbidden: false, reason: null, overline: false, five, fours, threes, detail: {} };
}

export const FORBIDDEN_TEXT = {
  overline: '长连禁手（黑棋连成 6 子及以上）',
  'double-four': '四四禁手（同时形成两个四）',
  'double-three': '三三禁手（同时形成两个活三）',
  occupied: '该点已有棋子',
};

/* ------------------------------------------------------------------ */
/* 规则配置                                                            */
/* ------------------------------------------------------------------ */

export const TIME_PRESETS = [180, 300, 600, 900, 1800];

export const DEFAULT_RULES = {
  boardSize: 15,
  forbidden: false,
  winRule: 'free',
  allowUndo: true,
  allowDraw: true,
  allowSpectators: true,
  totalTime: 0, // 秒，0 = 不限时
  perMove: 0, // 秒，0 = 不限每步
  increment: 0, // 秒，每步加秒
  colorMode: 'host', // host = 房主指定；firstcome = 先到先选；random = 随机
};

const RANGE = {
  boardSize: BOARD_SIZES,
  totalTime: [0, 60, 120, 180, 300, 600, 900, 1800, 3600],
  perMove: [0, 15, 30, 45, 60, 120],
  increment: [0, 3, 5, 10, 15, 30],
};

function pickNumber(value, allowed, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (allowed === RANGE.boardSize) return allowed.includes(n) ? n : fallback;
  if (allowed === RANGE.totalTime) return n >= 0 && n <= 7200 ? Math.round(n) : fallback;
  if (allowed === RANGE.perMove) return n >= 0 && n <= 300 ? Math.round(n) : fallback;
  if (allowed === RANGE.increment) return n >= 0 && n <= 120 ? Math.round(n) : fallback;
  return fallback;
}

/** 服务端与前端共用的规则清洗，防止伪造非法配置 */
export function normalizeRules(input = {}) {
  const r = { ...DEFAULT_RULES, ...(input || {}) };
  const explicitWin = input && typeof input === 'object' && 'winRule' in input ? input.winRule : undefined;
  const winRule = explicitWin === 'free' || explicitWin === 'exact5' ? explicitWin : r.forbidden ? 'exact5' : 'free';
  const out = {
    boardSize: pickNumber(r.boardSize, RANGE.boardSize, DEFAULT_SIZE),
    forbidden: Boolean(r.forbidden),
    winRule,
    allowUndo: r.allowUndo !== false,
    allowDraw: r.allowDraw !== false,
    allowSpectators: r.allowSpectators !== false,
    totalTime: pickNumber(r.totalTime, RANGE.totalTime, 0),
    perMove: pickNumber(r.perMove, RANGE.perMove, 0),
    increment: pickNumber(r.increment, RANGE.increment, 0),
    colorMode: ['host', 'firstcome', 'random'].includes(r.colorMode) ? r.colorMode : 'host',
  };
  // 未启用禁手时，长连算胜（自由规则）
  if (!out.forbidden) out.winRule = 'free';
  if (out.winRule === 'exact5') out.forbidden = true;
  return out;
}

export function ruleSummary(rules) {
  const r = normalizeRules(rules);
  const sizeText = `${r.boardSize}×${r.boardSize}`;
  const winText = r.forbidden
    ? '黑棋禁手（长连/四四/三三）+ 白棋无禁手'
    : '自由规则（五子及以上连成即胜）';
  const timeText = r.totalTime
    ? `每方 ${Math.round(r.totalTime / 60)} 分钟${r.perMove ? `，每步 ${r.perMove} 秒` : ''}${
        r.increment ? `，每步加 ${r.increment} 秒` : ''
      }`
    : '不限时';
  return { sizeText, winText, timeText };
}

/** 保存/展示用的棋子颜色 -> 座位 */
export function opposite(color) {
  return color === BLACK ? WHITE : color === WHITE ? BLACK : EMPTY;
}
