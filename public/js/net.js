/**
 * WebSocket 客户端：自动重连 + 心跳 + 静默断连看门狗 + 握手期消息队列
 *
 * 公网/隧道环境下常见两种"假在线"：
 *  1) 浏览器还认为 readyState=OPEN，但链路其实已经断了（NAT/隧道超时）；
 *  2) 网络闪断后重连成功但状态没同步。
 * 这里用「最近一次收到消息的时间」做看门狗：超过阈值就主动重建连接，
 * 重连后由上层发 resume 恢复房间与棋局。
 */
const PING_MS = 15_000; // 主动心跳间隔
const WATCHDOG_MS = 5_000; // 看门狗轮询
const SOFT_TIMEOUT_MS = 22_000; // 这么久没收到任何消息 → 补发一次 ping
const HARD_TIMEOUT_MS = 45_000; // 还没动静 → 判定假在线，强制重连

export class NetClient {
  constructor({ onMessage, onOpen, onClose, onStatus } = {}) {
    this.onMessage = onMessage || (() => {});
    this.onOpen = onOpen || (() => {});
    this.onClose = onClose || (() => {});
    this.onStatus = onStatus || (() => {});
    this.ws = null;
    this.attempt = 0;
    this.manualClose = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.watchdogTimer = null;
    this.status = 'idle';
    this.queue = [];
    this.lastInbound = 0;
    this.openedAt = 0;
    this.everConnected = false;
    this.bindNetworkEvents();
  }

  url() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}/ws`;
  }

  setStatus(s, detail = '') {
    if (this.status === s && !detail) return;
    this.status = s;
    this.onStatus(s, detail);
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1);
  }

  bindNetworkEvents() {
    const kick = () => {
      if (this.manualClose) return;
      if (this.isOpen()) this.send({ t: 'ping', ts: Date.now() });
      else this.connect();
    };
    window.addEventListener('online', kick);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') kick();
    });
  }

  connect() {
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    this.manualClose = false;
    this.setStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(this.url());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.openedAt = Date.now();
      this.lastInbound = Date.now();
      this.attempt = 0;
      this.setStatus('open');
      this.onOpen();
      this.startTimers();
      this.flush();
    };
    ws.onmessage = (ev) => {
      this.lastInbound = Date.now();
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.onMessage(msg);
    };
    ws.onclose = () => {
      this.stopTimers();
      if (this.ws !== ws) return; // 旧连接的回调，忽略
      this.ws = null;
      this.setStatus(this.manualClose ? 'closed' : 'offline');
      this.onClose();
      if (!this.manualClose) this.scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  startTimers() {
    this.stopTimers();
    this.pingTimer = setInterval(() => {
      if (this.isOpen()) this.send({ t: 'ping', ts: Date.now() });
    }, PING_MS);
    this.watchdogTimer = setInterval(() => {
      if (!this.isOpen()) return;
      const idle = Date.now() - this.lastInbound;
      if (idle > HARD_TIMEOUT_MS) {
        // 假在线：主动丢掉连接，走重连 + resume
        this.forceReconnect('watchdog');
      } else if (idle > SOFT_TIMEOUT_MS) {
        this.send({ t: 'ping', ts: Date.now() });
      }
    }, WATCHDOG_MS);
  }

  stopTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.pingTimer = null;
    this.watchdogTimer = null;
  }

  forceReconnect(reason) {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.stopTimers();
    this.setStatus('offline', reason);
    this.onClose();
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.manualClose) return;
    const base = Math.min(10_000, 500 * Math.pow(1.8, this.attempt++));
    const delay = base * (0.7 + Math.random() * 0.6); // 抖动，避免两端同时重连
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** 连接握手期间的消息先入队，避免刚打开页面就点击操作导致指令丢失 */
  send(obj) {
    if (this.isOpen()) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    if (this.ws && this.ws.readyState === 0) {
      this.queue.push(obj);
      return true;
    }
    return false;
  }

  flush() {
    if (!this.queue.length) return;
    const pending = this.queue.splice(0, this.queue.length);
    for (const obj of pending) {
      if (this.isOpen()) this.ws.send(JSON.stringify(obj));
    }
  }

  close() {
    this.manualClose = true;
    this.stopTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.setStatus('closed');
  }
}
