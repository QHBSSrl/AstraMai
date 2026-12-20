package com.astranexus.astramai.bridge

import android.util.Log

/**
 * 网桥的日志缓冲区。
 *
 * ── 为什么需要 ──────────────────────────────────────────────────────
 *
 * 网桥整套逻辑在 **Kotlin** 里（抓节点、发帧、分片、ACK）。
 * 那些 `Log.i("AstraMaiBridge", ...)` 只进系统日志，
 * **Dart 侧的 LogUploader 一个字都收不到** ——
 * 所以用户点「上传日志」时，包里关于网桥的部分基本是空的，
 * 排查网桥问题等于没日志。
 *
 * 这里把每条日志同时塞进一个环形缓冲，再由 MethodChannel 交给 Dart
 * 一起上传。**不依赖 logcat 读权限**（不同 ROM 限制不一样），
 * 自己存自己的一定能拿到。
 *
 * ── 上限 ──────────────────────────────────────────────────────────
 *
 * 400 条，超了丢最旧的。网桥一次连接几十条日志，400 够一轮排查。
 */
object BridgeLog {
    /** 缓冲区上限。 */
    private const val MAX = 400

    /** 单条最长字符数，防止一条巨大的 JSON 撑爆缓冲。 */
    private const val MAX_LEN = 800

    private data class Entry(val t: Long, val lv: String, val m: String)

    private val buffer = ArrayDeque<Entry>()

    @Synchronized
    private fun push(level: String, message: String) {
        val text = if (message.length > MAX_LEN) message.substring(0, MAX_LEN) + "…" else message
        buffer.addLast(Entry(System.currentTimeMillis(), level, text))
        while (buffer.size > MAX) buffer.removeFirst()
    }

    fun i(tag: String, message: String) {
        Log.i(tag, message)
        push("log", message)
    }

    fun w(tag: String, message: String, error: Throwable? = null) {
        val full = if (error == null) message else "$message: ${error.message ?: error.javaClass.simpleName}"
        Log.w(tag, full)
        push("warn", full)
    }

    fun e(tag: String, message: String, error: Throwable? = null) {
        val full = if (error == null) message else "$message: ${error.message ?: error.javaClass.simpleName}"
        Log.e(tag, full)
        push("error", full)
    }

    fun d(tag: String, message: String) {
        Log.d(tag, message)
        push("log", message)
    }

    /**
     * 最近的日志，按时间正序。
     *
     * 返回 Map 的字段和 Dart 的 LogEntry 对齐（`t` / `lv` / `m`），
     * 这样合并进上报包时不用再转换。
     */
    @Synchronized
    fun recent(limit: Int = 300): List<Map<String, Any>> {
        val list = buffer.toList()
        val start = maxOf(0, list.size - limit)
        return list.subList(start, list.size).map {
            mapOf("t" to it.t, "lv" to it.lv, "m" to it.m)
        }
    }

    @Synchronized
    fun clear() {
        buffer.clear()
    }
}
