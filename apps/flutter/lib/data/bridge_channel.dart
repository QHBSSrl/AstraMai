import 'package:flutter/services.dart';

import '../core/app_version.dart';

/// 手机↔手表 网桥的控制通道。
///
/// ── 为什么只有几个方法 ──────────────────────────────────────────────
///
/// 真正的收发全在 Kotlin 里跑（`WearableBridge`）。Dart 这边只负责
/// 开关和展示状态 —— **每一条消息都过一次 MethodChannel 会白白多一层延迟**，
/// 而手环那边对延迟敏感。
///
/// 所以：
///   · Dart  → 启动 / 停止 / 查状态 / 查功能开关
///   · Kotlin→ 收到帧直接在原生侧发 HTTP，不回到 Dart
class BridgeChannel {
  BridgeChannel({MethodChannel? channel})
      : _channel = channel ?? const MethodChannel('astramai/bridge') {
    _channel.setMethodCallHandler(_onNativeCall);
  }

  final MethodChannel _channel;

  /// 原生侧主动推状态变更时回调。
  void Function(BridgeStatus status)? onStatusChanged;

  /// `bridge://` 本地命令的处理器（由 App 装配时注入）。
  ///
  /// 参数是完整的 URL（如 `bridge://phigros/bests`），
  /// 返回值必须是一段 JSON 字符串 —— 会被**原样当作响应体**送回手环。
  /// 返回 null 表示没处理，手环那边会看到「手机端没有及时返回」。
  Future<String?> Function(String url)? localCommandHandler;

  /// 网桥入口要不要显示。
  ///
  /// **现在是恒 true。** 曾经按 Gradle flavor（std / band 两个包体）区分，
  /// 但那套已经去掉了：
  ///
  ///   · 手机端看不到手表的 `deviceType`，猜错的代价是 Pro 用户
  ///     找不到唯一能联网的开关
  ///   · 手环那一侧自己会按 `deviceType` 决定显不显示「网络」区块
  ///   · 手机这页的文案已经写明「仅手环 Pro 系列需要」
  ///
  /// 所以手机上一直显示，反而更稳。
  static bool get bridgeEnabled => true;

  /// 当前 applicationId（诊断用）。
  static String applicationId = '';

  /// App 版本，从 BuildConfig 读（和 pubspec 保持一致）。
  static String versionName = '';

  /// 官网地址。下载、公告、更新日志都在这里。
  static const String website = 'https://orhythm.astranexus.cn';

  /// 读一次编译期开关。App 启动时调一次即可。
  static Future<void> loadFeatures({MethodChannel? channel}) async {
    final ch = channel ?? const MethodChannel('astramai/bridge');
    try {
      final result = await ch.invokeMethod<Map>('features');
      // 保留读取：以后要按别的条件隐藏时还用得上
      applicationId = result?['applicationId'] as String? ?? '';
      versionName = result?['versionName'] as String? ?? '';
    } catch (_) {
      // iOS / 鸿蒙没有这个通道 —— 网桥本来也只有 Android 有
      applicationId = '';
      /*
       * ⚠️ 版本号也要兜底。
       *
       * iOS 没有这个通道 —— 原来只清了 applicationId，
       * versionName 停在上一次的值（首次启动就是空串），
       * 于是页脚显示成 ORhythm · 。
       *
       * 用编译期常量兜底，由 bump-version 脚本跟着 pubspec 一起改。
       */
      versionName = kAppVersion;
    }
  }

  /// 用系统浏览器打开网址。
  ///
  /// 走 MethodChannel 而不是 url_launcher：后者对鸿蒙是又一个要适配的
  /// 插件，而我们只要一个 Intent。
  ///
  /// 网桥的 Kotlin 侧日志（环形缓冲区里的最近几条）。
  ///
  /// 网桥逻辑全在 Kotlin，那些 `Log.i` 只进系统日志，Dart 收不到。
  /// 走这条通道拿回来，由 LogUploader 一起上传 ——
  /// **不依赖 logcat 读权限**（各 ROM 限制不一样）。
  ///
  /// 非 Android 平台没有这个通道，返回空列表而不是抛异常。
  static Future<List<Map<String, dynamic>>> nativeLogs() async {
    const ch = MethodChannel('astramai/bridge');
    try {
      final list = await ch.invokeListMethod<Map>('logs');
      if (list == null) return const [];
      return list.map((e) => Map<String, dynamic>.from(e)).toList();
    } catch (_) {
      return const [];
    }
  }

  static Future<bool> openUrl(String url) async {
    const ch = MethodChannel('astramai/bridge');
    try {
      await ch.invokeMethod<bool>('openUrl', {'url': url});
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<dynamic> _onNativeCall(MethodCall call) async {
    /*
     * `bridge://` 本地命令。
     *
     * 手环没有网络，查分靠手机代理；但 Phigros 需要 TapTap 登录态，
     * 那个会话只在 Dart 这边（secure storage）。所以 Kotlin 把命令
     * 转过来，我们用自己的会话查完，把 JSON 原样交回去。
     *
     * **凭证全程不出手机。**
     */
    if (call.method == 'localCommand') {
      return localCommandHandler?.call(call.arguments as String? ?? '');
    }

    if (call.method == 'stateChanged') {
      final args = Map<String, dynamic>.from(call.arguments as Map);
      onStatusChanged?.call(
        BridgeStatus(
          state: args['state'] as String? ?? 'STOPPED',
          text: args['text'] as String? ?? '',
          nodeName: args['nodeName'] as String?,
          error: args['error'] as String?,
        ),
      );
    }
    return null;
  }

  /// 启动网桥。
  Future<BridgeStatus> start() async {
    final result = await _channel.invokeMethod<Map>('start');
    return _toStatus(result);
  }

  /// 停止网桥。
  Future<BridgeStatus> stop() async {
    final result = await _channel.invokeMethod<Map>('stop');
    return _toStatus(result);
  }

  /// 查当前状态。
  Future<BridgeStatus> status() async {
    final result = await _channel.invokeMethod<Map>('status');
    return _toStatus(result);
  }

  BridgeStatus _toStatus(Map? map) => BridgeStatus(
        state: map?['state'] as String? ?? 'STOPPED',
        text: map?['text'] as String? ?? '',
        nodeName: map?['nodeName'] as String?,
      );
}

/// 网桥状态。
class BridgeStatus {
  const BridgeStatus({
    required this.state,
    required this.text,
    this.nodeName,
    this.error,
  });

  /// `STOPPED` / `WAITING_NODE` / `CONNECTED` / `ERROR`
  final String state;

  /// 可以直接显示的一行文字。
  final String text;

  /// 连上的设备名（比如「小米手环9 Pro」）。没连上是 null。
  final String? nodeName;

  final String? error;

  bool get running => state != 'STOPPED';
  bool get connected => state == 'CONNECTED';
}
