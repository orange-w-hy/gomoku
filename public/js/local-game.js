import {
  createBoard,
  idx,
  inBoard,
  findWin,
  isBoardFull,
  opposite,
  evaluateBlackMove,
  FORBIDDEN_TEXT,
  BLACK,
  WHITE,
  EMPTY,
} from '../shared/rules.js';

export const LOCAL_REASONS = {
  five: '五子连珠',
  resign: '认输',
  timeout: '超时判负',
  'board-full': '棋盘已满，平局',
  draw: '双方同意和棋',
};

/** 本地双人棋局：与服务端同一套规则语义，计时在本地进行 */
export class LocalGame {
  constructor(rules) {
    this.rules = rules;
    this.size = rules.boardSize;
    this.board = createBoard(this.size);
    this.turn = BLACK;
    this.moves = [];
    this.status = 'playing';
    this.result = null;
    this.totalMs = rules.totalTime * 1000;
    this.incrementMs = rules.increment * 1000;
    this.perMoveMs = rules.perMove * 1000;
    this.remaining = { [BLACK]: this.totalMs, [WHITE]: this.totalMs };
    this.turnStartedAt = Date.now();
    this.startedAt = Date.now();
  }

  turnLimit() {
    let limit = null;
    if (this.totalMs > 0) limit = this.remaining[this.turn];
    if (this.perMoveMs > 0) limit = limit === null ? this.perMoveMs : Math.min(limit, this.perMoveMs);
    return limit;
  }

  timeLeft(color, now = Date.now()) {
    if (this.totalMs <= 0) return null;
    let left = this.remaining[color];
    if (color === this.turn && this.status === 'playing') left -= now - this.turnStartedAt;
    return Math.max(0, left);
  }

  checkTimeout(now = Date.now()) {
    if (this.status !== 'playing') return null;
    const limit = this.turnLimit();
    if (limit === null) return null;
    if (now - this.turnStartedAt >= limit) {
      const loser = this.turn;
      return this.finish(opposite(loser), 'timeout', now, loser);
    }
    return null;
  }

  finish(winner, reason, now = Date.now(), loser = 0) {
    this.status = 'finished';
    this.result = {
      winner: winner === EMPTY ? 0 : winner,
      reason,
      reasonText: LOCAL_REASONS[reason] || reason,
      moves: this.moves.length,
      durationMs: now - this.startedAt,
      winCells: this.result?.winCells || [],
      loser,
    };
    return this.result;
  }

  place(x, y, now = Date.now()) {
    if (this.status !== 'playing') return { ok: false, code: 'not-playing', message: '对局已结束' };
    if (!Number.isInteger(x) || !Number.isInteger(y) || !inBoard(this.size, x, y)) {
      return { ok: false, code: 'out-of-range', message: '坐标超出棋盘范围' };
    }
    if (this.board[idx(this.size, x, y)] !== EMPTY) {
      return { ok: false, code: 'occupied', message: '该交叉点已有棋子' };
    }
    const limit = this.turnLimit();
    if (limit !== null && now - this.turnStartedAt > limit) {
      this.checkTimeout(now);
      return { ok: false, code: 'timeout', message: '已超时，本局结束' };
    }
    if (this.rules.forbidden && this.turn === BLACK) {
      const verdict = evaluateBlackMove(this.board, this.size, x, y);
      if (verdict.forbidden) {
        return { ok: false, code: 'forbidden', message: `禁手：${FORBIDDEN_TEXT[verdict.reason] || '黑棋禁手'}` };
      }
    }
    if (this.totalMs > 0) {
      this.remaining[this.turn] = Math.max(0, this.remaining[this.turn] - (now - this.turnStartedAt)) + this.incrementMs;
    }
    const color = this.turn;
    this.board[idx(this.size, x, y)] = color;
    const move = { x, y, color, seq: this.moves.length + 1, at: now - this.startedAt };
    this.moves.push(move);
    this.turnStartedAt = now;

    const win = findWin(this.board, this.size, x, y, color, this.rules);
    if (win) {
      this.finish(color, 'five', now);
      this.result.winCells = win.cells;
      return { ok: true, move, win: true };
    }
    if (isBoardFull(this.board)) {
      this.finish(EMPTY, 'board-full', now);
      return { ok: true, move, draw: true };
    }
    this.turn = opposite(color);
    return { ok: true, move };
  }

  undoLast(now = Date.now()) {
    if (!this.moves.length) return { ok: false, message: '还没有落子可以撤销' };
    const wasFinished = this.status === 'finished';
    const m = this.moves.pop();
    this.board[idx(this.size, m.x, m.y)] = EMPTY;
    this.turn = m.color;
    this.turnStartedAt = now;
    if (wasFinished) {
      this.status = 'playing';
      this.result = null;
    }
    return { ok: true, move: m, resumed: wasFinished };
  }

  resign(color = this.turn) {
    if (this.status !== 'playing') return null;
    return this.finish(opposite(color), 'resign', Date.now(), color);
  }

  draw() {
    if (this.status !== 'playing') return null;
    return this.finish(EMPTY, 'draw', Date.now());
  }

  lastMove() {
    return this.moves.length ? this.moves[this.moves.length - 1] : null;
  }
}
