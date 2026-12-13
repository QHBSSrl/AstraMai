/**
 * 把四个 Vela 项目和 Flutter 的版本号统一改成指定版本。
 *
 * ── 版本约定 ────────────────────────────────────────────────────
 *
 *   已发布   干净数字          0.1.4
 *   开发中   X.Y.ZdebugN      0.1.5debug1
 *
 * 发布前用这个脚本把版本推上去，避免手改四个 manifest 漏一个。
 *
 * 用法：
 *     node scripts/bump-version.mjs 0.1.5
 *     node scripts/bump-version.mjs 0.1.5 --debug 1
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

const versionArg = process.argv[2];
const debugIndex = process.argv.indexOf('--debug');
const debugN = debugIndex >= 0 ? Number(process.argv[debugIndex + 1]) || 1 : 0;

if (!versionArg || !/^\d+\.\d+\.\d+$/.test(versionArg)) {
  console.error('用法：node scripts/bump-version.mjs <X.Y.Z> [--debug N]');
  process.exit(1);
}

/** 发布号带 debug 后缀（开发包），但没有时就是正式号。 */
const versionName = debugN > 0 ? `${versionArg}debug${debugN}` : versionArg;

/**
 * versionCode 规则：**主×1000000 + 次×10000 + 修订×100**。
 *
 * 对照历史：0.1.4 的 versionCode 是 **10400**。
 *
 *     0×1000000 + 1×10000 + 4×100 = 10400   ✅
 *
 * ⚠️ 我第一版写成 `主×10000 + 次×100 + 修订`，算出 **105** ——
 * 比 10400 小，设备会判成降级直接拒绝安装。这种错在发版时最难发现
 * （构建成功、包也能生成，就是装不上），所以公式钉在这里并写明对照。
 *
 * debug 包 +1，保证比同版本正式包大。
 */
const [x, y, z] = versionArg.split('.').map(Number);
const versionCode = x * 1000000 + y * 10000 + z * 100 + (debugN > 0 ? 1 : 0);

console.log(`  目标版本 ${versionName}（versionCode ${versionCode}）\n`);

/* ── Vela 四个项目 ─────────────────────────────────────────────── */
for (const project of ['vela', 'vela-watch', 'vela-band', 'vela-bandpro']) {
  const file = join(ROOT, 'apps', project, 'src', 'manifest.json');
  let m;
  try {
    m = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    console.log(`  ⚠️ ${project} 读不到 manifest，跳过`);
    continue;
  }
  const before = `${m.versionName}(${m.versionCode})`;
  m.versionName = versionName;
  m.versionCode = versionCode;
  writeFileSync(file, JSON.stringify(m, null, 2) + '\n', 'utf8');
  console.log(`  ✔ ${project.padEnd(14)} ${before} → ${versionName}(${versionCode})`);
}

/* ── Flutter ───────────────────────────────────────────────────── */
const pubspec = join(ROOT, 'apps', 'flutter', 'pubspec.yaml');
let text = readFileSync(pubspec, 'utf8');
const flutterVersion = `${versionArg}+${versionCode}`;
if (/^version:.*$/m.test(text)) {
  const before = text.match(/^version:.*$/m)[0];
  text = text.replace(/^version:.*$/m, `version: ${flutterVersion}`);
  writeFileSync(pubspec, text, 'utf8');
  console.log(`  ✔ flutter        ${before.trim()} → version: ${flutterVersion}`);
}

/* ── 站点兜底 ──────────────────────────────────────────────────── */
/*
 * 站点在拿不到 release manifest 时会用这里的硬编码值。
 * 不改的话，发布后首页会显示旧版本号。
 */
const siteRelease = join(ROOT, 'apps', 'site-v2', 'src', 'lib', 'release.ts');
try {
  let s = readFileSync(siteRelease, 'utf8');
  s = s.replace(/version:\s*'[^']*'/, `version: '${versionArg}'`);
  writeFileSync(siteRelease, s, 'utf8');
  console.log(`  ✔ site-v2 兜底版本 → ${versionArg}`);
} catch {
  console.log('  · site-v2 兜底没找到，跳过');
}

console.log('\n  改完记得重新构建：npm run collect');
