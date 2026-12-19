#!/bin/bash
#
# ORhythm · Oracle 免费实例保活
#
# ── 为什么需要 ────────────────────────────────────────────────────
#
# Oracle 的 Always Free 实例**闲置会被回收**。判定标准是连续 7 天：
#
#     CPU 利用率（95 分位）< 20%
#     网络利用率          < 20%
#     内存利用率          < 20%
#
# 三项**全都**低于阈值才算闲置。我们的机器 CPU 长期 0.04、内存 33%，
# 只要 CPU 拉起来就不会命中「全低」。
#
# ── 压多大 ────────────────────────────────────────────────────────
#
# 这台是 2 核。20% 的 CPU 利用率 = 0.4 个核。
#
# 平时每 5 秒烧 2.5 秒（单核满跑）= 0.5 核 = **25%**，留一点余量。
# 用 nice 19 跑，CPU 紧张时让位给 Caddy / frps，不会影响 API 延迟。
#
# ── 为什么不只压 CPU ──────────────────────────────────────────────
#
# 只烧 CPU 太「假」，而且如果哪天 Oracle 把判定改成只看网络，
# 就白忙了。所以每个循环顺手打一次自家接口（走完整链路），
# 每 30 个循环再打一次外网 —— 真实流量、真实延迟，顺带当监控。
#
set -u

PUBLIC_HEALTH="https://api-orhythm.astranexus.cn/api/health"
# 小、稳定、不依赖我们自己的域名 —— 用来产生真实出网流量
EXTERNAL="https://www.cloudflare.com/cdn-cgi/trace"
LOG="/var/log/orhythm-keepalive.log"

log() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"
}

# 日志超过 2 MB 就截断，别让保活脚本把磁盘吃满
if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt 2097152 ]; then
  : > "$LOG"
fi

log "keepalive started (pid $$)"

n=0
while true; do
  n=$((n + 1))

  # ── 烧 CPU：2.5 秒单核 → 5 秒周期内约 50% 单核 = 25% 双核 ──
  #
  # sha256sum /dev/zero 是最省事的纯 CPU 负载，不占磁盘、不占内存
  # （/dev/zero 无限读，输出丢进 /dev/null）。用 nice 19 压优先级。
  timeout 2.5 nice -n 19 sha256sum /dev/zero > /dev/null 2>&1 || true

  # 补足周期到 5 秒（烧 CPU 已经花了 2.5 秒，睡剩下的一半）
  sleep 2.5

  # ── 网络：每轮打自家接口（走 Cloudflare → 本机 → frp 隧道）──
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$PUBLIC_HEALTH" 2>/dev/null || echo 000)
  if [ "$code" != "200" ]; then
    log "health $code"
  fi

  # ── 每 30 轮（约 150 秒）打一次外网 ─────────────────────────
  if [ $((n % 30)) -eq 0 ]; then
    ext=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$EXTERNAL" 2>/dev/null || echo 000)
    log "round=$n health=$code external=$ext"
  fi
done
