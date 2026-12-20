package com.astranexus.astramai

import android.content.res.Configuration
import android.os.Build
import androidx.annotation.RequiresApi
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import com.astranexus.astramai.bridge.BridgeProtocol
import com.astranexus.astramai.bridge.BridgeLog
import com.astranexus.astramai.bridge.WearableBridge
import io.flutter.plugin.common.MethodChannel
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/**
 * 主 Activity。
 *
 * ── 为什么自己取动态色，不用 `dynamic_color` 包 ────────────────────
 *
 * `dynamic_color` 的 1.x（`build.gradle.kts` 用了旧 Kotlin DSL）
 * 在 Flutter 3.35 + Kotlin 2.x 下编译不过；2.x 又要求
 * `material_color_utilities 0.13`，而 Flutter SDK 钉死在 0.11.1。
 *
 * 两边都不通，所以直接读系统色。
 *
 * ── ⚠️ 用语义色，不要用 tone 编号 ─────────────────────────────────
 *
 * 我第一版拼的是 `system_accent1_80` 这种 tone 名，结果全是 0。
 *
 * 因为 **Android 只暴露了部分 tone**：
 *
 *   system_accent1_0, _10, _50, _100, _200, _300, _400,
 *   _500, _600, _700, _800, _900, _1000
 *
 * 没有 _80 —— 而 MD3 深色主题的 primary 恰好就是 tone 80。拼错就静默返回 0。
 *
 * 正确的做法是用 **MD3 语义色**，Android 12 起全都在 framework-res 里：
 *
 *   system_primary_dark / system_on_primary_dark
 *   system_primary_container_dark / system_on_primary_container_dark
 *   system_secondary_* / system_tertiary_*
 *   system_surface_dark / system_surface_container_dark / ...
 *   system_outline_dark / system_outline_variant_dark
 *   system_error_dark / system_on_error_dark
 *
 * 这些名字和 Material 的 ColorScheme 是对应的，直接映射就完了，
 * 不用自己算 tone。
 */
class MainActivity : FlutterActivity() {

