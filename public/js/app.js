import {
  normalizeRules,
  ruleSummary,
  DEFAULT_RULES,
  BLACK,
  WHITE,
  EMPTY,
  evaluateBlackMove,
  FORBIDDEN_TEXT,
  createBoard,
  idx,
} from '../shared/rules.js';
import { BoardView } from './board.js';
import { NetClient } from './net.js';
import { LocalGame } from './local-game.js';
import { chooseAiMove, AI_LEVELS, levelInfo } from '../shared/ai.js';

/* ============================ 小工具 ============================ */

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* ignore */
    }
  },
  del(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};

function fmtTime(ms) {
  if (ms === null || ms === undefined) return '∞';
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

function coordLabel(x, y) {
  return `${String.fromCharCode(65 + x)}${y + 1}`;
}

function colorText(c) {
  return c === BLACK ? '黑棋' : c === WHITE ? '白棋' : '—';
}

/* ============================ 提示与音效 ============================ */

function toast(text, kind = '') {
  const box = $('toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 260);
  }, 2600);
  while (box.children.length > 4) box.firstChild.remove();
}

const Sound = {
  ctx: null,
  ensure() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) this.ctx = new Ctx();
    }
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  },
  play(kind) {
    if (!state.sound) return;
    const ctx = this.ensure();
    if (!ctx) return;
    const patterns = {
      place: [[600, 0, 0.06, 0.1]],
      opponent: [[420, 0, 0.07, 0.09]],
      join: [
        [660, 0, 0.08, 0.09],
        [880, 0.09, 0.1, 0.09],
      ],
      win: [
        [523, 0, 0.12, 0.1],
        [659, 0.12, 0.12, 0.1],
        [784, 0.24, 0.22, 0.1],
      ],
      lose: [
        [330, 0, 0.14, 0.09],
        [220, 0.14, 0.22, 0.09],
      ],
      error: [[170, 0, 0.14, 0.09]],
      start: [
        [440, 0, 0.07, 0.08],
        [550, 0.08, 0.08, 0.08],
      ],
    };
    const notes = patterns[kind] || patterns.place;
    for (const [freq, start, dur, gain] of notes) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = kind === 'error' ? 'square' : 'triangle';
      osc.frequency.value = freq;
      const t0 = ctx.currentTime + start;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    }
  },
};

/* ============================ 状态 ============================ */

const state = {
  view: 'home',
  mode: null, // local | online
  local: null,
  localNames: { black: '黑方', white: '白方' },
  snap: null,
  role: null,
  session: store.get('gomoku.session', null),
  rulesLocal: normalizeRules(store.get('gomoku.rulesLocal', DEFAULT_RULES)),
  rulesOnline: normalizeRules(store.get('gomoku.rulesOnline', { ...DEFAULT_RULES, forbidden: true, winRule: 'exact5', totalTime: 600 })),
  theme: store.get('gomoku.theme', 'light'),
  sound: store.get('gomoku.sound', true),
  hints: store.get('gomoku.hints', true),
  serverOffset: 0,
  pendingMove: null,
  lastSeq: 0,
  shownResultKey: null,
  netOnline: false,
  wasDisconnected: false,
  reconnectCount: 0,
  backend: true, // 是否检测到 Node 服务端（静态托管时为 false）
  ai: { level: 3, color: BLACK, thinking: false, timer: null },
};

const nowServer = () => Date.now() + state.serverOffset;

/* ============================ 棋盘 ============================ */

const board = new BoardView($('board'), {
  onPlace: (x, y) => {
    if (state.mode === 'local' || state.mode === 'ai') localPlace(x, y);
    else if (state.mode === 'online') onlinePlace(x, y);
  },
  onPreview: (cell) => {
    if (state.mode === 'online' && state.snap?.game) {
      updateTurnStripOnline(state.snap);
    } else if (state.local) {
      updateTurnStrip(state.local);
    }
  },
  checkForbidden: (x, y, turn) => {
    const ctx = boardContext();
    if (!ctx || !ctx.rules.forbidden || turn !== BLACK) return null;
    return evaluateBlackMove(ctx.board, ctx.size, x, y);
  },
});

function boardContext() {
  if (state.mode === 'local' && state.local) {
    const g = state.local;
    return { size: g.size, board: g.board, rules: g.rules, status: g.status };
  }
  if (state.mode === 'online' && state.snap?.game) {
    const g = state.snap.game;
    return { size: g.size, board: g.board, rules: state.snap.rules, status: g.status };
  }
  return null;
}

/* ============================ 视图切换 ============================ */

const VIEWS = ['home', 'setup', 'lobby', 'game'];
const MODE_TITLES = { local: '本地双人', ai: '人机对战', online: '在线房间' };

function showView(name) {
  state.view = name;
  for (const v of VIEWS) $(`view-${v}`).classList.toggle('hidden', name !== v);
  if (name === 'game') {
    board.layout();
    requestAnimationFrame(() => board.layout());
  }
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
}

function openSetup(mode) {
  state.setupMode = mode;
  $('setup-title').textContent = MODE_TITLES[mode] || '对局';
  $('setup-local').classList.toggle('hidden', mode !== 'local');
  $('setup-ai').classList.toggle('hidden', mode !== 'ai');
  $('setup-online').classList.toggle('hidden', mode !== 'online');
  refreshHomeBrief();
  if (mode === 'online') {
    const savedName = store.get('gomoku.nickname', '');
    if (savedName && !$('nickname').value) $('nickname').value = savedName;
  }
  showView('setup');
}

/* ============================ 首页 ============================ */

async function loadHeroStats() {
  const el = $('hero-stats');
  if (!el) return;
  try {
    const res = await fetch('/api/stats', { cache: 'no-store' });
    const j = await res.json();
    if (!j || typeof j.rooms !== 'number') throw new Error('bad');
    state.backend = true;
    if (j.rooms > 0) {
      el.textContent = `服务器上现在有 ${j.rooms} 个房间${j.playing ? `，${j.playing} 局正在下` : ''}`;
    } else {
      el.textContent = '现在还没人开房，来开第一间';
    }
  } catch {
    // 静态托管（GitHub Pages 等）没有 Node 服务端：本地双人和人机照常玩
    state.backend = false;
    el.textContent = '当前是静态托管：本地双人、人机可玩；在线联机需部署 Node 服务端（见 README）';
  }
  applyBackendState();
}

function applyBackendState() {
  const btn = document.querySelector('.mode[data-mode="online"]');
  if (!btn) return;
  const offline = state.backend === false;
  btn.classList.toggle('mode--offline', offline);
  if (offline) {
    const desc = btn.querySelector('.mode-desc');
    const cta = btn.querySelector('.mode-cta');
    if (desc) desc.textContent = '需要部署 Node 服务端，步骤见 README';
    if (cta) cta.innerHTML = '查看部署说明 <i aria-hidden="true">→</i>';
  }
}

function showDeployHelp() {
  const help = document.querySelector('#view-home details.help');
  if (help) {
    help.open = true;
    help.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  toast('在线联机需要部署 Node 服务端，方法见 README「在线联机怎么部署」', 'warn');
}

const THEMES = ['light', 'dark', 'sakura'];
const THEME_LABEL = { light: '浅色', dark: '深色', sakura: '樱色' };

// 樱色主题的两枚棋子头像（黑=猫，白=熊）
const stoneImages = { 1: new Image(), 2: new Image() };
stoneImages[1].src = './assets/stone-cat.png';
stoneImages[2].src = './assets/stone-bear.png';
for (const img of Object.values(stoneImages)) img.onload = () => board.draw();

function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  $('btn-theme').textContent = THEME_LABEL[state.theme] || '浅色';
  board.setImages(state.theme === 'sakura' ? stoneImages : null);
  if (review.view) review.view.setImages(state.theme === 'sakura' ? stoneImages : null);
}

function updateToolButtons() {
  $('btn-sound').textContent = state.sound ? '音效开' : '音效关';
  $('btn-sound').classList.toggle('off', !state.sound);
  $('btn-hints').classList.toggle('off', !state.hints);
  $('btn-hints').textContent = state.hints ? '提示' : '无提示';
}

function rulesBriefText(rules) {
  const s = ruleSummary(rules);
  return `${s.sizeText} · ${s.winText} · ${s.timeText}`;
}

