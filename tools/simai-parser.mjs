#!/usr/bin/env node
/**
 * simai 谱面解析器（maimai DX / CHUNITHM 通用格式）。
 *
 * 输入：`&inote_4=` 后面那段文本（也可以整份 maidata）。
 * 输出：每张谱面的音符时间轴 —— `{ t, type, from, to, dur }`
 *
 * ── 为什么自己写 ────────────────────────────────────────────────
 *
 * 「谱面确认」要把谱面画出来，而游戏/API 都不提供逐音符数据。
 * 落雪把每首歌的 maidata 文本放在 `assets2.lxns.net/maimai/chart/{id}.txt`，
 * 里面 `&inote_N=` 就是 simai 谱面。这个模块把文本变成时间轴。
 *
 * ── 时间模型 ────────────────────────────────────────────────────
 *
 *   `(150)`      → 改 BPM
 *   `{4}`        → 这一小节分成 4 份（每份 4/n 拍）
 *   `,`          → 一份；空的就是休止
 *   小节 = 4 拍（拍 = 60/BPM 秒）
 *
 * 音符：
 *
 *   `1`           tap
 *   `1b`          break
 *   `1h[2:1]`     hold（[拍数:...]）
 *   `1-5[2:1]`    slide（`-` `>` `<` `^` `v` `w` `s` `z` `p` `q` `V` 都是滑条的不同形状）
 *   `1/5`         同时押（和弦）
 *   `*`           星星（滑条起点），单独出现时忽略
 *
 * ── 用法 ────────────────────────────────────────────────────────
 *
 *   node tools/simai-parser.mjs <maidata.txt>      打印每张谱面的物量统计
 */
import { readFileSync } from 'node:fs';

/** 滑条连接符。 */
const SLIDE_OPS = ['-', '>', '<', '^', 'v', 'w', 's', 'z', 'p', 'q', 'V'];

/**
 * 解析一份 maidata 文本。
 *
 * @returns {{ meta: object, charts: Record<string, { index: number, level: string, designer: string, notes: object[], stats: object }> }}
 */
export function parseMaidata(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  const meta = {};
  const charts = {};

  // &key=value —— value 可以跨多行（inote 就是）
  //
  // ⚠️ 不能用「懒匹配到下一个 &key= 或行尾」的写法：行尾分支会让
  // inote 在第一行就截断，结果一个音符都解析不出来。
  // 改成先找所有 `&key=` 的位置，值 = 到下一个 key 之前。
  const fields = {};
  const re = /^&([a-zA-Z0-9_]+)\s*=\s?/gm;
  const marks = [];
  let m;
  while ((m = re.exec(clean)) !== null) {
    marks.push({ key: m[1], at: m.index, valueStart: m.index + m[0].length });
  }
  for (let k = 0; k < marks.length; k += 1) {
    const end = k + 1 < marks.length ? marks[k + 1].at : clean.length;
    fields[marks[k].key] = clean.slice(marks[k].valueStart, end).trim();
  }

  meta.title = fields.title || '';
  meta.artist = fields.artist || '';
  meta.bpm = Number(fields.bpm) || 120;

  for (const key of Object.keys(fields)) {
    const mm = key.match(/^inote_(\d+)$/);
    if (!mm) continue;
    const index = Number(mm[1]);
    const chart = parseInote(fields[key], meta.bpm);
    charts[index] = {
      index,
      level: fields[`lv_${index}`] || '',
      designer: fields[`des_${index}`] || '',
      ...chart,
    };
  }

  return { meta, charts };
}

/** 解析一段 inote 文本 → 时间轴。 */
export function parseInote(text, defaultBpm) {
  const s = String(text || '').replace(/\s+/g, '');
  const notes = [];

  let bpm = defaultBpm || 120;
  let divisions = 4;
  let slot = 0;
  let sec = 0; // 当前时间（秒）

  let i = 0;
  let field = '';

  const flush = () => {
    if (field) handleField(field, sec, bpm, notes);
    field = '';
  };

  while (i < s.length) {
    const c = s[i];

    if (c === '(') {
      // (bpm)
      flush();
      const end = s.indexOf(')', i);
      if (end < 0) break;
      const v = Number(s.slice(i + 1, end));
      if (v > 0) bpm = v;
      i = end + 1;
      continue;
    }

    if (c === '{') {
      // {n} —— 新小节 / 改分拍
      flush();
      const end = s.indexOf('}', i);
      if (end < 0) break;
      const n = Number(s.slice(i + 1, end));
      if (n > 0) divisions = n;
      slot = 0;
      i = end + 1;
      continue;
    }

    if (c === ',') {
      flush();
      slot += 1;
      sec += (4 / divisions) * (60 / bpm);
      if (slot >= divisions) {
        slot = 0;
        // 小节边界：时间已经按拍数推进，正好对齐
      }
      i += 1;
      continue;
    }

    if (c === 'E') {
      flush();
      break;
    }

    field += c;
    i += 1;
  }
  flush();

  notes.sort((a, b) => a.t - b.t);

  const stats = { total: 0, tap: 0, hold: 0, slide: 0, touch: 0, break: 0 };
  for (const n of notes) {
    stats[n.type] = (stats[n.type] || 0) + 1;
    if (n.type !== 'touch') stats.total += 1;
  }

  return { notes, stats, duration: sec };
}

