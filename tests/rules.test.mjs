import assert from 'node:assert/strict';
import { createBoard, idx, BLACK, WHITE, evaluateBlackMove, findWin, normalizeRules } from '../shared/rules.js';

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log('✔', name);
  } catch (err) {
    failures++;
    console.log('✘', name, '\n   ', err.message);
  }
}

const S = 15;
const put = (b, pts, c = BLACK) => pts.forEach(([x, y]) => (b[idx(S, x, y)] = c));

t('黑棋长连禁手', () => {
  const b = createBoard(S);
  put(b, [[3, 7], [4, 7], [5, 7], [6, 7], [7, 7]]);
  const r = evaluateBlackMove(b, S, 8, 7);
  assert.equal(r.forbidden, true);
  assert.equal(r.reason, 'overline');
});

t('双三禁手', () => {
  const b = createBoard(S);
  put(b, [[6, 7], [5, 7], [7, 6], [7, 5]]);
  const r = evaluateBlackMove(b, S, 7, 7);
  assert.equal(r.reason, 'double-three');
  assert.equal(r.threes, 2);
});

t('双四禁手', () => {
  const b = createBoard(S);
  put(b, [[5, 7], [6, 7], [8, 7], [7, 5], [7, 6], [7, 8]]);
  const r = evaluateBlackMove(b, S, 7, 7);
  assert.equal(r.reason, 'double-four');
});

t('单四合法', () => {
  const b = createBoard(S);
  put(b, [[5, 7], [6, 7], [8, 7]]);
  assert.equal(evaluateBlackMove(b, S, 7, 7).forbidden, false);
});

t('四三合法（不算双四）', () => {
  const b = createBoard(S);
  put(b, [[5, 7], [6, 7], [8, 7], [7, 9], [7, 10]]);
  const r = evaluateBlackMove(b, S, 7, 7);
  assert.equal(r.forbidden, false);
});

t('被堵死的三不算活三', () => {
  const b = createBoard(S);
  put(b, [[4, 7], [5, 7], [6, 7]]);
  b[idx(S, 3, 7)] = WHITE;
  assert.equal(evaluateBlackMove(b, S, 7, 7).threes, 0);
});

t('成五优先于禁手', () => {
  const b = createBoard(S);
  put(b, [[3, 7], [4, 7], [5, 7], [6, 7]]);
  const r = evaluateBlackMove(b, S, 7, 7);
  assert.equal(r.forbidden, false);
});

t('白棋长连算胜（RIF）', () => {
  const b = createBoard(S);
  put(b, [[3, 7], [4, 7], [5, 7], [6, 7], [7, 7]], WHITE);
  b[idx(S, 8, 7)] = WHITE;
  assert.ok(findWin(b, S, 8, 7, WHITE, { forbidden: true, winRule: 'exact5' }));
});

t('黑棋在禁手规则下长连不算胜', () => {
  const b = createBoard(S);
  put(b, [[3, 7], [4, 7], [5, 7], [6, 7], [7, 7], [8, 7]]);
  assert.equal(findWin(b, S, 8, 7, BLACK, { forbidden: true, winRule: 'exact5' }), null);
  assert.ok(findWin(b, S, 8, 7, BLACK, { forbidden: false, winRule: 'free' }));
});

t('斜向五连判胜', () => {
  const b = createBoard(S);
  put(b, [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5]]);
  assert.ok(findWin(b, S, 5, 5, BLACK, { winRule: 'free' }));
});

t('规则归一化：禁手开启时 winRule 生效', () => {
  assert.equal(normalizeRules({ forbidden: true, winRule: 'exact5' }).winRule, 'exact5');
  assert.equal(normalizeRules({ forbidden: true }).winRule, 'exact5');
  assert.equal(normalizeRules({}).winRule, 'free');
});

if (failures) {
  console.error(`\n${failures} 个用例失败`);
  process.exit(1);
}
console.log('\n规则测试全部通过');