function refreshHomeBrief() {
  $('local-rules-brief').textContent = rulesBriefText(state.rulesLocal);
}

function nickname() {
  const input = $('nickname');
  let name = (input.value || '').trim();
  if (!name) {
    name = `访客${Math.floor(100 + Math.random() * 900)}`;
    input.value = name;
  }
  store.set('gomoku.nickname', name);
  return name;
}

/* ============================ 规则弹窗 ============================ */

let rulesResolve = null;
let rulesMode = 'online';

function fillRulesForm(rules, mode) {
  const r = normalizeRules(rules);
  $('rules-title').textContent = mode === 'local' ? '本地对局设置' : '创建房间 · 规则设置';
  $('rules-scope').textContent =
    mode === 'local' ? '对局开始后规则锁定；想改规则请重新开局。' : '这些规则在创建房间时生效，开局后锁定。';
  $('rs-size').value = String(r.boardSize);
  const totalVal = String(r.totalTime);
  if ([...$('rs-total').options].some((o) => o.value === totalVal)) {
    $('rs-total').value = totalVal;
    $('rs-total-custom-wrap').classList.add('hidden');
  } else {
    $('rs-total').value = 'custom';
    $('rs-total-custom').value = String(Math.round(r.totalTime / 60));
    $('rs-total-custom-wrap').classList.remove('hidden');
  }
  $('rs-permove').value = String(r.perMove);
  $('rs-increment').value = String(r.increment);
  $('rs-forbidden').checked = r.forbidden;
  $('rs-undo').checked = r.allowUndo;
  $('rs-draw').checked = r.allowDraw;
  $('rs-spectate').checked = r.allowSpectators;
  $('rs-colormode').value = r.colorMode;
  $('rs-hostcolor').value = '1';
  $('rs-password').value = '';
  $('rs-hostcolor-wrap').classList.toggle('hidden', r.colorMode !== 'host');
  $('online-only').classList.toggle('hidden', mode === 'local');
  $('rs-spectate-wrap').classList.toggle('hidden', mode === 'local');
}

function readRulesForm() {
  let total = Number($('rs-total').value);
  if ($('rs-total').value === 'custom') {
    total = Math.max(1, Math.min(120, Number($('rs-total-custom').value) || 20)) * 60;
  }
  return normalizeRules({
    boardSize: Number($('rs-size').value),
    totalTime: total,
    perMove: Number($('rs-permove').value),
    increment: Number($('rs-increment').value),
    forbidden: $('rs-forbidden').checked,
    winRule: $('rs-forbidden').checked ? 'exact5' : 'free',
    allowUndo: $('rs-undo').checked,
    allowDraw: $('rs-draw').checked,
    allowSpectators: $('rs-spectate').checked,
    colorMode: $('rs-colormode').value,
  });
}

function openRulesDialog(mode, rules, opts = {}) {
  const dlg = $('dlg-rules');
  if (dlg.open) return Promise.resolve(null);
  rulesMode = mode;
  fillRulesForm(rules, mode);
  const pwdField = $('rs-password')?.closest('.field');
  if (pwdField) pwdField.classList.toggle('hidden', opts.password === false);
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');
  return new Promise((resolve) => {
    rulesResolve = resolve;
  });
}

function closeRulesDialog(result) {
  const dlg = $('dlg-rules');
  if (dlg.open) dlg.close();
  else dlg.removeAttribute('open');
  if (rulesResolve) {
    const fn = rulesResolve;
    rulesResolve = null;
    fn(result);
  }
}

/* ============================ 确认弹窗 ============================ */

let confirmResolve = null;

function confirmAction({ title = '确认操作', text = '', okText = '确定', cancelText = '取消', danger = false } = {}) {
  if (confirmResolve) {
    confirmResolve(false);
    confirmResolve = null;
  }
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = okText;
  $('confirm-ok').className = `btn ${danger ? 'danger' : 'primary'}`;
  $('confirm-cancel').textContent = cancelText;
  const dlg = $('dlg-confirm');
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}

function closeConfirm(value) {
  const dlg = $('dlg-confirm');
  if (dlg.open) dlg.close();
  else dlg.removeAttribute('open');
  const fn = confirmResolve;
  confirmResolve = null;
  if (fn) fn(value);
}

/* ============================ 本地对局 ============================ */

function clearAiTimer() {
  if (state.ai?.timer) clearTimeout(state.ai.timer);
  if (state.ai) {
    state.ai.timer = null;
    state.ai.thinking = false;
  }
}

function startLocal(settings) {
  clearAiTimer();
  state.mode = 'local';
  state.snap = null;
  state.localNames = {
    black: ($('local-black-name').value || '黑方').trim().slice(0, 10) || '黑方',
    white: ($('local-white-name').value || '白方').trim().slice(0, 10) || '白方',
  };
  state.local = new LocalGame(settings);
  state.lastSeq = 0;
  state.shownResultKey = null;
  $('game-title').textContent = '本地双人对局';
  $('room-chip').classList.add('hidden');
  $('share').classList.add('hidden');
  showView('game');
  renderLocal();
  Sound.play('start');
  toast('本地对局开始：黑棋先行', 'ok');
}

function startAi(settings) {
  const level = Number($('ai-level')?.value || 3);
  const myColor = Number($('ai-color')?.value || BLACK) === WHITE ? WHITE : BLACK;
  const info = levelInfo(level);
  clearAiTimer();
  state.mode = 'ai';
  state.ai = { level, color: myColor, thinking: false, timer: null };
  state.localNames = {
    black: myColor === BLACK ? '我' : `AI（${info.name}）`,
    white: myColor === WHITE ? '我' : `AI（${info.name}）`,
  };
  state.local = new LocalGame(settings);
  state.lastSeq = 0;
  state.shownResultKey = null;
  $('game-title').textContent = `人机对战 · ${info.name}`;
  $('room-chip').classList.add('hidden');
  $('share').classList.add('hidden');
  showView('game');
  renderLocal();
  Sound.play('start');
  toast(`人机对战开始：${info.name}难度，你执${myColor === BLACK ? '黑' : '白'}`, 'ok');
  if (myColor === WHITE) scheduleAiMove();
}

function localPlace(x, y) {
  const g = state.local;
  if (!g || g.status !== 'playing') return;
  if (state.mode === 'ai') {
    if (state.ai?.thinking) return toast('AI 正在思考，稍等一下', 'warn');
    if (g.turn !== state.ai.color) return;
  }
  const res = g.place(x, y);
  if (!res.ok) {
    toast(res.message, 'err');
    Sound.play('error');
    board.flash(x, y);
    return;
  }
  Sound.play('place');
  renderLocal();
  if (res.win || res.draw) {
    onLocalFinished();
    return;
  }
  if (state.mode === 'ai') scheduleAiMove();
}

function aiTurnColor() {
  return state.ai.color === BLACK ? WHITE : BLACK;
}

function scheduleAiMove() {
  const g = state.local;
  if (state.mode !== 'ai' || !g || g.status !== 'playing') return;
  if (g.turn !== aiTurnColor() || state.ai.thinking) return;
  state.ai.thinking = true;
  renderLocal();
  const info = levelInfo(state.ai.level);
  const delay = Math.max(320, Math.min(900, info.time + 180));
  state.ai.timer = setTimeout(() => {
    state.ai.timer = null;
    const game = state.local;
    if (!game || game.status !== 'playing' || game.turn !== aiTurnColor()) {
      state.ai.thinking = false;
      renderLocal();
      return;
    }
    const move = chooseAiMove(game.board, game.size, game.turn, {
      level: state.ai.level,
      rules: game.rules,
    });
    state.ai.thinking = false;
    if (!move) {
      renderLocal();
      toast('AI 找不到合法落点', 'warn');
      return;
    }
    const res = game.place(move.x, move.y);
    if (!res.ok) {
      renderLocal();
      return;
    }
    Sound.play('opponent');
    renderLocal();
    if (res.win || res.draw) onLocalFinished();
  }, delay);
}

function onLocalFinished() {
  const g = state.local;
  if (g.result?.winner) Sound.play('win');
  else Sound.play('lose');
  renderLocal();
  maybeShowResult();
}

