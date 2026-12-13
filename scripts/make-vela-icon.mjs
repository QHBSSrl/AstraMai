/**
 * 生成 Vela 应用图标（多尺寸 PNG）。
 *
 * 画的是 **ORhythm 的 O 字标**：深色圆形底 + 品牌品红的圆环，
 * 环的右上留一个缺口 —— 像一个唱片/节拍标记，不至于看着像"加载中"的圆圈。
 *
 * ── 为什么输出多个尺寸 ──────────────────────────────────────────────
 *
 * `manifest.json` 里的 `icon` 是必填项，指向不存在的文件会构建失败，
 * 所以 192×192 是必须的（也是手表上的实际显示尺寸）。
 * 但应用商店上传时通常还要单独交一张大图，所以常见的几个尺寸都生成，
 * 交审核时挑对应的那张。
 *
 * 图形是程序化画的（距离场 + 抗锯齿），放大不会糊。
 *
 * 用法：
 *   node scripts/make-vela-icon.mjs          生成全部尺寸
 *   node scripts/make-vela-icon.mjs 1024     只生成某一个尺寸
 */

import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
/** manifest 引用的那张，尺寸固定 192。 */
const ICON_DIR = resolve(HERE, '../apps/vela/src/common');
/** 给商店用的额外尺寸放这里，不打进包。 */
const STORE_DIR = resolve(HERE, '../assets/icon');

/** 品牌色，和界面里的粉一致（#ff5f9e）。 */
const BACKGROUND = [0x0a, 0x0e, 0x1a];
const BRAND = [0xff, 0x5f, 0x9e];
/** 让环有一点纵向渐变，纯平色会显得很"占位"。 */
const BRAND_DEEP = [0xd6, 0x3d, 0x86];

/**
 * O 字标的几何，用**归一化坐标**（0..1，以画布中心为原点算半径）。
 *
 *     R_OUT  环的外半径
 *     R_IN   环的内半径
 *     两者之差就是环的粗细
 *
 * 取 0.345 / 0.255 → 环宽 0.09，在 192px 上是 17px，够粗但不像甜甜圈。
 *
 * ⚠️ **图标是圆形的，不是方块。** 手表/手环的启动器不会帮你裁圆，
 * 所以外圈 alpha 要为 0，图形本身就得是圆的。
 */
const R_OUT = 0.345;
const R_IN = 0.255;

/**
 * 右上的缺口。
 *
 * 角度约定：0 = 正右，-π/2 = 正上。
 * 缺口从 -62° 到 -22°，宽度 40° —— 太窄看不出来，太宽 O 会断开成 C。
 */
const GAP_FROM = (-62 * Math.PI) / 180;
const GAP_TO = (-22 * Math.PI) / 180;

/** 环相对圆形的缩放：留出安全边距，免得贴着圆边显得挤。 */
const INNER_SCALE = 0.88;

/** 按 y 在品牌色和深色之间插值，避免大面积平色。 */
function brandAt(y) {
  const k = Math.max(0, Math.min(1, (y - 0.18) / 0.64));
  return [
    Math.round(BRAND[0] + (BRAND_DEEP[0] - BRAND[0]) * k),
    Math.round(BRAND[1] + (BRAND_DEEP[1] - BRAND[1]) * k),
    Math.round(BRAND[2] + (BRAND_DEEP[2] - BRAND[2]) * k),
  ];
}

