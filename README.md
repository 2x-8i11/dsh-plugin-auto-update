# dsh-plugin-auto-update

插件更新不用再到市场里逐个翻。这个插件会按你设定的时间检查已安装插件，在后台完成更新；新版本可自定义冷静期，装完用一张小卡片告诉你更新了什么、哪里失败，能修的可以一键处理。

## 它做什么

- **开机自动检查** — DSH 启动十几秒后在后台跑一轮，查完就装，你照常干活。
- **结果弹窗** — 当天第一次打开 DSH 时，把结果摆在你面前：更新了哪几个（旧版本 → 新版本）、失败的是哪几个、原因是什么。点「稍后」当天不再打扰。
- **失败能一键处理** — 插件正在使用的时候，DSH 不允许直接替换（`bundle-in-use`）。弹窗里会给一个按钮：停用 → 更新 → 装回 → 重启 DSH，一口气做完。
- **设置页** — 设置里的独立一页：检查时机（每次打开 / 每天定时 / 每隔 N 小时）、新版本冷静期、自动安装、开机弹窗三个开关，外加一份最近的更新日志，也可以手动「立即检查」。

## 安装

```bash
dsh plugin add @aaayeaaa-p1ws/dsh-plugin-auto-update
```

从 GitHub 装：

```bash
dsh plugin add github:aaayeaaa-P1WS/dsh-plugin-auto-update
```

装好后重启一次 DSH，在「设置 → 插件自动更新」里能看到它。

## 界面

![插件自动更新设置页](assets/settings.png)

![更新结果弹窗](assets/popup.png)

## 它怎么工作

更新走 DSH 宿主自己的插件管理器，不自己跑 pnpm。除了用户在设置页自定义冷静期时同步 profile 的 `pnpm-workspace.yaml` 中 `minimumReleaseAge` 一行之外，不改 profile 依赖：

- **DSH 0.3.0 及以上（`pluginManager` 通道）**：调宿主服务 `listBundles()` 找出「按注册表包名安装、可更新」的插件（官方的、Git 源的不动），对每个候选 `listVersions(name)` 取最新可装版本（跳过预发布、已废弃、与当前 DSH 不兼容的），再用 `updateBundle(name, version)` 交给宿主安装。全程同进程、不需要网络接口、不依赖浏览器的登录状态。宿主自己的插件管理器负责移除旧版、装新版、失败回滚。
- **更老的 DSH（回退）**：走插件市场公开的 UPDATE-API v1：`updates/summary?force=1` 拿可更新列表 → `POST /updates` 发起安装 → 轮询操作状态。0.3.0 之后这些 HTTP 路由需要浏览器登录态，所以 0.3.0 上只把它当兜底。

安装是串行的，市场自己排最后（本插件自己的更新也排最后）。遇到「市场正忙」就推迟几分钟再来，不算失败。

### 关于冷静期

插件市场对刚发布的版本有一段冷静期（pnpm 默认 24 小时，本机 profile 里设成了 6 小时）。冷静期内 pnpm 不会安装，插件会等它成熟后再试——所以「市场里显示有更新」和「这里稍晚一点才装上」是正常的，不是出错。

可以在「设置 → 插件自动更新」的「新版本冷静期」里按小时自定义（0–720 小时，0 表示不等待）。保存时插件会把小时数换算成分钟，写入当前 profile 的 `pnpm-workspace.yaml` 的 `minimumReleaseAge`，下一次检查生效；未在设置页保存过时，输入框会读取 profile 当前值，不会主动覆盖。profile 文件缺失或写入失败时，设置页会报错并回滚本次保存。

### 失败原因对照

| 提示 | 含义 | 怎么办 |
| --- | --- | --- |
| `bundle-in-use` | 插件正在运行，桌面端不允许移除 | 用弹窗里的「关闭插件并更新，然后重启 DSH」 |
| 等待期（held） | 新版本还没过冷静期 | 等几小时，插件自己会重试 |
| 市场正忙 / 超时 | 别的安装或更新占着市场 | 几分钟后自动重试 |

## 配置

设置页会写进 `~/.dsh/auto-update/config.json`，也可以直接改：

| 键 | 含义 | 默认 |
| --- | --- | --- |
| `mode` | `startup` 每次打开 / `daily` 每天定时 / `interval` 每隔 N 小时 | `startup` |
| `dailyAt` | `daily` 模式的时间，`HH:MM` | `09:30` |
| `intervalHours` | `interval` 模式的间隔小时数（1–48） | `6` |
| `enabled` | 是否自动检查 | `true` |
| `autoApply` | 发现更新就安装（关掉则只检查） | `true` |
| `popupEnabled` | 当天首次打开时弹窗 | `true` |
| `cooldownHours` | 新版本冷静期小时数（0–720，0 = 不等待）；保存时同步到 profile 的 `minimumReleaseAge`；`null` = 不覆盖 profile | `null` |

## 兼容性

- 宿主机逻辑跨平台；「停用 → 重启」依赖桌面端，Web 端只会提示无法重启。
- 需要 DSH `>= 0.2.2-rc.1`；0.3.0 起走宿主 `pluginManager` 原生通道（`listBundles` / `listVersions` / `updateBundle`）。
- `/dsh-auto-update/*` 路由声明了 `auth: 'required'`（DSH 0.3.0 的 WebServer 准入：Host/Origin + 浏览器登录态），只允许本机 owner Peer；无凭据的请求会被宿主拒绝（401/403）。

## 开发

```bash
git clone https://github.com/aaayeaaa-P1WS/dsh-plugin-auto-update.git
cd dsh-plugin-auto-update
dsh plugin add link:$(pwd)
```

代码不多：`index.js` 负责检查和安装、暴露 `/dsh-auto-update/*` 路由与 `dsh_auto_update_status` 工具；`client.js` 是弹窗和设置页；`lib/` 里是配置归一化和桌面端重启。

## English

**dsh-plugin-auto-update** keeps your DSH plugins up to date without the manual busywork. It checks on your schedule, installs updates in the background, and respects a release-age cooldown you control. A short summary tells you what changed and what failed; if a plugin is in use, it offers a one-click disable, update, and restart.

The settings page covers the schedule (on launch / daily at a time / every N hours), the release-age cooldown, auto-install and popup switches, a recent update log, and a manual "check now".

On DSH 0.3.0+ it uses the host's own plugin manager (`pluginManager.listBundles` / `listVersions` / `updateBundle`) — same process, no browser session needed. On older hosts it falls back to the market's public UPDATE-API v1. It never runs pnpm itself; the only profile edit is the single `minimumReleaseAge` line in `pnpm-workspace.yaml` when you save a custom cooldown in settings.

Install: `dsh plugin add @aaayeaaa-p1ws/dsh-plugin-auto-update` (or `dsh plugin add github:aaayeaaa-P1WS/dsh-plugin-auto-update`).

Note: the market holds back freshly published versions for a release-age window (24h by default, 6h in this setup). You can change it in hours from the plugin settings (0–720, 0 disables the wait); the value is written to the current profile's `pnpm-workspace.yaml` as `minimumReleaseAge` in minutes.

## License

MIT
