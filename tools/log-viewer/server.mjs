#!/usr/bin/env node
/**
 * 内部日志分析站点（本地跑）。
 *
 * ── 为什么在本地 ────────────────────────────────────────────────
 * 给内部排查用的，不对公网开放。日志里可能有用户的好友码、IP、设备标识。
 *
 * ── 数据源（多个，合并展示）────────────────────────────────────
 *
 * 线上 API 走域名 → 隧道 → **机房**；但手机端历史上也直传过
 * **101（阿里云）**，而且两边都可能收到日志（比如手机端刚改地址、
 * 或旧版本还在用 IP）。所以两个源都拉，合并成一个列表：
 *
 *     dsh-casdoor  机房（线上 API，域名最终落到这里）
 *     dsh-cloud    101 阿里云（旧实例，手机端以前直传这里）
 *
 * 每条报告带 `source` 字段，列表里能看到来自哪边。
 * 拉取互不影响 —— 哪边 SSH 挂了，另一边的报告照常显示。
 *
 * ── 数据怎么来 ──────────────────────────────────────────────────
 * 服务端把上报存成 `data/logs/YYYY-MM-DD/<id>.json`，跑在 Docker 容器里，
 * 目录没挂到宿主机，只能容器内读。一次 SSH 把整个目录 tar 到 stdout。
 *
 * 用法：
 *     node tools/log-viewer/server.mjs
 *     → http://127.0.0.1:8790
 */
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';

const run = promisify(execFile);

const ROOT = import.meta.dirname;
const CACHE = join(ROOT, '.cache');
const PORT = Number(process.env.LOG_VIEWER_PORT || 8790);
const CONTAINER = process.env.LOG_VIEWER_CONTAINER || 'astramai';
const REMOTE_DIR = process.env.LOG_VIEWER_DIR || '/app/apps/server/data';

/**
 * 数据源。
 *
 * `LOG_VIEWER_SSH` 指定单个源时只用它（兼容旧用法）。
 * 否则默认两个都拉。
 */
const SOURCES = process.env.LOG_VIEWER_SSH
  ? [{ key: 'single', label: process.env.LOG_VIEWER_SSH, alias: process.env.LOG_VIEWER_SSH }]
  : [
      { key: 'casdoor', label: '机房', alias: 'dsh-casdoor' },
      { key: 'cloud', label: '101', alias: 'dsh-cloud' },
    ];

// 每个源的运行状态
for (const s of SOURCES) {
  s.pulledAt = 0;
  s.error = '';
  s.count = 0;
  s.dir = join(CACHE, s.key);
}

/* ── 拉取 ───────────────────────────────────────────────────────── */

/**
 * 从某个源把日志目录 tar 回来并解包到 `CACHE/<key>`。
 *
 * ⚠️ 用 `execFile` 而不是 `exec`：参数里不带 shell，避免引号地狱。
 */
async function pullOne(source) {
  try {
    rmSync(source.dir, { recursive: true, force: true });
    mkdirSync(source.dir, { recursive: true });

    const { stdout } = await run(
      'ssh',
      [
        '-o', 'ConnectTimeout=15',
        '-o', 'BatchMode=yes',
        source.alias,
        `docker exec ${CONTAINER} tar czf - -C ${REMOTE_DIR} logs`,
      ],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
    );

    const tarPath = join(source.dir, 'logs.tar');
    const gunzipped = await new Promise((resolve, reject) => {
      const chunks = [];
      const gz = createGunzip();
      gz.on('data', (c) => chunks.push(c));
      gz.on('end', () => resolve(Buffer.concat(chunks)));
      gz.on('error', reject);
      gz.end(stdout);
    });
    writeFileSync(tarPath, gunzipped);

    await run('tar', ['xf', tarPath, '-C', source.dir], { maxBuffer: 16 * 1024 * 1024 });
    rmSync(tarPath, { force: true });

    source.pulledAt = Date.now();
    source.error = '';
    return true;
  } catch (error) {
    source.error = String(error && error.message ? error.message : error).slice(0, 300);
    console.error(`[log-viewer] ${source.label} 拉取失败：`, source.error);
    return false;
  }
}

