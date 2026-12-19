/// 应用版本号（编译期常量）。
///
/// ── 为什么要有这个 ────────────────────────────────────────────────
///
/// 版本号的**权威来源**是 `pubspec.yaml` 的 `version:`，但 Dart 代码里
/// 读不到它 —— 要么加 `package_info_plus` 依赖，要么靠平台通道。
///
/// 我们原本走平台通道（`astramai/bridge` 的 `features` 方法，Android 侧
/// 从 PackageManager 读）。**但那个通道只有 Android 有** ——
/// iOS 上调用直接抛异常，`versionName` 就永远是空字符串，
/// 页脚显示成 `ORhythm · `（iOS 首次跑起来时就是这样）。
///
/// 所以留一个编译期兜底：通道拿不到时用这个常量。
///
/// ⚠️ **改版本号时这里要跟着改** —— 由 `scripts/bump-version.mjs` 自动完成，
/// 不要手改（容易漏）。
const String kAppVersion = '0.1.5';