function renderLocal() {
  const g = state.local;
  if (!g) return;
  const names = state.localNames;
  const result = g.result;
  const ended = g.status === 'finished';
  const isAi = state.mode === 'ai';
  const myColor = isAi ? state.ai.color : null;
  const aiThinking = isAi && state.ai.thinking;
  const interactive = !ended && (!isAi || (g.turn === myColor && !aiThinking));

  renderPlayers([
    {
      color: BLACK,
      name: names.black,
      active: !ended && g.turn === BLACK,
      offline: false,
      tag: g.rules.forbidden ? '禁手' : '',
      sub: isAi ? (myColor === BLACK ? '你' : 'AI 对手') : '本机玩家',
      time: g.totalMs > 0 ? g.timeLeft(BLACK) : null,
    },
    {
      color: WHITE,
      name: names.white,
      active: !ended && g.turn === WHITE,
      offline: false,
      tag: '',
      sub: isAi ? (myColor === WHITE ? '你' : 'AI 对手') : '本机玩家',
      time: g.totalMs > 0 ? g.timeLeft(WHITE) : null,
    },
  ]);

  let statusText;
  if (ended) {
    statusText = result?.winner
      ? `${colorText(result.winner)}（${result.winner === BLACK ? names.black : names.white}）获胜`
      : result
        ? '对局结束：平局'
        : '对局结束';
  } else if (isAi) {
    statusText = aiThinking
      ? 'AI 思考中…'
      : g.turn === myColor
        ? '轮到你落子'
        : '等待 AI 落子';
  } else {
    statusText = `轮到 ${colorText(g.turn)} · ${g.turn === BLACK ? names.black : names.white}`;
  }
  $('status-line').textContent = statusText;

  $('score').innerHTML = `<span>手数 <b>${g.moves.length}</b></span>${
    isAi ? `<span>难度 <b>${levelInfo(state.ai.level).name}</b></span>` : ''
  }<span>开始于 <b>${new Date(g.startedAt).toLocaleTimeString('zh-CN', { hour12: false })}</b></span>`;

  $('rules-brief').textContent = rulesBriefText(g.rules);

  const actions = [];
  if (ended) {
    actions.push(['local-restart', '再来一局', 'primary wide']);
    actions.push(['local-review', '复盘', 'wide']);
  }
  if (g.rules.allowUndo) {
    actions.push(['local-undo', isAi ? '悔棋（撤回一步）' : '悔棋一步', '', aiThinking]);
  }
  if (!isAi && g.rules.allowDraw) actions.push(['local-draw', '和棋', '']);
  actions.push(['local-resign', '认输', 'danger']);
  actions.push(['local-restart', '重新开始', 'ghost wide']);
  renderActions(actions);

  $('pending-zone').innerHTML =
    ended && result
      ? `<div class="pending-banner"><div><b>${result.winner ? `${colorText(result.winner)}胜` : '平局'}</b> · ${esc(
          result.reasonText
        )} · 用时 ${fmtDuration(result.durationMs)} · 共 ${result.moves} 手</div></div>`
      : isAi && aiThinking
        ? `<div class="pending-banner"><div>AI 正在计算落点…</div></div>`
        : '';

  renderMoves(g.moves, g.size);

  board.setState({
    size: g.size,
    board: g.board,
    lastMove: g.lastMove(),
    winCells: result?.winCells || [],
    moves: g.moves,
    turn: g.turn,
    interactive,
    hints: state.hints,
    showNumbers: false,
  });
  $('board').dataset.static = interactive ? '0' : '1';
  updateTurnStrip(g);
}

function updateTurnStrip(g) {
  const el = $('turn-strip');
  const isAi = state.mode === 'ai';
  if (g.status !== 'playing') {
    el.textContent = g.result ? `结束原因：${g.result.reasonText}` : '';
    return;
  }
  const bits = [`第 ${g.moves.length + 1} 手 · ${colorText(g.turn)}落子`];
  const preview = board.getPreview();
  if (preview) bits.push(`已选 ${coordLabel(preview.x, preview.y)} · 再点一次确认落子`);
  if (isAi && state.ai.thinking) bits.push('AI 正在思考');
  else if (isAi && g.turn === aiTurnColor()) bits.push('AI 回合');
  else if (isAi) bits.push('你的回合');
  if (g.perMoveMs > 0) {
    const stepLimit = g.turnLimit();
    const left = Math.max(0, (stepLimit ?? g.perMoveMs) - (Date.now() - g.turnStartedAt));
    bits.push(`本步剩 ${Math.ceil(left / 1000)} 秒`);
  }
  if (g.rules.forbidden && g.turn === BLACK) bits.push('黑棋受禁手限制（长连/四四/三三）');
  el.textContent = bits.join(' · ');
}

function localAction(action) {
  const g = state.local;
  if (!g) return;
  const isAi = state.mode === 'ai';

  if (action === 'local-review') {
    openReview();
    return;
  }

  if (action === 'local-undo') {
    if (!g.rules.allowUndo) return toast('本局未开启悔棋', 'warn');
    clearAiTimer();
    if (isAi) {
      // 人机模式：回退到自己落子前（AI 已回应则同时撤掉 AI 那手）
     	let steps = 0;
      do {
        if (!g.moves.length) break;
        g.undoLast();
        steps += 1;
      } while (steps < 3 && g.turn !== state.ai.color);
      renderLocal();
      toast(steps ? `已撤回 ${steps} 手` : '还没有落子可以撤销', steps ? 'ok' : 'warn');
      return;
    }
    const res = g.undoLast();
    if (!res.ok) return toast(res.message, 'warn');
    renderLocal();
    toast(res.resumed ? '已撤销一步，对局继续进行' : '已撤销一步', 'ok');
    return;
  }

  if (action === 'local-draw') {
    confirmAction({ title: '确认和棋？', text: '双方同意后本局判为平局。', okText: '判为平局' }).then((ok) => {
      if (!ok) return;
      g.draw();
      renderLocal();
      maybeShowResult();
    });
    return;
  }

  if (action === 'local-resign') {
    confirmAction({
      title: '确认认输？',
      text: '认输后本局立即结束，对手获胜。',
      okText: '认输',
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      clearAiTimer();
      g.resign(g.turn);
      renderLocal();
      maybeShowResult();
    });
    return;
  }

  if (action === 'local-restart') {
    confirmAction({ title: '重新开始？', text: '当前棋局将被清空，规则保持不变。', okText: '重新开始' }).then((ok) => {
      if (!ok) return;
      clearAiTimer();
      state.local = new LocalGame(g.rules);
      state.lastSeq = 0;
      state.shownResultKey = null;
      renderLocal();
      Sound.play('start');
      if (state.mode === 'ai' && state.local.turn === aiTurnColor()) scheduleAiMove();
    });
    return;
  }
}

/* ============================ 在线：网络 ============================ */

const net = new NetClient({
  onMessage: handleMessage,
  onOpen: () => {
    setNetBanner('open');
    if (state.session) sendOnline({ t: 'resume', token: state.session.token });
    if (state.wasDisconnected) {
      state.wasDisconnected = false;
      toast('网络已恢复，正在同步棋局…', 'ok');
    }
  },
  onClose: () => {
    state.wasDisconnected = true;
    state.reconnectCount = (state.reconnectCount || 0) + 1;
    if (state.mode === 'online') setNetBanner('offline');
  },
  onStatus: (s, detail) => {
    if (state.mode !== 'online') return;
    if (s === 'connecting') setNetBanner('connecting');
    if (s === 'offline') setNetBanner('offline', detail);
    if (s === 'open') setNetBanner('open');
  },
});