/** 拉全部源；互不影响。 */
async function pullAll() {
  const results = await Promise.all(SOURCES.map((s) => pullOne(s)));
  return results.some(Boolean);
}

/* ── 读缓存 ─────────────────────────────────────────────────────── */

/** 递归收集所有 .json。 */
function collect(dir, out = []) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) collect(full, out);
    else if (name.endsWith('.json')) out.push(full);
  }
  return out;
}

/** 读全部报告，按收到时间倒序。id 形如 `casdoor/logs/2026-12-20/xxx.json`。 */
function loadReports() {
  const reports = [];

  for (const source of SOURCES) {
    const files = collect(join(source.dir, 'logs'));
    source.count = 0;

    for (const file of files) {
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        const r = data && data.report ? data.report : {};
        const entries = Array.isArray(r.entries) ? r.entries : [];
        const rel = relative(source.dir, file).replace(/\\/g, '/');

        reports.push({
          id: `${source.key}/${rel}`,
          source: source.key,
          sourceLabel: source.label,
          receivedAt: data.receivedAt || '',
          from: data.from || '',
          device: r.device || '',
          scope: r.scope || '',
          message: r.message || '',
          at: r.at || 0,
          phase: r.phase || '',
          entryCount: entries.length,
          preview: entries.length ? String(entries[entries.length - 1].m || '').slice(0, 120) : '',
        });
        source.count += 1;
      } catch {
        // 坏文件跳过，别让一个坏包毁掉列表
      }
    }
  }

  reports.sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
  return reports;
}

function loadReport(id) {
  // id = `<key>/logs/...`；防目录穿越
  const slash = id.indexOf('/');
  if (slash <= 0) return null;
  const key = id.slice(0, slash);
  const rest = id.slice(slash + 1);
  if (!rest.startsWith('logs/') || rest.includes('..')) return null;

  const source = SOURCES.find((s) => s.key === key);
  if (!source) return null;

  const file = join(source.dir, rest);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/* ── HTTP ───────────────────────────────────────────────────────── */

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

function sourceSummary() {
  return SOURCES.map((s) => ({
    key: s.key,
    label: s.label,
    alias: s.alias,
    count: s.count,
    pulledAt: s.pulledAt,
    error: s.error,
  }));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/api/reports') {
    const reports = loadReports();
    const errors = SOURCES.filter((s) => s.error).map((s) => `${s.label}: ${s.error}`);
    json(res, 200, {
      ok: true,
      pulledAt: Math.max(...SOURCES.map((s) => s.pulledAt || 0)),
      sources: sourceSummary(),
      error: errors.join(' | '),
      reports,
    });
    return;
  }

  if (url.pathname === '/api/report') {
    const id = url.searchParams.get('id') || '';
    const data = loadReport(id);
    if (!data) {
      json(res, 404, { ok: false, message: 'not found' });
      return;
    }
    json(res, 200, { ok: true, data });
    return;
  }

  if (url.pathname === '/api/refresh') {
    const ok = await pullAll();
    const reports = loadReports();
    json(res, ok ? 200 : 500, {
      ok,
      sources: sourceSummary(),
      error: SOURCES.filter((s) => s.error).map((s) => `${s.label}: ${s.error}`).join(' | '),
      pulledAt: Math.max(...SOURCES.map((s) => s.pulledAt || 0)),
      reports: reports.length,
    });
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(join(ROOT, 'public', 'index.html')));
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

await pullAll();
loadReports(); // 填一次 count

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[log-viewer] http://127.0.0.1:${PORT}`);
  for (const s of SOURCES) {
    console.log(`[log-viewer] 数据源 ${s.label} → ${s.alias}:${CONTAINER}${REMOTE_DIR}/logs`);
  }
});