/** 生成某个尺寸的 RGBA 像素数据（每行前置一个过滤器字节）。 */
function render(size) {
  // 抗锯齿过渡宽度按尺寸缩放，小图上也不会糊
  const soft = Math.max(0.5, size / 384);
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(size * stride);
  /** 外圆的抗锯齿过渡宽度。 */
  const edge = 1.5 / size;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // PNG 行过滤器：None
    for (let x = 0; x < size; x += 1) {
      const px = (x + 0.5) / size;
      const py = (y + 0.5) / size;

      // 外圆：以画布中心为心、半径 0.5（正好内切）
      const distFromCenter = Math.hypot(px - 0.5, py - 0.5);
      const circleCoverage = Math.max(
        0,
        Math.min(1, (0.5 - distFromCenter) / edge + 0.5),
      );

      // 查询点缩放到内圈，留出安全边距
      const sx = 0.5 + (px - 0.5) / INNER_SCALE;
      const sy = 0.5 + (py - 0.5) / INNER_SCALE;

      const dx = sx - 0.5;
      const dy = sy - 0.5;
      const r = Math.hypot(dx, dy);

      /*
       * 圆环的距离场：到「中径」的距离减去半个环宽。
       *
       * 这样一圈只需一个表达式，不用判断内圈外圈 ——
       * 而且边缘天然是圆的，不会有拼线段产生的棱角。
       */
      const rMid = (R_OUT + R_IN) / 2;
      const ringHalf = (R_OUT - R_IN) / 2;
      const d = Math.abs(r - rMid) - ringHalf;
      let coverage = Math.max(0, Math.min(1, -d / (soft / size) + 0.5));

      /*
       * 右上缺口。
       *
       * 用角度判断，并且**只在环的中径以外才挖**（r > rMid），
       * 否则会把环的内侧也切掉一条，O 会断成 C。
       */
      if (coverage > 0 && r > rMid) {
        const angle = Math.atan2(dy, dx);
        // atan2 的上半区是负角，缺口区间本身就是负的，直接比较
        const inGap = angle >= GAP_FROM && angle <= GAP_TO;
        if (inGap) {
          /*
           * 缺口边界要**按角度羽化**，不能一刀切。
           *
           * 第一版直接 `coverage = 0`，512 尺寸上能明显看到台阶状锯齿 ——
           * 因为半径方向有抗锯齿、角度方向没有。
           *
           * 把「一个像素的宽度」换算成弧度（除以半径），
           * 用这个宽度在缺口两侧做线性过渡。
           */
          /*
           * 用**到缺口中心的角度差**算有符号距离：
           *   缺口内 → 负，缺口外 → 正
           *
           * 再按像素宽度羽化。第一版写成 `min(到两端距离) / feather`，
           * 那个值在缺口中间反而最大 → 缺口里被填成实心，只剩两条细缝。
           */
          const feather = Math.max(2e-4, soft / size / Math.max(r, 0.08));
          const center = (GAP_FROM + GAP_TO) / 2;
          const halfWidth = (GAP_TO - GAP_FROM) / 2;
          const signed = Math.abs(angle - center) - halfWidth;
          coverage *= Math.max(0, Math.min(1, signed / feather + 0.5));
        }
      }

      const fg = brandAt(sy);

      const offset = rowStart + 1 + x * 4;
      raw[offset] = Math.round(BACKGROUND[0] + (fg[0] - BACKGROUND[0]) * coverage);
      raw[offset + 1] = Math.round(BACKGROUND[1] + (fg[1] - BACKGROUND[1]) * coverage);
      raw[offset + 2] = Math.round(BACKGROUND[2] + (fg[2] - BACKGROUND[2]) * coverage);
      // 圆外完全透明——这是图标看起来是圆的而不是方的关键
      raw[offset + 3] = Math.round(circleCoverage * 255);
    }
  }
  return raw;
}

// ── PNG 封装 ────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function toPng(size, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 位深
  // 颜色类型 6 = RGBA。**必须带 alpha**，否则圆外那一圈没法透明，
  // 图标在启动器上还是会显示成方块。
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── 跑 ──────────────────────────────────────────────────────────────────
const requested = process.argv
  .slice(2)
  .map(Number)
  .filter((n) => Number.isInteger(n) && n >= 16);
const sizes = requested.length > 0 ? requested : [192, 216, 512, 1024];

mkdirSync(ICON_DIR, { recursive: true });
mkdirSync(STORE_DIR, { recursive: true });

for (const size of sizes) {
  const png = toPng(size, render(size));
  // manifest 引用的那张固定在 ICON_DIR 且必须叫 icon.png
  const out = size === 192 ? resolve(ICON_DIR, 'icon.png') : resolve(STORE_DIR, `icon-${size}.png`);
  writeFileSync(out, png);
  console.log(
    `  ${String(size).padStart(4)}×${String(size).padEnd(4)}  ${String(png.length).padStart(7)} 字节  ${out}`,
  );
}

/*
 * ── 同步到其余三个项目 ────────────────────────────────────────────
 *
 * 四个 Vela 项目各有自己的一份 `src/common/icon.png`（拆项目时整份复制过去的）。
 * 只生成 vela 那份的话，另外三个包的图标还是旧的 A。
 *
 * 顺便把 `mascot.png` 也覆盖掉 —— 它现在是 icon 的占位副本，
 * 留着旧 A 会让首页彩蛋显示成上个版本的标志。
 */
const OTHERS = ['vela-watch', 'vela-band', 'vela-bandpro'];
const source = resolve(ICON_DIR, 'icon.png');
for (const project of OTHERS) {
  for (const name of ['icon.png', 'mascot.png']) {
    const target = resolve(HERE, '../apps', project, 'src/common', name);
    try {
      copyFileSync(source, target);
      console.log(`  同步 → apps/${project}/src/common/${name}`);
    } catch {
      // 项目不存在就算了（比如只留了一部分工程）
    }
  }
}

// vela 自己的 mascot 占位也要跟上
try {
  copyFileSync(source, resolve(ICON_DIR, 'mascot.png'));
  console.log('  同步 → apps/vela/src/common/mascot.png');
} catch {
  // 忽略
}
