/** Canvas 棋盘：木纹底、交叉点落子、常驻悬停虚影、最后一手标记、胜利连线高亮 */
export class BoardView {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onPlace = opts.onPlace || (() => {});
    this.stoneImages = opts.images || null;
    this.onPreview = opts.onPreview || null;
    this.checkForbidden = opts.checkForbidden || null;
    this.state = {
      size: 15,
      board: null,
      lastMove: null,
      moves: [],
      winCells: [],
      interactive: false,
      turn: 1,
      hints: true,
      showNumbers: false,
    };
    this.hover = null;
    this.preview = null;
    this.lastPointerType = null;
    this.flashPoint = null;
    this.flashUntil = 0;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.metrics = { pad: 0, cell: 0, w: 0 };
    this.texture = null;
    this.textureKey = '';

    canvas.addEventListener('pointerdown', (e) => {
      this.lastPointerType = e.pointerType || this.lastPointerType;
    });
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerleave', () => {
      if (this.hover) {
        this.hover = null;
        this.draw();
      }
    });
    canvas.addEventListener('click', (e) => this.onClick(e));
    this.resizeObserver = new ResizeObserver(() => this.layout());
    this.resizeObserver.observe(canvas.parentElement || canvas);
    window.addEventListener('resize', () => this.layout());
    this.layout();
  }

  /** 主题棋子：{1: Image, 2: Image}，传 null 回到普通棋子 */
  setImages(map) {
    this.stoneImages = map;
    this.draw();
  }

  setState(patch) {
    Object.assign(this.state, patch);
    // 悬停虚影要"一直显示"，只在落子占位或无法落子时清掉
    if (this.hover && this.state.board) {
      const { x, y } = this.hover;
      if (this.state.board[y * this.state.size + x] !== 0) this.hover = null;
    }
    if (!this.state.interactive) {
      this.hover = null;
      this.preview = null;
    } else if (this.preview && this.state.board) {
      const { x, y } = this.preview;
      if (this.state.board[y * this.state.size + x] !== 0) this.preview = null;
    }
    this.draw();
  }

  layout() {
    // 量稳定的祖先容器（.board-col / .review-board-wrap），不要量 fit-content 的包裹层：
    // 否则"包裹宽 → 画布宽 → 包裹宽"会自我收敛成越来越小
    const holder = this.canvas.closest('.board-col, .review-board-wrap') || this.canvas.parentElement;
    const rect = holder.getBoundingClientRect();
    const top = this.canvas.getBoundingClientRect().top || 0;
    const availH = Math.max(280, window.innerHeight - top - 90);
    const docW = document.documentElement.clientWidth || window.innerWidth || 360;
    const availW = Math.max(240, rect.width - 26);
    const w = Math.max(240, Math.min(availW, docW - 28, 720, availH));
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${w}px`;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(w * this.dpr);
    this.metrics.w = w;
    this.texture = null;
    this.draw();
  }

  metricsFor() {
    const w = this.metrics.w || 480;
    const size = this.state.size || 15;
    const pad = Math.max(16, w * 0.052);
    const cell = (w - pad * 2) / (size - 1);
    return { w, pad, cell, size };
  }

  color(name, fallback) {
    const v = getComputedStyle(this.canvas).getPropertyValue(name);
    return (v && v.trim()) || fallback;
  }

  /* ---------------- 木纹底板（离屏缓存） ---------------- */

  ensureTexture(w) {
    const bg = this.color('--board-bg', '#e7be8a');
    const grain = this.color('--board-grain', 'rgba(120,80,35,.10)');
    const key = `${Math.round(w)}|${bg}|${grain}`;
    if (this.texture && this.textureKey === key) return this.texture;
    const dpr = this.dpr;
    const cv = document.createElement('canvas');
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(w * dpr);
    const c = cv.getContext('2d');
    c.scale(dpr, dpr);

    c.fillStyle = bg;
    c.fillRect(0, 0, w, w);

    // 木纹：一组低透明度横向细纹 + 轻微波浪
    c.strokeStyle = grain;
    c.lineWidth = Math.max(0.5, w / 900);
    for (let i = 0; i < 90; i++) {
      const y = (i / 90) * w + ((i * 37) % 11) * 0.6;
      const amp = 1.5 + ((i * 13) % 7) * 0.5;
      c.beginPath();
      c.moveTo(0, y);
      for (let x = 0; x <= w; x += w / 6) {
        c.quadraticCurveTo(x + w / 12, y + Math.sin((x + i * 40) / 90) * amp, x + w / 6, y);
      }
      c.stroke();
    }
    // 几处淡淡的木节
    for (let i = 0; i < 3; i++) {
      const cx = (0.18 + i * 0.31) * w;
      const cy = (0.27 + i * 0.23) * w;
      const r = w * (0.018 + i * 0.004);
      const g = c.createRadialGradient(cx, cy, 0, cx, cy, r * 3);
      g.addColorStop(0, 'rgba(110,70,30,.10)');
      g.addColorStop(1, 'rgba(110,70,30,0)');
      c.fillStyle = g;
      c.beginPath();
      c.arc(cx, cy, r * 3, 0, Math.PI * 2);
      c.fill();
    }
    // 边缘略深，像一块真的木板
    const edge = c.createLinearGradient(0, 0, 0, w);
    edge.addColorStop(0, 'rgba(0,0,0,.06)');
    edge.addColorStop(0.12, 'rgba(0,0,0,0)');
    edge.addColorStop(0.88, 'rgba(0,0,0,0)');
    edge.addColorStop(1, 'rgba(0,0,0,.05)');
    c.fillStyle = edge;
    c.fillRect(0, 0, w, w);

    this.texture = cv;
    this.textureKey = key;
    return cv;
  }

  /* ---------------- 绘制 ---------------- */

  draw() {
    const ctx = this.ctx;
    const { w, pad, cell, size } = this.metricsFor();
    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, w);

    const tex = this.ensureTexture(w);
    ctx.drawImage(tex, 0, 0, w, w);

    const lineColor = this.color('--board-line', 'rgba(74,50,20,.55)');
    const starColor = this.color('--board-star', 'rgba(60,40,15,.75)');

    // 网格
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = Math.max(0.6, w / 720);
    ctx.beginPath();
    for (let i = 0; i < size; i++) {
      const p = Math.round((pad + i * cell) * 2) / 2;
      ctx.moveTo(pad, p);
      ctx.lineTo(pad + (size - 1) * cell, p);
      ctx.moveTo(p, pad);
      ctx.lineTo(p, pad + (size - 1) * cell);
    }
    ctx.stroke();

    // 星位
    ctx.fillStyle = starColor;
    for (const [sx, sy] of this.starPoints(size)) {
      ctx.beginPath();
      ctx.arc(pad + sx * cell, pad + sy * cell, Math.max(1.8, cell * 0.075), 0, Math.PI * 2);
      ctx.fill();
    }

    const board = this.state.board;
    if (board) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const v = board[y * size + x];
          if (v) this.drawStone(ctx, pad + x * cell, pad + y * cell, cell, v);
        }
      }
      const lm = this.state.lastMove;
      if (lm) {
        const cx = pad + lm.x * cell;
        const cy = pad + lm.y * cell;
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(2, cell * 0.115), 0, Math.PI * 2);
        ctx.fillStyle = this.color('--last-move', '#c0392b');
        ctx.fill();
      }
      const win = this.state.winCells || [];
      if (win.length) {
        ctx.save();
        ctx.strokeStyle = this.color('--win', 'rgba(40,120,70,.85)');
        ctx.lineWidth = Math.max(2.5, cell * 0.13);
        ctx.lineCap = 'round';
        ctx.globalAlpha = 0.75;
        const a = win[0];
        const b = win[win.length - 1];
        ctx.beginPath();
        ctx.moveTo(pad + a[0] * cell, pad + a[1] * cell);
        ctx.lineTo(pad + b[0] * cell, pad + b[1] * cell);
        ctx.stroke();
        ctx.restore();
      }
      if (this.state.showNumbers) {
        ctx.save();
        ctx.font = `${Math.max(8, cell * 0.4)}px ui-monospace, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        (this.state.moves || []).forEach((m) => {
          ctx.fillStyle = m.color === 1 ? 'rgba(255,255,255,.7)' : 'rgba(30,28,24,.65)';
          ctx.fillText(String(m.seq), pad + m.x * cell, pad + m.y * cell);
        });
        ctx.restore();
      }
    }

    // 触摸预览：点一下先显示虚子，再点同一个点才落子
    if (this.preview && this.state.interactive && board) {
      const { x, y } = this.preview;
      if (board[y * size + x] === 0) {
        const cx = pad + x * cell;
        const cy = pad + y * cell;
        ctx.save();
        ctx.globalAlpha = 0.55;
        this.drawStone(ctx, cx, cy, cell, this.state.turn);
        ctx.restore();
        ctx.save();
        ctx.strokeStyle = this.color('--accent', '#6d4a2f');
        ctx.lineWidth = Math.max(1.6, cell * 0.07);
        ctx.beginPath();
        ctx.arc(cx, cy, cell * 0.45, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 悬停：一直显示，直到鼠标移出或该点被占用
    if (this.hover && this.state.interactive && board) {
      const { x, y } = this.hover;
      if (board[y * size + x] === 0) {
        const cx = pad + x * cell;
        const cy = pad + y * cell;
        const verdict = this.checkForbidden ? this.checkForbidden(x, y, this.state.turn) : null;
        if (verdict && verdict.forbidden) {
          ctx.save();
          ctx.strokeStyle = this.color('--danger', '#a63b2f');
          ctx.lineWidth = Math.max(1.6, cell * 0.07);
          ctx.beginPath();
          ctx.moveTo(cx - cell * 0.22, cy - cell * 0.22);
          ctx.lineTo(cx + cell * 0.22, cy + cell * 0.22);
          ctx.moveTo(cx + cell * 0.22, cy - cell * 0.22);
          ctx.lineTo(cx - cell * 0.22, cy + cell * 0.22);
          ctx.stroke();
          ctx.restore();
        } else if (this.state.hints !== false) {
          ctx.save();
          ctx.globalAlpha = 0.5;
          this.drawStone(ctx, cx, cy, cell, this.state.turn);
          ctx.restore();
        }
        // 落点十字辅助线，让"准备下的位置"更清楚
        ctx.save();
        ctx.strokeStyle = this.color('--hover-mark', 'rgba(60,40,15,.35)');
        ctx.lineWidth = 1;
        const rr = cell * 0.52;
        ctx.beginPath();
        ctx.moveTo(cx - rr, cy);
        ctx.lineTo(cx - rr * 0.62, cy);
        ctx.moveTo(cx + rr * 0.62, cy);
        ctx.lineTo(cx + rr, cy);
        ctx.moveTo(cx, cy - rr);
        ctx.lineTo(cx, cy - rr * 0.62);
        ctx.moveTo(cx, cy + rr * 0.62);
        ctx.lineTo(cx, cy + rr);
        ctx.stroke();
        ctx.restore();
      }
    }

    if (this.flashPoint && Date.now() < this.flashUntil) {
      const cx = pad + this.flashPoint.x * cell;
      const cy = pad + this.flashPoint.y * cell;
      ctx.save();
      ctx.strokeStyle = this.color('--danger', '#a63b2f');
      ctx.lineWidth = Math.max(1.6, cell * 0.07);
      ctx.beginPath();
      ctx.arc(cx, cy, cell * 0.4, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      requestAnimationFrame(() => this.draw());
    }
  }

  drawStone(ctx, cx, cy, cell, color) {
    const r = cell * 0.43;
    const img = this.stoneImages && this.stoneImages[color];
    if (img && img.complete && img.naturalWidth) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(img, cx - r, cy - r, r * 2, r * 2);
      ctx.restore();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(90, 60, 70, 0.35)';
      ctx.lineWidth = Math.max(0.8, cell * 0.025);
      ctx.stroke();
      return;
    }
    ctx.save();
    // 阴影：更像落在木板上
    ctx.beginPath();
    ctx.arc(cx + r * 0.08, cy + r * 0.12, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(40,25,10,.16)';
    ctx.fill();

    if (color === 1) {
      const grad = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.1, cx, cy, r);
      grad.addColorStop(0, '#4a4a4d');
      grad.addColorStop(0.55, '#232326');
      grad.addColorStop(1, '#121214');
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.4)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
    } else {
      const grad = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.1, cx, cy, r);
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.7, '#f4f2ec');
      grad.addColorStop(1, '#e0ddd4');
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = 'rgba(120,112,98,.55)';
      ctx.lineWidth = 0.9;
      ctx.stroke();
    }
    ctx.restore();
  }

  starPoints(size) {
    if (size >= 19) {
      const e = 3;
      const c = Math.floor(size / 2);
      return [
        [e, e],
        [size - 1 - e, e],
        [e, size - 1 - e],
        [size - 1 - e, size - 1 - e],
        [c, c],
      ];
    }
    if (size === 15) {
      return [
        [3, 3],
        [11, 3],
        [3, 11],
        [11, 11],
        [7, 7],
      ];
    }
    if (size === 13) {
      return [
        [3, 3],
        [9, 3],
        [3, 9],
        [9, 9],
        [6, 6],
      ];
    }
    return [
      [2, 2],
      [6, 2],
      [2, 6],
      [6, 6],
      [4, 4],
    ];
  }

  pointToCell(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const { pad, cell, size } = this.metricsFor();
    const scale = this.metrics.w / rect.width || 1;
    const x = (clientX - rect.left) * scale;
    const y = (clientY - rect.top) * scale;
    const gx = Math.round((x - pad) / cell);
    const gy = Math.round((y - pad) / cell);
    if (gx < 0 || gy < 0 || gx >= size || gy >= size) return null;
    const dx = Math.abs(x - (pad + gx * cell));
    const dy = Math.abs(y - (pad + gy * cell));
    if (dx > cell * 0.62 || dy > cell * 0.62) return null;
    return { x: gx, y: gy };
  }

  onMove(e) {
    if (!this.state.interactive) {
      if (this.hover) {
        this.hover = null;
        this.draw();
      }
      return;
    }
    const cell = this.pointToCell(e.clientX, e.clientY);
    const same = (cell && this.hover && cell.x === this.hover.x && cell.y === this.hover.y) || (!cell && !this.hover);
    if (same) return;
    this.hover = cell;
    this.draw();
  }

  isTouchLike() {
    if (this.lastPointerType) return this.lastPointerType === 'touch';
    return window.matchMedia && window.matchMedia('(hover: none)').matches;
  }

  onClick(e) {
    if (!this.state.interactive) return;
    const cell = this.pointToCell(e.clientX, e.clientY);
    if (!cell) return;
    if (!this.isTouchLike()) {
      this.onPlace(cell.x, cell.y);
      return;
    }
    // 触摸端：第一次点选预览，第二次点同一点确认落子
    if (this.preview && this.preview.x === cell.x && this.preview.y === cell.y) {
      this.preview = null;
      this.draw();
      this.onPlace(cell.x, cell.y);
      return;
    }
    this.preview = { x: cell.x, y: cell.y };
    this.draw();
    if (this.onPreview) this.onPreview(cell);
  }

  clearPreview() {
    if (!this.preview) return;
    this.preview = null;
    this.draw();
  }

  getPreview() {
    return this.preview;
  }

  flash(x, y) {
    this.flashPoint = { x, y };
    this.flashUntil = Date.now() + 900;
    this.draw();
  }

  destroy() {
    this.resizeObserver?.disconnect();
  }
}
