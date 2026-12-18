// 生成纯静态站点目录 dist/：public/* + shared/ → 可直接丢到 GitHub Pages / Vercel / Netlify
// 用法：node scripts/build-static.mjs
import { cpSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(path.join(root, 'public'), dist, { recursive: true });
cpSync(path.join(root, 'shared'), path.join(dist, 'shared'), { recursive: true });

if (!existsSync(path.join(dist, 'index.html')) || !existsSync(path.join(dist, 'shared', 'rules.js'))) {
  console.error('构建失败：dist 缺少 index.html 或 shared/rules.js');
  process.exit(1);
}
console.log('dist/ 已生成（public → dist，shared → dist/shared）');