function setNetState(text, cls) {
  const el = $('net-state');
  if (!el) return;
  if (state.mode !== 'online') {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.textContent = text;
  el.className = `net-state ${cls || ''}`.trim();
}

function setNetBanner(kind, detail) {
  const el = $('net-banner');
  if (kind === 'open') {
    if (el.dataset.manual) return;
    el.classList.add('hidden');
    el.classList.remove('ok', 'err');
    el.textContent = '';
    state.reconnectCount = 0;
    setNetState('在线', '');
    return;
  }
  el.classList.remove('hidden', 'ok', 'err');
  if (kind === 'offline') {
    const times = state.reconnectCount || 0;
    el.textContent =
      detail === 'watchdog'
        ? '连接长时间无响应，已自动重建连接…（计时仍在继续）'
        : `网络已断开，正在自动重连${times > 1 ? `（第 ${times} 次尝试）` : ''}…（计时仍在继续）`;
    el.classList.add('err');
    setNetState('重连中', 'off');
  } else if (kind === 'connecting') {
    el.textContent = '正在连接服务器…';
    setNetState('连接中', 'mid');
  }
}

function sendOnline(payload) {
  if (!net.send(payload)) {
    toast('网络未连接，请稍后重试', 'err');
    return false;
  }
  return true;
}

function handleMessage(msg) {
  switch (msg.t) {
    case 'hello':
      if (msg.serverNow) state.serverOffset = msg.serverNow - Date.now();
      return;
    case 'pong':
      if (msg.serverNow) state.serverOffset = msg.serverNow - Date.now();
      return;
    case 'joined': {
      state.mode = 'online';
      state.role = msg.role;
      state.snap = msg.snapshot;
      state.lastSeq = 0;
      state.shownResultKey = null;
      state.session = { roomId: msg.roomId, token: msg.token, role: msg.role };
      store.set('gomoku.session', state.session);
      if (msg.snapshot.now) state.serverOffset = msg.snapshot.now - Date.now();
      $('room-code').textContent = msg.roomId;
      $('room-chip').classList.remove('hidden');
      $('game-title').textContent = msg.role === 'spectator' ? '观战中' : '在线对局';
      routeOnlineView(msg.snapshot, true);
      Sound.play('join');
      const status = msg.snapshot.status;
      if (msg.role === 'player' && status === 'waiting') {
        toast('房间已就绪，把房间号或邀请链接发给对手', 'ok');
      } else if (msg.role === 'spectator') {
        toast('已进入观战', 'ok');
      } else {
        toast('已恢复对局', 'ok');
      }
      return;
    }
    case 'snapshot': {
      const prev = state.snap;
      state.snap = msg.snapshot;
      if (msg.snapshot.now) state.serverOffset = msg.snapshot.now - Date.now();
      if (state.mode !== 'online') {
        // 被动收到快照（例如刷新后自动恢复）
        state.mode = 'online';
        state.role = msg.snapshot.you.role;
        $('room-code').textContent = msg.snapshot.id;
        $('room-chip').classList.remove('hidden');
      }
      detectMoveSound(prev, msg.snapshot);
      notifyOnlineChanges(prev, msg.snapshot);
      routeOnlineView(msg.snapshot);
      return;
    }
    case 'error': {
      const code = msg.code || '';
      if (code === 'resume-failed' || code === 'not-found') {
        state.session = null;
        store.del('gomoku.session');
      }
      if (code === 'bad-password' && state.lastJoin && !state.lastJoin.spectate) {
        const { roomId, name } = state.lastJoin;
        const pwd = window.prompt(`房间 ${roomId} 设置了密码，请输入：`);
        if (pwd) {
          state.joinPassword = state.joinPassword || {};
          state.joinPassword[roomId] = pwd;
          sendOnline({ t: 'join', roomId, name, password: pwd });
        } else {
          toast('已取消加入', 'warn');
        }
        return;
      }
      toast(msg.message || '操作失败', 'err');
      Sound.play('error');
      if (code === 'move-failed' || code === 'occupied' || code === 'forbidden') {
        if (state.pendingMove) board.flash(state.pendingMove.x, state.pendingMove.y);
      }
      if (code === 'playing') {
        toast('对局已开始，可勾选「观战」后重新加入', 'warn');
      }
      if (state.mode !== 'online' && state.snap) renderOnline();
      return;
    }
    case 'room-closed': {
      toast(msg.message || '房间已关闭', 'warn');
      clearSession();
      goHome();
      return;
    }
    case 'left': {
      clearSession();
      goHome();
      toast('已退出房间', 'ok');
      return;
    }
    default:
      return;
  }
}

function detectMoveSound(prev, snap) {
  const seq = snap?.game?.moves?.length ?? 0;
  if (!prev?.game) {
    state.lastSeq = seq;
    return;
  }
  if (seq > state.lastSeq) {
    const last = snap.game.moves[seq - 1];
    const mine = snap.you.color && last.color === snap.you.color;
    Sound.play(mine ? 'place' : 'opponent');
  }
  state.lastSeq = seq;
}

/** 对手加入、轮到自己、掉线/重连等关键状态变化给出明确反馈 */
function notifyOnlineChanges(prev, snap) {
  if (!prev) {
    state.turnHinted = snap.game?.turn ?? null;
    return;
  }
  const you = snap.you;
  if (you.role !== 'player') return;

  // 对手加入
  const hadSeat = prev.seats.black && prev.seats.white;
  const hasSeat = snap.seats.black && snap.seats.white;
  if (!hadSeat && hasSeat) {
    const other = you.color === BLACK ? snap.seats.white : snap.seats.black;
    toast(`对手 ${other?.name || ''} 已加入房间`, 'ok');
    Sound.play('join');
  }
  // 对手掉线 / 重连
  const otherSeatPrev = prev.seats[you.color === BLACK ? 'white' : 'black'];
  const otherSeatNow = snap.seats[you.color === BLACK ? 'white' : 'black'];
  if (otherSeatPrev?.connected && otherSeatNow && !otherSeatNow.connected) {
    toast('对手连接中断，正在等待重连（120 秒内未重连将判对手负）', 'warn');
  }
  if (otherSeatPrev && !otherSeatPrev.connected && otherSeatNow?.connected) {
    toast('对手已重新连接', 'ok');
  }
  // 轮到自己
  const turnNow = snap.game?.turn;
  if (snap.status === 'playing' && turnNow === you.color && prev.game?.turn !== you.color) {
    toast('轮到你了', 'ok');
    navigator.vibrate?.(60);
  }
}

function clearSession() {
  state.session = null;
  store.del('gomoku.session');
}

function goHome() {
  clearAiTimer();
  closeReview();
  board.clearPreview();
  state.mode = null;
  state.setupMode = null;
  state.local = null;
  state.snap = null;
  state.role = null;
  state.pendingMove = null;
  state.shownResultKey = null;
  $('room-chip').classList.add('hidden');
  $('share').classList.add('hidden');
  closeResultDialog();
  showView('home');
  refreshHomeBrief();
  updateInviteHint();
}

/* ============================ 在线：创建 / 加入 ============================ */

async function createRoom() {
  const rules = await openRulesDialog('online', state.rulesOnline);
  if (!rules) return;
  state.rulesOnline = rules;
  store.set('gomoku.rulesOnline', rules);
  const name = nickname();
  const password = $('rs-password')?.value || '';
  const hostColor = Number($('rs-hostcolor')?.value || 1);
  net.connect();
  sendOnline({ t: 'create', name, rules, password: password || null, color: hostColor });
}

function joinRoom(code, spectate = false) {
  const roomId = String(code || '').trim().toUpperCase();
  if (!roomId) return toast('请输入房间号', 'warn');
  if (!/^[A-Z0-9]{4,8}$/.test(roomId)) return toast('房间号格式不正确', 'warn');
  const name = nickname();
  state.joinPassword = state.joinPassword || {};
  state.lastJoin = { roomId, name, spectate };
  const password = state.joinPassword[roomId] || '';
  net.connect();
  sendOnline({ t: spectate ? 'spectate' : 'join', roomId, name, password });
}

/* ============================ 在线：渲染 ============================ */

/** 在线状态 → 房间等待页 / 棋盘 */
function routeOnlineView(snap, force = false) {
  if (!snap) return;
  const waiting = snap.status === 'waiting' || snap.status === 'ready';
  if (snap.you.role === 'player' && waiting) {
    if (state.view !== 'lobby') showView('lobby');
    renderLobby();
    return;
  }
  if (state.view !== 'game' || force) {
    if (state.view !== 'game') showView('game');
  }
  renderOnline();
}

function renderLobby() {
  const s = state.snap;
  if (!s) return;
  const you = s.you;
  $('lobby-code').textContent = s.id;
  $('lobby-link').textContent = `${location.origin}/?room=${s.id}`;

  const seatsHtml = [BLACK, WHITE]
    .map((color) => {
      const seat = color === BLACK ? s.seats.black : s.seats.white;
      const mine = seat && seat.id === you.id;
      const canPick = you.role === 'player' && !you.color && s.rules.colorMode === 'firstcome' && seat;
      return `<div class="seat ${seat ? 'taken' : 'empty'} ${mine ? 'mine' : ''}">
        <span class="seat-stone ${color === BLACK ? 'black' : 'white'}" aria-hidden="true"></span>
        <div class="seat-info">
          <b>${seat ? esc(seat.name) : '等待加入…'}</b>
          <small>${seat ? (seat.isHost ? '房主' : '玩家') : '空位'}</small>
        </div>
        <span class="seat-badge">${seat ? (seat.ready ? '已准备' : '未准备') : '—'}</span>
        ${canPick ? `<button class="btn small" data-act="choose-${color === BLACK ? 'black' : 'white'}">选这里</button>` : ''}
      </div>`;
    })
    .join('');
  $('lobby-seats').innerHTML = seatsHtml;

  $('lobby-rules').textContent = `${rulesBriefText(s.rules)} · ${colorModeText(s.rules.colorMode)}${
    s.hasPassword ? ' · 🔒 有密码' : ''
  }`;

  const readyBtn = $('btn-lobby-ready');
  const canReady = Boolean(you.color) && Boolean(s.seats.black && s.seats.white);
  readyBtn.textContent = !canReady ? '等待对手加入…' : you.ready ? '取消准备' : '准备';
  readyBtn.disabled = !canReady;
  readyBtn.classList.toggle('primary', !you.ready);

  $('btn-lobby-rules').classList.toggle('hidden', !you.isHost);
  $('btn-lobby-dissolve').classList.toggle('hidden', !you.isHost);

  const statusEl = $('lobby-status');
  if (statusEl) {
    statusEl.textContent = s.seats.black && s.seats.white
      ? '两名玩家已就位，双方准备后自动开始'
      : '等待对手加入…把上面的房间号或邀请链接发给朋友';
  }
}

function lobbyAction(act) {
  const s = state.snap;
  if (!s) return;
  if (act === 'ready') return sendOnline({ t: 'ready', ready: !s.you.ready });
  if (act === 'choose-black') return sendOnline({ t: 'chooseColor', color: BLACK });
  if (act === 'choose-white') return sendOnline({ t: 'chooseColor', color: WHITE });
  if (act === 'rules') {
    openRulesDialog('online', s.rules, { password: false }).then((rules) => {
      if (!rules) return;
      sendOnline({ t: 'updateRules', rules });
      toast('规则已更新，双方需要重新准备', 'ok');
    });
    return;
  }
  if (act === 'dissolve') {
    confirmAction({
      title: '解散房间？',
      text: '房间会立即关闭，对手将被移出，当前房间数据一并清除。',
      okText: '解散',
      danger: true,
    }).then((ok) => {
      if (ok) sendOnline({ t: 'dissolve' });
    });
    return;
  }
  if (act === 'leave') {
    confirmAction({
      title: '离开房间？',
      text: '离开后会释放座位，房间仍可被其他人加入。',
      okText: '离开',
      danger: true,
    }).then((ok) => {
      if (ok) sendOnline({ t: 'leave' });
    });
    return;
  }
  if (act === 'copy-code') return copyText(s.id, '房间号已复制');
  if (act === 'copy-link') return copyText(`${location.origin}/?room=${s.id}`, '邀请链接已复制');
}

function onlineClockRemaining(snap, color) {
  const g = snap.game;
  if (!g || !g.clock || !g.clock.remaining) return null;
  let ms = g.clock.remaining[color];
  if (g.status === 'playing' && g.turn === color) {
    ms -= Math.max(0, nowServer() - g.clock.turnStartedAt);
  }
  return Math.max(0, ms);
}

function renderOnline() {
  const s = state.snap;
  if (!s) return;
  const g = s.game;
  const you = s.you;
  const isSpectator = you.role === 'spectator';
  const seatColorName = (c) => (c === BLACK ? '黑棋' : '白棋');

  const players = [BLACK, WHITE].map((color) => {
    const seat = color === BLACK ? s.seats.black : s.seats.white;
    const sub = seat
      ? !seat.connected
        ? '已掉线，等待重连'
        : s.status === 'playing'
          ? seat.isHost
            ? '房主 · 对局中'
            : '对局中'
          : seat.ready
            ? '已准备'
            : '未准备'
      : '等待加入…';
    return {
      color,
      name: seat ? seat.name : '空位',
      active: g?.status === 'playing' && g.turn === color,
      offline: seat ? !seat.connected : false,
      tag: seat?.isHost ? '房主' : '',
      sub,
      time: onlineClockRemaining(s, color),
      wins: seat?.wins ?? 0,
      empty: !seat,
    };
  });
  renderPlayers(players);

  // 状态行
  let statusText = '';
  if (s.status === 'waiting') {
    statusText =
      s.seats.black && s.seats.white
        ? `等待双方准备 · 已就绪 ${Number(s.seats.black.ready) + Number(s.seats.white.ready)}/2`
        : '等待对手加入 · 分享房间号或邀请链接';
  } else if (s.status === 'ready') {
    statusText = '双方已准备，等待房主开始对局';
  } else if (s.status === 'playing') {
    const turnSeat = g.turn === BLACK ? s.seats.black : s.seats.white;
    statusText = `轮到${seatColorName(g.turn)}${turnSeat ? ` · ${turnSeat.name}` : ''} 落子`;
    if (you.color === g.turn) statusText += '（你）';
  } else if (s.status === 'finished') {
    const r = g?.result;
    statusText = r
      ? r.winner === 0
        ? `对局结束：平局（${r.reasonText}）`
        : `对局结束：${seatColorName(r.winner)}胜（${r.reasonText}）`
      : '对局已结束';
  }
  if (isSpectator) statusText = `观战中 · ${statusText}`;
  $('status-line').textContent = statusText;

  // 比分
  const sb = s.seats.black?.wins ?? 0;
  const sw = s.seats.white?.wins ?? 0;
  $('score').innerHTML = `<span>比分 黑 <b>${sb}</b> : <b>${sw}</b> 白</span>${
    s.spectatorCount ? `<span>观战 <b>${s.spectatorCount}</b></span>` : ''
  }<span>${s.hasPassword ? '🔒 有密码' : '公开房间'}</span>`;

  // 规则摘要
  $('rules-brief').textContent = rulesBriefText(s.rules) + ` · ${colorModeText(s.rules.colorMode)}`;

  // 操作
  const actions = [];
  if (isSpectator) {
    actions.push(['leave', '退出观战', 'wide']);
  } else if (s.status === 'waiting' || s.status === 'ready') {
    if (you.color === null) {
      if (s.rules.colorMode === 'firstcome') {
        actions.push(['choose-black', '我要黑棋', 'primary']);
        actions.push(['choose-white', '我要白棋', '']);
      } else if (s.rules.colorMode === 'random') {
        actions.push(['noop', '颜色由系统随机分配', 'disabled wide']);
      } else {
        actions.push(['noop', '颜色由房主指定', 'disabled wide']);
      }
    }
    const canReady = Boolean(you.color) && Boolean(s.seats.black && s.seats.white);
    actions.push(['ready', you.ready ? '取消准备' : '准备', you.ready ? '' : 'primary', !canReady && !you.ready]);
    if (you.isHost) actions.push(['start', '开始对局', 'primary wide', s.status !== 'ready']);
    actions.push(['copy-link', '复制邀请链接', '']);
    if (you.isHost) actions.push(['dissolve', '解散房间', 'danger']);
    else actions.push(['leave', '离开房间', 'danger']);
  } else if (s.status === 'playing') {
    if (s.rules.allowUndo) actions.push(['undo-request', '申请悔棋', '', Boolean(s.pending.undo)]);
    if (s.rules.allowDraw) actions.push(['draw-request', '申请和棋', '', Boolean(s.pending.draw)]);
    actions.push(['resign', '认输', 'danger']);
    actions.push(['leave', '退出对局', 'ghost wide']);
  } else if (s.status === 'finished') {
    const voted = you.color === BLACK ? s.rematch.black : you.color === WHITE ? s.rematch.white : false;
    actions.push(['rematch', voted ? '已申请再来一局' : '再来一局', 'primary wide', voted]);
    actions.push(['review', '复盘', 'wide']);
    actions.push(['copy-link', '复制邀请链接', '']);
    if (you.isHost) actions.push(['dissolve', '解散房间', 'danger']);
    else actions.push(['leave', '离开房间', 'danger']);
  }
  renderActions(actions);

  // 申请条（观战者不显示操作按钮）
  const pending = [];
  if (isSpectator) {
    if (s.pending.undo) pending.push(`<div class="pending-banner"><div>玩家 ${esc(s.pending.undo.name)} 请求悔棋</div></div>`);
    if (s.pending.draw) pending.push(`<div class="pending-banner"><div>玩家 ${esc(s.pending.draw.name)} 请求和棋</div></div>`);
  } else if (s.pending.undo) {
    pending.push(
      s.pending.undo.by === you.id
        ? `<div class="pending-banner"><div>已发送悔棋申请，等待对手回应…（60 秒内有效）</div></div>`
        : `<div class="pending-banner"><div>对手 <b>${esc(s.pending.undo.name)}</b> 请求悔棋，同意后将撤销最近一步。</div><div class="row"><button class="btn primary small" data-act="undo-accept">同意</button><button class="btn small" data-act="undo-decline">拒绝</button></div></div>`
    );
  }
  if (s.pending.draw && !isSpectator) {
    pending.push(
      s.pending.draw.by === you.id
        ? `<div class="pending-banner"><div>已发送和棋申请，等待对手回应…（60 秒内有效）</div></div>`
        : `<div class="pending-banner"><div>对手 <b>${esc(s.pending.draw.name)}</b> 请求和棋。</div><div class="row"><button class="btn primary small" data-act="draw-accept">同意</button><button class="btn small" data-act="draw-decline">拒绝</button></div></div>`
    );
  }
  $('pending-zone').innerHTML = pending.join('');

  // 分享区
  const share = $('share');
  if (!isSpectator) {
    const link = `${location.origin}/?room=${s.id}`;
    share.classList.remove('hidden');
    share.innerHTML = `邀请链接：<code>${esc(link)}</code><br/>房间号：<b>${esc(s.id)}</b> ${
      s.hasPassword ? '（有密码，请单独告知对手）' : ''
    }`;
  } else {
    share.classList.add('hidden');
  }

  // 落子记录
  renderMoves(g?.moves || [], g?.size || s.rules.boardSize);

  // 棋盘
  const interactive = !isSpectator && g?.status === 'playing' && you.color === g.turn;
  board.setState({
    size: g?.size || s.rules.boardSize,
    board: g?.board || null,
    lastMove: g?.lastMove || null,
    winCells: g?.result?.winCells || [],
    moves: g?.moves || [],
    turn: g?.turn || BLACK,
    interactive,
    hints: state.hints,
    showNumbers: false,
  });
  $('board').dataset.static = interactive ? '0' : '1';
  const badge = $('board-badge');
  if (interactive && g?.status === 'playing') {
    badge.textContent = '轮到你落子';
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  updateTurnStripOnline(s);
  maybeShowResult();
}

function updateTurnStripOnline(s) {
  const g = s.game;
  const el = $('turn-strip');
  if (!g) {
    el.textContent = '等待对局开始';
    return;
  }
  if (g.status !== 'playing') {
    const r = g.result;
    el.textContent = r
      ? `${r.winner ? colorText(r.winner) + '获胜' : '平局'} · ${r.reasonText} · 用时 ${fmtDuration(r.durationMs)} · 共 ${r.moves} 手`
      : '';
    return;
  }
  const bits = [`第 ${g.moves.length + 1} 手 · ${colorText(g.turn)}落子`];
  const preview = board.getPreview();
  if (preview) bits.push(`已选 ${coordLabel(preview.x, preview.y)} · 再点一次确认落子`);
  if (g.clock?.perMoveMs > 0) {
    const left = Math.max(0, g.clock.perMoveMs - (nowServer() - g.clock.turnStartedAt));
    bits.push(`本步剩 ${Math.ceil(left / 1000)} 秒`);
  }
  if (state.snap?.rules?.forbidden && g.turn === BLACK) bits.push('黑棋禁手生效');
  el.textContent = bits.join(' · ');
}

function colorModeText(mode) {
  return mode === 'host' ? '房主指定颜色' : mode === 'firstcome' ? '先到先选' : '随机分配颜色';
}

/* ============================ 在线：操作 ============================ */

function onlineAction(act) {
  const s = state.snap;
  if (!s) return;
  const you = s.you;
  switch (act) {
    case 'ready':
      sendOnline({ t: 'ready', ready: !you.ready });
      return;
    case 'choose-black':
      sendOnline({ t: 'chooseColor', color: BLACK });
      return;
    case 'choose-white':
      sendOnline({ t: 'chooseColor', color: WHITE });
      return;
    case 'start':
      sendOnline({ t: 'start' });
      return;
    case 'undo-request':
      sendOnline({ t: 'undoRequest' });
      toast('已发送悔棋申请，等待对手回应', 'ok');
      return;
    case 'undo-accept':
      sendOnline({ t: 'undoRespond', accept: true });
      return;
    case 'undo-decline':
      sendOnline({ t: 'undoRespond', accept: false });
      return;
    case 'draw-request':
      sendOnline({ t: 'drawRequest' });
      toast('已发送和棋申请，等待对手回应', 'ok');
      return;
    case 'draw-accept':
      sendOnline({ t: 'drawRespond', accept: true });
      return;
    case 'draw-decline':
      sendOnline({ t: 'drawRespond', accept: false });
      return;
    case 'resign':
      confirmAction({
        title: '确认认输？',
        text: '认输后本局立即结束，对手获胜，且无法撤销。',
        okText: '认输',
        danger: true,
      }).then((ok) => {
        if (ok) sendOnline({ t: 'resign' });
      });
      return;
    case 'review':
      openReview();
      return;
    case 'rematch':
      sendOnline({ t: 'rematch' });
      toast('已申请再来一局，等待对手确认', 'ok');
      return;
    case 'copy-link':
      copyText(`${location.origin}/?room=${s.id}`, '邀请链接已复制，发给对手即可加入');
      return;
    case 'dissolve':
      confirmAction({
        title: '解散房间？',
        text: '房间会立即关闭，对手将被移出，当前对局数据一并清除。',
        okText: '解散',
        danger: true,
      }).then((ok) => {
        if (ok) sendOnline({ t: 'dissolve' });
      });
      return;
    case 'leave':
      confirmAction({
        title: s.status === 'playing' ? '退出对局？' : '离开房间？',
        text:
          s.status === 'playing'
            ? '退出将按认输处理，本局判你负；你可以之后重新创建房间。'
            : '离开后将释放座位，房间仍可被其他人加入。',
        okText: '退出',
        danger: true,
      }).then((ok) => {
        if (!ok) return;
        sendOnline({ t: 'leave' });
      });
      return;
    case 'noop':
      return;
    default:
      return;
  }
}

function onlinePlace(x, y) {
  const s = state.snap;
  if (!s?.game || s.game.status !== 'playing') return;
  if (s.you.role !== 'player') return toast('观战中不能落子', 'warn');
  if (s.you.color !== s.game.turn) return toast('还没轮到你落子', 'warn');
  if (s.game.board[y * s.game.size + x] !== EMPTY) return toast('该位置已有棋子', 'warn');
  state.pendingMove = { x, y };
  sendOnline({ t: 'move', x, y });
}

/* ============================ 通用渲染 ============================ */

function renderPlayers(list) {
  const html = list
    .map((p) => {
      const low = p.time !== null && p.time !== undefined && p.time <= 20000;
      const timeText = p.time === null || p.time === undefined ? '∞' : fmtTime(p.time);
      return `<div class="pcard ${p.active ? 'active' : ''} ${p.offline ? 'offline' : ''}">
        <span class="stone ${p.color === BLACK ? 'black' : 'white'}"></span>
        <div class="who">
          <b>${esc(p.name)} <small>${p.empty ? '' : colorText(p.color)}</small></b>
          <small>${esc(p.sub || '')}</small>
        </div>
        <div class="clock ${low ? 'low' : ''}" data-clock="${p.color}">${timeText}</div>
        ${p.tag ? `<span class="tag">${esc(p.tag)}</span>` : ''}
      </div>`;
    })
    .join('');
  $('players').innerHTML = html;
}

function renderActions(list) {
  $('actions').innerHTML = list
    .map(([act, label, cls = '', disabled = false]) => {
      const klass = `btn ${cls}`.trim();
      return `<button class="${klass}" data-act="${act}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;
    })
    .join('');
}

function renderMoves(moves, size) {
  const list = moves || [];
  $('move-count').textContent = list.length ? `${list.length} 手` : '暂无落子';
  const html = list
    .map(
      (m, i) =>
        `<span class="move-chip ${m.color === BLACK ? 'b' : ''} ${i === list.length - 1 ? 'latest' : ''}">${m.seq}. ${
          m.color === BLACK ? '黑' : '白'
        } ${coordLabel(m.x, m.y)}</span>`
    )
    .join('');
  const box = $('move-list');
  box.innerHTML = html || '<span class="muted">还没有落子</span>';
  box.scrollTop = box.scrollHeight;
}

function updateClocks() {
  const cards = document.querySelectorAll('.pcard .clock');
  if (!cards.length) return;
  if (state.mode === 'local' && state.local) {
    const g = state.local;
    for (const el of cards) {
      const color = Number(el.dataset.clock);
      if (!g.totalMs) {
        el.textContent = '∞';
        continue;
      }
      const left = g.timeLeft(color);
      el.textContent = fmtTime(left);
      el.classList.toggle('low', left <= 20000);
    }
    updateTurnStrip(g);
    if (g.status === 'playing' && g.checkTimeout()) {
      renderLocal();
      maybeShowResult();
    }
    return;
  }
  if (state.mode === 'online' && state.snap?.game) {
    const g = state.snap.game;
    for (const el of cards) {
      const color = Number(el.dataset.clock);
      const left = g.clock?.remaining ? onlineClockRemaining(state.snap, color) : null;
      el.textContent = left === null ? '∞' : fmtTime(left);
      el.classList.toggle('low', left !== null && left <= 20000);
    }
    updateTurnStripOnline(state.snap);
  }
}

/* ============================ 复盘 ============================ */

const review = { size: 15, moves: [], index: 0, timer: null, view: null, result: null };

function reviewSource() {
  if (state.mode === 'online' && state.snap?.game) {
    return { size: state.snap.game.size, moves: state.snap.game.moves, result: state.snap.game.result };
  }
  if (state.local) {
    return { size: state.local.size, moves: state.local.moves, result: state.local.result };
  }
  return null;
}

function buildReviewBoard(size, moves, upto) {
  const b = createBoard(size);
  for (let i = 0; i < upto; i++) {
    const m = moves[i];
    b[idx(size, m.x, m.y)] = m.color;
  }
  return b;
}

function openReview() {
  const src = reviewSource();
  if (!src || !src.moves?.length) return toast('还没有落子，无法复盘', 'warn');
  review.size = src.size;
  review.moves = src.moves.slice();
  review.result = src.result || null;
  review.index = review.moves.length;
  if (!review.view) {
    review.view = new BoardView($('review-board'), {
      images: state.theme === 'sakura' ? stoneImages : null,
    });
  }
  const dlg = $('dlg-review');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  $('review-range').max = String(review.moves.length);
  $('review-moves').innerHTML = review.moves
    .map(
      (m, i) =>
        `<li><button data-review="${i + 1}" class="${i + 1 === review.index ? 'current' : ''}">${m.seq}. ${
          m.color === BLACK ? '黑' : '白'
        } ${coordLabel(m.x, m.y)}</button></li>`
    )
    .join('');
  reviewSetIndex(review.moves.length);
  requestAnimationFrame(() => review.view.layout());
}

function reviewSetIndex(i) {
  const n = review.moves.length;
  review.index = Math.max(0, Math.min(n, i));
  $('review-range').value = String(review.index);
  const boardArr = buildReviewBoard(review.size, review.moves, review.index);
  const last = review.index > 0 ? review.moves[review.index - 1] : null;
  const atEnd = review.index === n;
  review.view.setState({
    size: review.size,
    board: boardArr,
    lastMove: last,
    winCells: atEnd && review.result?.winCells ? review.result.winCells : [],
    moves: review.moves.slice(0, review.index),
    turn: last ? (last.color === BLACK ? WHITE : BLACK) : BLACK,
    interactive: false,
    hints: false,
    showNumbers: true,
  });
  const info = last
    ? `第 ${review.index} / ${n} 手 · ${last.color === BLACK ? '黑' : '白'} ${coordLabel(last.x, last.y)}`
    : `开局 · 共 ${n} 手`;
  $('review-info').textContent = atEnd && review.result
    ? `${info} · 结果：${review.result.winner ? (review.result.winner === BLACK ? '黑棋胜' : '白棋胜') : '平局'}（${review.result.reasonText}）`
    : info;
  document.querySelectorAll('#review-moves button').forEach((b) => {
    b.classList.toggle('current', Number(b.dataset.review) === review.index);
  });
  const cur = document.querySelector('#review-moves button.current');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

function reviewStop() {
  if (review.timer) clearInterval(review.timer);
  review.timer = null;
  $('review-play').textContent = '播放';
}

function reviewTogglePlay() {
  if (review.timer) return reviewStop();
  if (review.index >= review.moves.length) reviewSetIndex(0);
  $('review-play').textContent = '暂停';
  review.timer = setInterval(() => {
    if (review.index >= review.moves.length) return reviewStop();
    reviewSetIndex(review.index + 1);
  }, 700);
}

function closeReview() {
  reviewStop();
  const dlg = $('dlg-review');
  if (dlg.open) dlg.close();
  else dlg.removeAttribute('open');
}

/* ============================ 结算弹窗 ============================ */

function maybeShowResult() {
  if (state.mode === 'local' && state.local?.result) {
    const key = `local:${state.local.startedAt}:${state.local.result.endedAt}`;
    if (state.shownResultKey === key) return;
    state.shownResultKey = key;
    showResultDialog(state.local.result, 'local');
    return;
  }
  if (state.mode === 'online' && state.snap?.game?.result) {
    const key = `online:${state.snap.id}:${state.snap.game.result.endedAt}`;
    if (state.shownResultKey === key) return;
    state.shownResultKey = key;
    showResultDialog(state.snap.game.result, 'online');
  }
}

function showResultDialog(result, mode) {
  const winnerName =
    result.winner === 0
      ? '平局'
      : `${colorText(result.winner)}${
          mode === 'online'
            ? ` · ${esc((result.winner === BLACK ? state.snap?.seats.black : state.snap?.seats.white)?.name || '')}`
            : ''
        }获胜`;
  $('result-title').textContent = result.winner === 0 ? '对局结束 · 平局' : '对局结束';
  $('result-body').innerHTML = `
    <div class="big">${winnerName}</div>
    <div>结束原因：<b>${esc(result.reasonText)}</b></div>
    <div>总手数：<b>${result.moves}</b> 手 · 用时：<b>${fmtDuration(result.durationMs)}</b></div>
    ${result.detail ? `<div>说明：${esc(result.detail)}</div>` : ''}
  `;
  const actions = $('result-actions');
  actions.innerHTML = '';
  const add = (label, cls, fn) => {
    const b = document.createElement('button');
    b.className = `btn ${cls}`;
    b.textContent = label;
    b.onclick = fn;
    actions.appendChild(b);
  };
  if (mode === 'local') {
    add('复盘', 'ghost', () => {
      closeResultDialog();
      openReview();
    });
    add('再来一局', 'primary', () => {
      closeResultDialog();
      const g = state.local;
      state.local = new LocalGame(g.rules);
      state.lastSeq = 0;
      state.shownResultKey = null;
      renderLocal();
    });
    add('返回首页', 'ghost', () => {
      closeResultDialog();
      goHome();
    });
  } else {
    add('复盘', 'ghost', () => {
      closeResultDialog();
      openReview();
    });
    add('再来一局', 'primary', () => {
      sendOnline({ t: 'rematch' });
      toast('已申请再来一局，等待对手确认', 'ok');
      closeResultDialog();
    });
    add('留在房间', 'ghost', () => closeResultDialog());
    add('退出房间', 'danger', () => {
      closeResultDialog();
      sendOnline({ t: 'leave' });
    });
  }
  add('关闭', 'ghost', () => closeResultDialog());
  const dlg = $('dlg-result');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
  }
}

function closeResultDialog() {
  const dlg = $('dlg-result');
  if (dlg.open) dlg.close();
  else dlg.removeAttribute('open');
}

/* ============================ 复制 ============================ */

async function copyText(text, okMsg = '已复制') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(okMsg, 'ok');
    return true;
  } catch {
    toast('复制失败，请手动选择文本复制', 'warn');
    return false;
  }
}

/* ============================ 事件绑定 ============================ */

function bindEvents() {
  document.querySelectorAll('.mode').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.mode === 'online' && state.backend === false) return showDeployHelp();
      openSetup(btn.dataset.mode);
    });
  });
  $('btn-setup-back').addEventListener('click', () => showView('home'));

  // 房间等待页
  $('btn-lobby-ready').addEventListener('click', () => lobbyAction('ready'));
  $('btn-lobby-rules').addEventListener('click', () => lobbyAction('rules'));
  $('btn-lobby-dissolve').addEventListener('click', () => lobbyAction('dissolve'));
  $('btn-lobby-leave').addEventListener('click', () => lobbyAction('leave'));
  $('btn-lobby-copy-code').addEventListener('click', () => lobbyAction('copy-code'));
  $('btn-lobby-copy-link').addEventListener('click', () => lobbyAction('copy-link'));
  $('lobby-seats').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (btn) lobbyAction(btn.dataset.act);
  });

  // 复盘
  $('review-close').addEventListener('click', closeReview);
  $('review-first').addEventListener('click', () => { reviewStop(); reviewSetIndex(0); });
  $('review-prev').addEventListener('click', () => { reviewStop(); reviewSetIndex(review.index - 1); });
  $('review-next').addEventListener('click', () => { reviewStop(); reviewSetIndex(review.index + 1); });
  $('review-last').addEventListener('click', () => { reviewStop(); reviewSetIndex(review.moves.length); });
  $('review-play').addEventListener('click', reviewTogglePlay);
  $('review-range').addEventListener('input', (e) => { reviewStop(); reviewSetIndex(Number(e.target.value)); });
  $('review-moves').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-review]');
    if (!btn) return;
    reviewStop();
    reviewSetIndex(Number(btn.dataset.review));
  });
  $('dlg-review').addEventListener('cancel', (e) => { e.preventDefault(); closeReview(); });

  $('btn-local').addEventListener('click', () => startLocal(state.rulesLocal));
  $('btn-ai').addEventListener('click', () => startAi(state.rulesLocal));
  $('ai-level').addEventListener('change', () => {
    const info = levelInfo(Number($('ai-level').value));
    $('ai-level-desc').textContent = info.desc;
    store.set('gomoku.aiLevel', Number($('ai-level').value));
  });
  const openLocalSettings = async () => {
    const r = await openRulesDialog('local', state.rulesLocal);
    if (r) {
      state.rulesLocal = r;
      store.set('gomoku.rulesLocal', r);
      refreshHomeBrief();
      toast('本地/人机对局设置已更新', 'ok');
    }
  };
  $('btn-local-settings').addEventListener('click', openLocalSettings);
  $('btn-ai-settings').addEventListener('click', openLocalSettings);
  $('btn-online-settings').addEventListener('click', async () => {
    const r = await openRulesDialog('online', state.rulesOnline);
    if (r) {
      state.rulesOnline = r;
      store.set('gomoku.rulesOnline', r);
    }
  });
  $('btn-create').addEventListener('click', createRoom);
  $('btn-join').addEventListener('click', () => joinRoom($('join-code').value, $('spectate-check').checked));
  $('join-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinRoom($('join-code').value, $('spectate-check').checked);
  });
  $('btn-exit').addEventListener('click', async () => {
    if (state.mode === 'local' || state.mode === 'ai') {
      const ok = await confirmAction({
        title: '退出本地对局？',
        text: '当前棋局会丢失，返回首页后需要重新开始。',
        okText: '退出',
      });
      if (ok) goHome();
      return;
    }
    if (state.mode === 'online') {
      const s = state.snap;
      if (!s) {
        goHome();
        return;
      }
      const playing = s.status === 'playing';
      const ok = await confirmAction({
        title: playing ? '退出对局？' : '离开房间？',
        text: playing
          ? '退出将按认输处理，本局判你负，座位会被释放。'
          : '离开后将释放座位，房间仍可被其他人加入。',
        okText: '退出',
        danger: true,
      });
      if (ok) sendOnline({ t: 'leave' });
    }
  });

  $('actions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act.startsWith('local-')) localAction(act);
    else onlineAction(act);
  });

  $('pending-zone').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    onlineAction(btn.dataset.act);
  });

  $('btn-copy-code').addEventListener('click', () => {
    const code = state.mode === 'online' ? state.snap?.id : '';
    if (code) copyText(code, '房间号已复制');
  });
  $('btn-copy-link').addEventListener('click', () => {
    const code = state.mode === 'online' ? state.snap?.id : '';
    if (code) copyText(`${location.origin}/?room=${code}`, '邀请链接已复制');
  });

  $('btn-theme').addEventListener('click', () => {
    const i = THEMES.indexOf(state.theme);
    state.theme = THEMES[(i + 1) % THEMES.length];
    store.set('gomoku.theme', state.theme);
    applyTheme();
  });
  $('btn-sound').addEventListener('click', () => {
    state.sound = !state.sound;
    store.set('gomoku.sound', state.sound);
    updateToolButtons();
    if (state.sound) Sound.play('place');
  });
  $('btn-hints').addEventListener('click', () => {
    state.hints = !state.hints;
    store.set('gomoku.hints', state.hints);
    updateToolButtons();
    if (state.mode === 'local') renderLocal();
    else if (state.mode === 'online') renderOnline();
  });

  // 规则弹窗
  $('rs-total').addEventListener('change', () => {
    $('rs-total-custom-wrap').classList.toggle('hidden', $('rs-total').value !== 'custom');
  });
  $('rs-colormode').addEventListener('change', () => {
    $('rs-hostcolor-wrap').classList.toggle('hidden', $('rs-colormode').value !== 'host');
  });
  $('rs-forbidden').addEventListener('change', () => {
    // 禁手与胜利条件联动，避免出现矛盾组合
    if ($('rs-forbidden').checked) {
      $('rs-draw').checked = true;
    }
  });
  $('rs-cancel').addEventListener('click', () => closeRulesDialog(null));
  $('rs-confirm').addEventListener('click', () => {
    const rules = readRulesForm();
    if ($('rs-total').value === 'custom') {
      const val = Number($('rs-total-custom').value);
      if (!Number.isFinite(val) || val < 1 || val > 120) {
        toast('自定义总时长需在 1~120 分钟之间', 'warn');
        return;
      }
    }
    closeRulesDialog(rules);
  });
  $('dlg-rules').addEventListener('cancel', (e) => {
    e.preventDefault();
    closeRulesDialog(null);
  });

  // 确认弹窗
  $('confirm-ok').addEventListener('click', () => closeConfirm(true));
  $('confirm-cancel').addEventListener('click', () => closeConfirm(false));
  $('dlg-confirm').addEventListener('cancel', (e) => {
    e.preventDefault();
    closeConfirm(false);
  });
  $('dlg-result').addEventListener('cancel', (e) => {
    e.preventDefault();
    closeResultDialog();
  });
}

function updateInviteHint() {
  const params = new URLSearchParams(location.search);
  const code = (params.get('room') || '').toUpperCase();
  if (!code) return;
  $('join-code').value = code;
  if (state.session && state.session.roomId === code) return;
  openSetup('online');
  toast(`邀请链接：房间 ${code}，填个昵称就能加入`, 'ok');
}

/* ============================ 启动 ============================ */

function boot() {
  applyTheme();
  updateToolButtons();
  const savedLevel = store.get('gomoku.aiLevel', 3);
  if ($('ai-level')) {
    $('ai-level').value = String(savedLevel);
    $('ai-level-desc').textContent = levelInfo(savedLevel).desc;
  }
  $('nickname').value = store.get('gomoku.nickname', '') || '';
  refreshHomeBrief();
  bindEvents();
  updateInviteHint();
  // 邀请链接指向别的房间时，优先处理链接而不是旧会话
  const urlRoom = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  if (state.session && urlRoom && state.session.roomId !== urlRoom) clearSession();
  if (state.session) net.connect();
  loadHeroStats();
  setInterval(loadHeroStats, 60_000);
  setInterval(updateClocks, 250);
}

boot();

// 便于调试
window.__gomoku = { state, board };