    /** 手机↔手表 网桥。Flutter 那边点「启动」才创建。 */
    private var bridge: WearableBridge? = null
    private var bridgeChannel: MethodChannel? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "dynamicColor" -> result.success(dynamicColor())
                    else -> result.notImplemented()
                }
            }

        // ── 网桥控制通道 ──────────────────────────────────────────────
        //
        // Flutter 侧只有三个动作：启动 / 停止 / 查状态。
        // 真正的收发全在 Kotlin 里跑，不需要每次消息都过一遍 Dart。
        val channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, BRIDGE_CHANNEL)
        bridgeChannel = channel

        channel.setMethodCallHandler { call, result ->
            when (call.method) {
                "start" -> {
                    if (bridge == null) {
                        bridge = WearableBridge(applicationContext).also { b ->
                            b.onStateChanged = { state, error ->
                                runOnUiThread {
                                    bridgeChannel?.invokeMethod(
                                        "stateChanged",
                                        mapOf(
                                            "state" to state.name,
                                            "text" to b.statusText(),
                                            "nodeName" to b.nodeName,
                                            "error" to error,
                                        ),
                                    )
                                }
                            }

                            /*
                             * `bridge://` 请求转给 Flutter。
                             *
                             * 手环发来的 URL 是 `bridge://phigros/...` 这种，
                             * 不是真实地址。Flutter 那边用自己的 TapTap
                             * 会话查完，把 JSON 原样交回来。
                             *
                             * 这里必须**阻塞**等结果 —— 上层 handleFetch
                             * 是同步的，拿不到数据就没法拼响应帧。
                             * 10 秒超时兜底，绝不无限挂。
                             */
                            b.onLocalCommand = { url ->
                                val future = CompletableFuture<String?>()
                                runOnUiThread {
                                    bridgeChannel?.invokeMethod(
                                        "localCommand",
                                        url,
                                        object : MethodChannel.Result {
                                            override fun success(result: Any?) {
                                                future.complete(result as? String)
                                            }

                                            override fun error(
                                                code: String,
                                                message: String?,
                                                details: Any?,
                                            ) {
                                                future.complete(null)
                                            }

                                            override fun notImplemented() {
                                                future.complete(null)
                                            }
                                        },
                                    ) ?: future.complete(null)
                                }
                                try {
                                    future.get(10, TimeUnit.SECONDS)
                                } catch (error: Exception) {
                                    null
                                }
                            }
                        }
                    }
                    bridge?.start()
                    result.success(
                        mapOf(
                            "state" to bridge?.state?.name,
                            "text" to bridge?.statusText(),
                            "nodeName" to bridge?.nodeName,
                        ),
                    )
                }
                "stop" -> {
                    bridge?.stop()
                    result.success(mapOf("state" to "STOPPED", "text" to "已停止"))
                }
                "status" -> result.success(
                    mapOf(
                        "state" to (bridge?.state?.name ?: "STOPPED"),
                        "text" to (bridge?.statusText() ?: "已停止"),
                        "nodeName" to bridge?.nodeName,
                    ),
                )
                /*
                 * 网桥的日志缓冲区（Kotlin 侧）。
                 *
                 * 网桥逻辑全在 Kotlin，那些 Log.i 只进系统日志，
                 * Dart 的 LogUploader 收不到 —— 用户点「上传日志」
                 * 时包里关于网桥的部分是空的。
                 *
                 * 走 BridgeLog 的环形缓冲交给 Dart 一起上传，
                 * 不依赖 logcat 读权限。
                 */
                "logs" -> result.success(BridgeLog.recent())
                /*
                 * 功能开关。
                 *
                 * 之前 bridge 由 Gradle flavor 决定（std / band 两个包体）。
                 * 现在只有一个包体，网桥恒定存在 —— **要不要显示入口由
                 * 手环自己决定**（device.getInfo().deviceType）。
                 *
                 * 手机上不按设备类型隐藏入口：手机看不到手表的 deviceType，
                 * 而猜错的代价是 Pro 用户找不到唯一能联网的开关。
                 * 页面文案已经写清楚「仅手环 Pro 系列需要」，足够了。
                 */
                "features" -> result.success(
                    mapOf(
                        "bridge" to true,
                        "applicationId" to packageName,
                        "versionName" to BuildConfig.VERSION_NAME,
                        "versionCode" to BuildConfig.VERSION_CODE,
                    ),
                )
                "protocolInfo" -> result.success(
                    mapOf(
                        "chunkBytes" to BridgeProtocol.CHUNK_BYTES,
                        "handshakeRounds" to BridgeProtocol.HANDSHAKE_ROUNDS,
                        "caps" to BridgeProtocol.caps().toString(),
                    ),
                )
                /*
                 * 用系统浏览器打开一个网址。
                 *
                 * 走 MethodChannel 而不是加 url_launcher 依赖：
                 * 后者对鸿蒙是又一个要适配的插件，而我们只要一个 Intent。
                 */
                "openUrl" -> {
                    val url = call.argument<String>("url")
                    if (url.isNullOrBlank()) {
                        result.error("bad_args", "缺少 url", null)
                    } else {
                        try {
                            startActivity(
                                android.content.Intent(
                                    android.content.Intent.ACTION_VIEW,
                                    android.net.Uri.parse(url),
                                ),
                            )
                            result.success(true)
                        } catch (e: Exception) {
                            result.error("no_browser", e.message, null)
                        }
                    }
                }
                else -> result.notImplemented()
            }
        }
    }

    override fun onDestroy() {
        bridge?.stop()
        bridge = null
        super.onDestroy()
    }

    /**
     * 取系统动态色。
     *
     * 返回 null 的情况：
     *   · Android 11 及以下（API 31 才引入这套资源）
     *   · 设备厂商没实现（定制 ROM 可能缺）
     *
     * Dart 那边拿到 null 就用种子色，不报错。
     */
    private fun dynamicColor(): Map<String, Int>? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null

        return try {
            val isDark =
                (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                    Configuration.UI_MODE_NIGHT_YES

            val palette = if (isDark) darkPalette() else lightPalette()

            // 一个都没读到就当作不支持 —— 宁可退回种子色，
            // 也不要用一堆 0（那是纯黑，用户会以为 App 坏了）
            if (palette.values.none { it != 0 }) null else palette
        } catch (error: Throwable) {
            null
        }
    }

    /** MD3 深色语义色。 */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun darkPalette(): Map<String, Int> = mapOf(
        "primary" to color("system_primary_dark"),
        "onPrimary" to color("system_on_primary_dark"),
        "primaryContainer" to color("system_primary_container_dark"),
        "onPrimaryContainer" to color("system_on_primary_container_dark"),

        "secondary" to color("system_secondary_dark"),
        "onSecondary" to color("system_on_secondary_dark"),
        "secondaryContainer" to color("system_secondary_container_dark"),
        "onSecondaryContainer" to color("system_on_secondary_container_dark"),

        "tertiary" to color("system_tertiary_dark"),
        "onTertiary" to color("system_on_tertiary_dark"),
        "tertiaryContainer" to color("system_tertiary_container_dark"),
        "onTertiaryContainer" to color("system_on_tertiary_container_dark"),

        "surface" to color("system_surface_dark"),
        "onSurface" to color("system_on_surface_dark"),
        "surfaceVariant" to color("system_surface_variant_dark"),
        "onSurfaceVariant" to color("system_on_surface_variant_dark"),
        "surfaceContainerLowest" to color("system_surface_container_lowest_dark"),
        "surfaceContainerLow" to color("system_surface_container_low_dark"),
        "surfaceContainer" to color("system_surface_container_dark"),
        "surfaceContainerHigh" to color("system_surface_container_high_dark"),
        "surfaceContainerHighest" to color("system_surface_container_highest_dark"),

        "outline" to color("system_outline_dark"),
        "outlineVariant" to color("system_outline_variant_dark"),

        "error" to color("system_error_dark"),
        "onError" to color("system_on_error_dark"),

        "isDark" to 1,
    )

    /** MD3 浅色语义色。现在不用，但留着省得以后重写。 */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun lightPalette(): Map<String, Int> = mapOf(
        "primary" to color("system_primary_light"),
        "onPrimary" to color("system_on_primary_light"),
        "primaryContainer" to color("system_primary_container_light"),
        "onPrimaryContainer" to color("system_on_primary_container_light"),

        "secondary" to color("system_secondary_light"),
        "onSecondary" to color("system_on_secondary_light"),
        "secondaryContainer" to color("system_secondary_container_light"),
        "onSecondaryContainer" to color("system_on_secondary_container_light"),

        "tertiary" to color("system_tertiary_light"),
        "onTertiary" to color("system_on_tertiary_light"),
        "tertiaryContainer" to color("system_tertiary_container_light"),
        "onTertiaryContainer" to color("system_on_tertiary_container_light"),

        "surface" to color("system_surface_light"),
        "onSurface" to color("system_on_surface_light"),
        "surfaceVariant" to color("system_surface_variant_light"),
        "onSurfaceVariant" to color("system_on_surface_variant_light"),
        "surfaceContainerLowest" to color("system_surface_container_lowest_light"),
        "surfaceContainerLow" to color("system_surface_container_low_light"),
        "surfaceContainer" to color("system_surface_container_light"),
        "surfaceContainerHigh" to color("system_surface_container_high_light"),
        "surfaceContainerHighest" to color("system_surface_container_highest_light"),

        "outline" to color("system_outline_light"),
        "outlineVariant" to color("system_outline_variant_light"),

        "error" to color("system_error_light"),
        "onError" to color("system_on_error_light"),

        "isDark" to 0,
    )

    /**
     * 按名字取 `android:color/` 里的颜色。
     *
     * 取不到返回 0 —— 调用方会把它当作"没有这个色"，
     * 再用 `ColorScheme.fromSeed` 补齐。
     */
    private fun color(name: String): Int {
        val id = resources.getIdentifier(name, "color", "android")
        if (id == 0) return 0

        @Suppress("DEPRECATION")
        return resources.getColor(id)
    }

    companion object {
        private const val CHANNEL = "astramai/dynamic_color"

        /** 网桥的控制通道。 */
        private const val BRIDGE_CHANNEL = "astramai/bridge"
    }
}
