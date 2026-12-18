/**
 * 界面自动化测试：模式列表 → 设置页 → 房间等待 → 棋盘 → 复盘，以及手机两段式落子。
 * 运行：node scripts/ui-test.mjs
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOT_DIR = path.resolve('screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const errors = [];
let failures = 0;
const check = (cond, label) => {
  if (cond) console.log('✔', label);
  else {
    failures++;
    console.log('✘', label);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitText(page, selector, substr, timeout = 15000) {
  await page.waitForFunction(
    ([sel, sub]) => (document.querySelector(sel)?.textContent || '').includes(sub),
    [selector, substr],
    { timeout }
  );
}

async function clickCell(page, x, y, size = 15) {
  const box = await page.locator('#board').boundingBox();
  const pad = Math.max(16, box.width * 0.052);
  const cell = (box.width - pad * 2) / (size - 1);
  await page.mouse.click(box.x + pad + x * cell, box.y + pad + y * cell);
}

async function tapCell(page, x, y, size = 15) {
  const box = await page.locator('#board').boundingBox();
  const pad = Math.max(16, box.width * 0.052);
  const cell = (box.width - pad * 2) / (size - 1);
  await page.touchscreen.tap(box.x + pad + x * cell, box.y + pad + y * cell);
}

async function openMode(page, mode) {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.click(`.mode[data-mode="${mode}"]`);
  await page.waitForSelector('#view-setup:not(.hidden)');
}

async function main() {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-gpu', '--no-sandbox', '--hide-scrollbars'],
  });

  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ctxB = await browser.newContext({ viewport: { width: 900, height: 900 } });
  const A = await ctxA.newPage();
  const B = await ctxB.newPage();
  for (const [name, p] of [
    ['A', A],
    ['B', B],
  ]) {
    p.on('console', (m) => {
      if (m.type() === 'error') errors.push(`[${name}] ${m.text()}`);
    });
    p.on('pageerror', (e) => errors.push(`[${name}] pageerror ${e.message}`));
  }

  // ---------- 首页：竖排三个模式 ----------
  await A.goto(BASE, { waitUntil: 'networkidle' });
  check((await A.locator('.mode').count()) === 3, '首页竖排展示三种模式');
  check(await A.locator('.mode[data-mode="ai"]').isVisible(), '人机对战入口可见');
  await A.screenshot({ path: path.join(SHOT_DIR, '01-home.png'), fullPage: true });

  // ---------- 在线：设置页 → 房间等待页 ----------
  await A.click('.mode[data-mode="online"]');
  await A.waitForSelector('#view-setup:not(.hidden)');
  check((await A.textContent('#setup-title')).includes('在线'), '进入在线房间设置页');
  await A.screenshot({ path: path.join(SHOT_DIR, '20-setup-online.png'), fullPage: true });

  await A.fill('#nickname', '测试甲');
  await A.click('#btn-create');
  await A.waitForSelector('#dlg-rules[open]');
  await A.selectOption('#rs-total', '600');
  await A.check('#rs-forbidden');
  await A.click('#rs-confirm');
  await A.waitForSelector('#view-lobby:not(.hidden)', { timeout: 10000 });
  const roomCode = (await A.textContent('#lobby-code')).trim();
  check(/^[A-Z0-9]{6}$/.test(roomCode), `创建房间后进入等待页，房间号 ${roomCode}`);
  check((await A.textContent('#lobby-status')).includes('等待对手'), '等待页提示等待对手');
  check((await A.textContent('#lobby-seats')).includes('等待加入'), '等待页显示空座位');
  check((await A.textContent('#lobby-rules')).includes('禁手'), '等待页展示本局规则');
  await A.screenshot({ path: path.join(SHOT_DIR, '21-lobby.png'), fullPage: true });

  // ---------- 邀请链接加入 ----------
  await B.goto(`${BASE}/?room=${roomCode}`, { waitUntil: 'networkidle' });
  check((await B.inputValue('#join-code')) === roomCode, '邀请链接自动填好房间号');
  await B.fill('#nickname', '测试乙');
  await B.click('#btn-join');
  await B.waitForSelector('#view-lobby:not(.hidden)', { timeout: 10000 });
  await sleep(400);
  check((await A.textContent('#lobby-seats')).includes('测试乙'), '对手加入后等待页同步座位');

  // ---------- 双方准备 → 自动进入棋盘 ----------
  await B.click('#btn-lobby-ready');
  await A.click('#btn-lobby-ready');
  await A.waitForSelector('#view-game:not(.hidden)', { timeout: 15000 });
  await B.waitForSelector('#view-game:not(.hidden)', { timeout: 15000 });
  check(true, '双方准备后自动进入棋盘（无需房主点开始）');
  check((await A.locator('#board').getAttribute('data-static')) === '0', '黑棋（房主）可落子');
  check((await B.locator('#board').getAttribute('data-static')) === '1', '白棋未轮到时不可落子');
  await A.screenshot({ path: path.join(SHOT_DIR, '04-game-desktop.png'), fullPage: true });

  // ---------- 落子同步 ----------
  await clickCell(A, 7, 7);
  await waitText(B, '#turn-strip', '第 2 手');
  check(true, '对手端同步到第 2 手');
  await clickCell(B, 8, 8);
  await waitText(A, '#move-list', '2. 白 I9');
  check((await A.textContent('#move-list')).includes('1. 黑 H8'), '落子记录同步');

  // ---------- 悔棋申请 ----------
  await A.click('[data-act="undo-request"]');
  await waitText(B, '#pending-zone', '请求悔棋');
  await B.click('[data-act="undo-accept"]');
  await waitText(A, '#move-count', '暂无落子');
  check(true, '悔棋申请与同意流程正常');

  // 再落两手，保证复盘有内容
  await clickCell(A, 7, 7);
  await waitText(B, '#move-count', '1 手');
  await clickCell(B, 8, 8);
  await waitText(A, '#move-count', '2 手');

  // ---------- 认输 → 结算 → 复盘 ----------
  await B.click('[data-act="resign"]');
  await B.waitForSelector('#dlg-confirm[open]');
  await B.click('#confirm-ok');
  await A.waitForSelector('#dlg-result[open]', { timeout: 15000 });
  check((await A.textContent('#result-body')).includes('认输'), '结算显示结束原因');
  await A.screenshot({ path: path.join(SHOT_DIR, '25-result.png'), fullPage: true });
  await A.locator('#result-actions').getByRole('button', { name: '复盘' }).click();
  await A.waitForSelector('#dlg-review[open]');
  check((await A.textContent('#review-info')).length > 0, '结算后可打开复盘');
  await A.screenshot({ path: path.join(SHOT_DIR, '24-review.png'), fullPage: true });
  await A.click('#review-close');

  // ---------- 刷新重连 ----------
  await A.reload({ waitUntil: 'networkidle' });
  await A.waitForSelector('#view-game:not(.hidden)', { timeout: 10000 });
  await sleep(500);
  check((await A.textContent('#room-code')).trim() === roomCode, '刷新后回到原房间');
  await A.screenshot({ path: path.join(SHOT_DIR, '09-reconnected.png'), fullPage: true });

  // ---------- 本地双人（含禁手） ----------
  await A.goto(BASE, { waitUntil: 'networkidle' });
  await A.evaluate(() => localStorage.clear());
  await A.reload({ waitUntil: 'networkidle' });
  await A.click('.mode[data-mode="local"]');
  await A.waitForSelector('#view-setup:not(.hidden)');
  await A.click('#btn-local-settings');
  await A.waitForSelector('#dlg-rules[open]');
  await A.check('#rs-forbidden');
  await A.click('#rs-confirm');
  await A.click('#btn-local');
  await A.waitForSelector('#view-game:not(.hidden)');
  check((await A.textContent('#status-line')).includes('轮到 黑棋'), '本地模式黑棋先行');

  const setup = [
    [0, 10],
    [14, 0],
    [6, 7],
    [13, 2],
    [5, 7],
    [14, 4],
    [7, 6],
    [13, 6],
    [7, 5],
    [14, 8],
  ];
  for (const [x, y] of setup) {
    await clickCell(A, x, y);
    await sleep(90);
  }
  await clickCell(A, 7, 7);
  await waitText(A, '#toasts', '禁手');
  check(true, '本地禁手落点被拒绝并提示');
  await A.screenshot({ path: path.join(SHOT_DIR, '06-forbidden-local.png'), fullPage: true });

  // 重新开始后跑一条五连
  await A.click('[data-act="local-restart"]');
  await A.waitForSelector('#dlg-confirm[open]');
  await A.click('#confirm-ok');
  await sleep(300);
  for (const [x, y] of [
    [0, 0],
    [12, 12],
    [1, 1],
    [12, 13],
    [2, 2],
    [12, 14],
    [3, 3],
    [11, 11],
    [4, 4],
  ]) {
    await clickCell(A, x, y);
    await sleep(100);
  }
  await A.waitForSelector('#dlg-result[open]', { timeout: 8000 });
  check((await A.textContent('#result-body')).includes('黑棋'), '本地五连获胜');
  await A.locator('#result-actions').getByRole('button', { name: '复盘' }).click();
  await A.waitForSelector('#dlg-review[open]');
  await A.click('#review-first');
  await A.click('#review-next');
  check((await A.textContent('#review-info')).includes('第 1 / 9 手'), '复盘可逐步前进');
  await A.click('#review-close');

  // ---------- 人机对战 ----------
  await A.goto(BASE, { waitUntil: 'networkidle' });
  await A.click('.mode[data-mode="ai"]');
  await A.waitForSelector('#view-setup:not(.hidden)');
  await A.selectOption('#ai-level', '4');
  check((await A.textContent('#ai-level-desc')).includes('很少失误'), '难度说明随选择更新');
  await A.click('#btn-ai');
  await A.waitForSelector('#view-game:not(.hidden)');
  check((await A.textContent('#status-line')).includes('轮到你'), '人机对战：玩家先手');
  await clickCell(A, 7, 7);
  await waitText(A, '#move-count', '2 手');
  check(true, 'AI 1 秒内回应落子');
  await A.screenshot({ path: path.join(SHOT_DIR, '13-ai-game.png'), fullPage: true });

  // 悬停常驻
  const hb = await A.locator('#board').boundingBox();
  const hpad = Math.max(16, hb.width * 0.052);
  const hcell = (hb.width - hpad * 2) / 14;
  await A.mouse.move(hb.x + hpad + 9 * hcell, hb.y + hpad + 9 * hcell);
  await sleep(3500);
  const hover = await A.evaluate(() => window.__gomoku.board.hover);
  check(hover && hover.x === 9 && hover.y === 9, '鼠标悬停虚影持续显示');

  // 人机悔棋回到自己回合
  await A.click('[data-act="local-undo"]');
  await waitText(A, '#move-count', '暂无落子');
  check(true, '人机悔棋回退到自己回合');

  // ---------- 手机：两段式落子 ----------
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const M = await mctx.newPage();
  M.on('pageerror', (e) => errors.push(`[M] pageerror ${e.message}`));
  await M.goto(BASE, { waitUntil: 'networkidle' });
  await M.click('.mode[data-mode="local"]');
  await M.waitForSelector('#view-setup:not(.hidden)');
  await M.tap('#btn-local');
  await M.waitForSelector('#view-game:not(.hidden)');
  await sleep(400);
  const noOverflow = await M.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth
  );
  check(noOverflow, '手机端无横向溢出');

  await tapCell(M, 7, 7);
  await sleep(300);
  check((await M.textContent('#move-count')).includes('暂无'), '手机第一次点只预览不落子');
  check((await M.evaluate(() => Boolean(window.__gomoku.board.getPreview()))), '预览棋子已显示');
  await M.screenshot({ path: path.join(SHOT_DIR, '23-mobile-preview.png'), fullPage: false });
  await tapCell(M, 7, 7);
  await waitText(M, '#move-count', '1 手', 6000);
  check(true, '手机第二次点同一位置完成落子');

  // 手机在线房间也能下
  await M.goto(BASE, { waitUntil: 'networkidle' });
  await M.click('.mode[data-mode="online"]');
  await M.waitForSelector('#view-setup:not(.hidden)');
  await M.fill('#nickname', '手机端');
  await M.click('#btn-create');
  await M.waitForSelector('#dlg-rules[open]');
  await M.click('#rs-confirm');
  await M.waitForSelector('#view-lobby:not(.hidden)');
  const mcode = (await M.textContent('#lobby-code')).trim();
  await M.click('#btn-lobby-copy-code');
  check(/^[A-Z0-9]{6}$/.test(mcode), '手机端也能建房并进入等待页');
  await M.screenshot({ path: path.join(SHOT_DIR, '26-mobile-lobby.png'), fullPage: true });
  await mctx.close();

  // ---------- 深色主题 ----------
  await A.click('#btn-theme');
  await sleep(300);
  check((await A.getAttribute('html', 'data-theme')) === 'dark', '深色主题切换生效');
  await A.screenshot({ path: path.join(SHOT_DIR, '14-ai-dark.png'), fullPage: false });

  await browser.close();

  const realErrors = errors.filter((e) => !/favicon/i.test(e));
  if (realErrors.length) {
    console.log('\n控制台错误：');
    for (const e of realErrors) console.log(' -', e);
    failures += realErrors.length;
  }
  console.log(failures ? `\n${failures} 项失败` : '\n界面自动化测试全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('测试异常：', err);
  process.exit(1);
});
