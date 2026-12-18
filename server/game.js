import {
  BLACK,
  WHITE,
  EMPTY,
  createBoard,
  idx,
  inBoard,
  findWin,
  isBoardFull,
  opposite,
  evaluateBlackMove,
  FORBIDDEN_TEXT,
} from '../shared/rules.js';

const REASON_TEXT = {
  five: '五子连珠',
  resign: '对手认输',
  timeout: '超时判负',
  'board-full': '棋盘已满，平局',
  draw: '双方同意和棋',
  disconnect: '对手断线超时',
};

/** 一局棋：棋盘 + 计时 + 结算。服务端权威，前端本地对局复用同一套语义。 */
export class Game {
  constructor(rules, now) {
    this.rules = rules;
    this.size = rules.boardSize;
    this.board = createBoard(this.size);
    this.turn = BLACK;
    this.moves = [];
    this.status = 'playing';
    this.result = null;
    this.startedAt = now;
    this.totalMs = rules.totalTime * 1000;
    this.incrementMs = rules.increment * 1000;
    this.perMoveMs = rules.perMove * 1000;
    this.remaining = { [BLACK]: this.totalMs, [WHITE]: this.totalMs };
    this.turnStartedAt = now;
  }

  /** 当前行棋方的"本次可用时间上限"（毫秒），null 表示不限 */
  turnLimit() {
    let limit = null;
    if (this.totalMs > 0) limit = this.remaining[this.turn];
    if (this.perMoveMs > 0) limit = limit === null ? this.perMoveMs : Math.min(limit, this.perMoveMs);
    return limit;
  }

  /** 服务端定时调用：检查是否超时 */
  checkTimeout(now) {
    if (this.status !== 'playing') return null;
    const limit = this.turnLimit();
    if (limit === null) return null;
    const elapsed = now - this.turnStartedAt;
    if (elapsed >= limit) {
      const loser = this.turn;
      return this.finish(opposite(loser), 'timeout', now, { loser, detail: this.timeoutDetail(limit) });
    }
    return null;
  }

  timeoutDetail(limit) {
    if (this.perMoveMs > 0 && limit <= this.perMoveMs + 1) return '单步限时用完';
    return '总用时用完';
  }

  finish(winner, reason, now, extra = {}) {
    this.status = 'finished';
    this.result = {
      winner: winner === EMPTY ? 0 : winner,
      reason,
      reasonText: REASON_TEXT[reason] || reason,
      detail: extra.detail || '',
      moves: this.moves.length,
      durationMs: now - this.startedAt,
      endedAt: now,
      winCells: extra.winCells || [],
      loser: extra.loser || 0,
    };
    return this.result;
  }

  /**
   * 尝试落子（服务端唯一入口）。
   * @returns {{ok:true}|{ok:false, code:string, message:string, forbidden?:object}}
   */
  applyMove(color, x, y, now) {
    if (this.status !== 'playing') return { ok: false, code: 'not-playing', message: '对局已结束' };
    if (color !== this.turn) return { ok: false, code: 'not-your-turn', message: '还没轮到你落子' };
    if (!Number.isInteger(x) || !Number.isInteger(y) || !inBoard(this.size, x, y)) {
      return { ok: false, code: 'out-of-range', message: '坐标超出棋盘范围' };
    }
    if (this.board[idx(this.size, x, y)] !== EMPTY) {
      return { ok: false, code: 'occupied', message: '该交叉点已有棋子' };
    }

    // 计时校验：落子前先判超时
    const limit = this.turnLimit();
    if (limit !== null && now - this.turnStartedAt > limit) {
      this.checkTimeout(now);
      return { ok: false, code: 'timeout', message: '已超时，本局判负' };
    }

    // 禁手校验（仅黑棋、仅启用禁手时）
    if (this.rules.forbidden && color === BLACK) {
      const verdict = evaluateBlackMove(this.board, this.size, x, y);
      if (verdict.forbidden) {
        return {
          ok: false,
          code: 'forbidden',
          message: `禁手：${FORBIDDEN_TEXT[verdict.reason] || '黑棋禁手'}`,
          forbidden: verdict,
        };
      }
    }

    // 扣减用时并加秒
    if (this.totalMs > 0) {
      const spent = now - this.turnStartedAt;
      this.remaining[color] = Math.max(0, this.remaining[color] - spent) + this.incrementMs;
      if (this.remaining[color] <= 0) {
        this.finish(opposite(color), 'timeout', now, { loser: color, detail: '总用时用完' });
        return { ok: false, code: 'timeout', message: '已超时，本局判负' };
      }
    }

    this.board[idx(this.size, x, y)] = color;
    const move = { x, y, color, seq: this.moves.length + 1, at: now - this.startedAt };
    this.moves.push(move);
    this.turnStartedAt = now;

    const win = findWin(this.board, this.size, x, y, color, this.rules);
    if (win) {
      this.finish(color, 'five', now, { winCells: win.cells });
      return { ok: true, move, win: true };
    }
    if (isBoardFull(this.board)) {
      this.finish(EMPTY, 'board-full', now);
      return { ok: true, move, draw: true };
    }
    this.turn = opposite(color);
    return { ok: true, move };
  }

  /**
   * 悔棋：撤销最近一步；若最近一步是对手的，则连撤两步，回到请求方落子前。
   * 时间不返还，回合时钟重置。
   */
  undoFor(color, now) {
    if (this.status !== 'playing') return { ok: false, message: '对局已结束' };
    if (!this.moves.length) return { ok: false, message: '还没有落子可以撤销' };
    const last = this.moves[this.moves.length - 1];
    let count = last.color === color ? 1 : 2;
    if (count > this.moves.length) count = 1;
    for (let i = 0; i < count; i++) {
      const m = this.moves.pop();
      this.board[idx(this.size, m.x, m.y)] = EMPTY;
    }
    this.turn = color;
    this.turnStartedAt = now;
    this.status = 'playing';
    this.result = null;
    return { ok: true, removed: count };
  }

  resign(color, now) {
    if (this.status !== 'playing') return null;
    return this.finish(opposite(color), 'resign', now);
  }

  agreeDraw(now) {
    if (this.status !== 'playing') return null;
    return this.finish(EMPTY, 'draw', now);
  }

  serialize(now) {
    return {
      size: this.size,
      board: this.board,
      turn: this.turn,
      moves: this.moves,
      lastMove: this.moves.length ? this.moves[this.moves.length - 1] : null,
      status: this.status,
      result: this.result,
      startedAt: this.startedAt,
      clock: {
        totalMs: this.totalMs || 0,
        incrementMs: this.incrementMs || 0,
        perMoveMs: this.perMoveMs || 0,
        remaining: this.totalMs > 0 ? { [BLACK]: this.remaining[BLACK], [WHITE]: this.remaining[WHITE] } : null,
        turnStartedAt: this.turnStartedAt,
        serverNow: now,
      },
    };
  }
}

export const RESULT_TEXT = REASON_TEXT;