/**
 * 滑条：`<起点><b?><形状><终点>`，例如
 *   4-1  4>1  5<3  8^1  1v3  1w8  2s3  3z4  4p5  5q6  1pp5  2qq3
 *   4b-7  1b-6  （b = break 滑条）
 * 终点对 V 型是两位数（8V62），只取第一位当目标按钮。
 */
const SLIDE_RE = /^(\d)?(b)?(pp|qq|p|q|w|s|z|v|V|-|>|<|\^)(\d)/;

/** 处理一个逗号分隔的 field（可能是和弦 `/`，也可能是 `*` 链式滑条）。 */
function handleField(field, t, bpm, notes) {
  if (!field || field === '*') return;

  for (const part of field.split('/')) {
    const p = part.replace(/^\*+/, '');
    if (!p) continue;

    /*
     * `*` 分隔的是同一条滑条的续接：
     *   1<5[4:1]*>5[4:1]        → 1→5，然后 5→5
     *   6b<3[8:3]*qq3[8:3]      → 6→3（break），然后 3→3
     * 续接段可以省略起点数字（`>5` / `qq3`），起点就是上一段的终点。
     */
    const segs = p.split('*');
    let prevTo = 0;

    for (let si = 0; si < segs.length; si += 1) {
      const seg = segs[si];
      if (!seg) continue;

      const slide = seg.match(SLIDE_RE);
      if (slide) {
        const from = slide[1] ? Number(slide[1]) : prevTo;
        const to = Number(slide[4]);
        const isBreak = Boolean(slide[2]);
        const dur = readDur(seg, bpm);
        notes.push({ t, type: 'slide', from, to, dur, break: isBreak });
        // break 滑条同时算一个 break（API 的物量也是这么算的）
        if (isBreak) notes.push({ t, type: 'break', from });
        prevTo = to;
        continue;
      }

      // 非滑条的段（tap / hold / break / touch）只在第一段处理
      if (si > 0) continue;

      // hold: 1h[2:1]
      const hold = seg.match(/^(\d)h/);
      if (hold) {
        const dur = readDur(seg, bpm);
        notes.push({ t, type: 'hold', from: Number(hold[1]), dur });
        continue;
      }

      // touch
      if (/^[Tt]/.test(seg)) {
        notes.push({ t, type: 'touch' });
        continue;
      }

      // break: 1b
      const brk = seg.match(/^(\d)b/i);
      if (brk) {
        notes.push({ t, type: 'break', from: Number(brk[1]) });
        continue;
      }

      // tap: 1
      const tap = seg.match(/^(\d)/);
      if (tap) {
        notes.push({ t, type: 'tap', from: Number(tap[1]) });
      }
    }
  }
}

/** 从 `[...]` 里读时长，换算成秒。`[4:3]` 的第一个数是拍数。 */
function readDur(p, bpm) {
  const m = p.match(/\[(\d+):(\d+)\]/);
  if (!m) return 0;
  const beats = Number(m[1]);
  return (beats * 60) / bpm;
}

/* ── CLI：直接跑，打印每张谱面的物量 ─────────────────────────── */
if (process.argv[1] && process.argv[1].endsWith('simai-parser.mjs')) {
  const file = process.argv[2];
  if (!file) {
    console.error('用法: node tools/simai-parser.mjs <maidata.txt>');
    process.exit(1);
  }
  const { meta, charts } = parseMaidata(readFileSync(file, 'utf8'));
  console.log(`\n${meta.title} — ${meta.artist}  (BPM ${meta.bpm})\n`);
  for (const k of Object.keys(charts).sort((a, b) => a - b)) {
    const c = charts[k];
    console.log(
      `  inote_${k}  lv ${String(c.level).padEnd(4)}  ${String(c.stats.total).padStart(5)} 音符` +
        `  tap ${c.stats.tap}  hold ${c.stats.hold}  slide ${c.stats.slide}  break ${c.stats.break}` +
        `  · 时长 ${c.duration.toFixed(1)}s  · ${c.designer}`,
    );
  }
  console.log('');
}
