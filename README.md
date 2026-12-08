# Discord App Presence

把 Windows 上**你正在用的前台应用**同步成 Discord 状态：`Playing <应用名>` + 窗口标题 + 已用时长。

- 零依赖：本地 IPC 用 `node:net` 直接写命名管道，前台窗口用一次性 PowerShell 助手读 Win32。
- 自动跟随：切窗口就换状态，不用为每个应用写配置；图标可选，不配也照常显示。
- 离开（无键鼠输入）默认清空；桌面/浮层窗口不会污染状态。

```
前台窗口 ──► PowerShell 助手 (GetForegroundWindow / GetLastInputInfo / DwmGetWindowAttribute)
                    │  JSON 行（变化时才输出）
                    ▼
              Node 桥接（去抖 + 限速 5 次/20s）
                    │  SET_ACTIVITY（8 字节头 + JSON）
                    ▼
              \\.\pipe\discord-ipc-N ──► Discord 客户端
```

## 1. 建应用拿 Client ID

1. [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**（名字随意）。
2. **General Information** → 复制 **Application ID**，填进 `.env` 的 `PRESENCE_CLIENT_ID`。
3. 图标可选，见下面「大图标」；不传图标也能正常显示文字。

不需要 Bot、不需要 Token、不需要邀请到服务器。这个 ID 只决定「哪个应用在发状态」和能用哪些图片资源；
状态里 `Playing` 后面的名字由程序自己覆盖（见下），所以名字不重要。

## 大图标

Discord 只接受「本应用 Art Assets 里已上传的 key」，本地 PNG 不能直传。所以流程是：

1. `npm run icons` —— 抓取所有有可见窗口的应用图标（1024px）到 `icons/<exe>.png`。
2. 打开 **Rich Presence → Art Assets**，把 `icons/*.png` 全部拖进去，**保存更改**。
   key 会自动取文件名（`chrome.png` → `chrome`），与 `icons/` 里的文件名一致，不用手填。
3. 桥接启动时扫描 `icons/`，把 `chrome.exe` 自动映射到 `chrome`，无需配置。

文件名必须是 `[a-z0-9_]`（Discord 的 key 规则）。进程名不是纯 ASCII 的应用，写进 `icons/map.json` 手动映射：

```json
{ "某个中文应用": "some_app" }
```

没有对应图标的应用不显示大图，其余照常工作。想临时覆盖某个应用，用 `PRESENCE_ASSETS`。

## 2. 配置

```bash
copy .env.example .env
```

必填只有 `PRESENCE_CLIENT_ID`。其余可选项：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PRESENCE_TYPE` | `playing` | `playing` / `listening` / `watching` / `competing` |
| `PRESENCE_SHOW_TITLE` | `true` | `false` 只显示应用名，窗口标题不出本机 |
| `PRESENCE_EXCLUDE` | `discord` | 这些进程不显示（逗号分隔，`.exe` 可省）；留空 = 什么都不排除 |
| `PRESENCE_IDLE_MINUTES` | `15` | 多久没输入算离开，`0` 关闭 |
| `PRESENCE_AWAY` | `hide` | 离开时 `hide` 清空状态，`show` 显示 `Away` |
| `PRESENCE_STATE` | 空 | 第三行固定文字（可选） |
| `PRESENCE_ASSETS` | `{}` | 进程名 → 大图标 key（或 https 图片地址） |
| `PRESENCE_NAMES` | `{}` | 进程名 → 显示名覆盖，如 `{"code.exe":"VS Code"}` |

## 3. 运行

```bash
npm start        # 常驻；Ctrl+C 停止并清空状态
npm run once     # 打印当前窗口与 payload（配了 ID 会真的发一次）
npm run dry-run  # 只打印要发送的内容，不碰 Discord
node src/index.js --all     # 列出可见窗口，[overlay] 表示不会被同步
node src/index.js --check   # 诊断：当前前台窗口为什么显示/不显示
```

日志出现 `connected: \\.\pipe\discord-ipc-0` 和 `presence: Photoshop · 未命名-1` 即成功。

## 4. 开机自启 / 隐藏窗口

```bat
scripts\install-autostart.cmd   :: 放进启动文件夹，隐藏窗口跑 scripts\run-bridge.cmd
scripts\uninstall-autostart.cmd
scripts\stop-bridge.cmd         :: 停止正在跑的实例（先杀守护 cmd，再杀 node）
```

`run-bridge.cmd` 崩溃 5 秒后重启，日志写 `logs/bridge.log`（超过 5 MB 轮换）。
手动隐藏启动：双击 `scripts\start-bridge.vbs`。

只杀 node 是不够的：守护脚本会在 5 秒后把它拉起来，所以 `stop-bridge.cmd` 先杀 `run-bridge.cmd` 再杀 node。

## 工作方式与限制

- **跟随前台窗口**：`GetForegroundWindow` + `GetWindowThreadProcessId`；应用名取 exe 的 `FileDescription`（`Visual Studio Code` 而不是 `code`），取不到退回进程名。
- **名字覆盖**：状态第一行的应用名用 activity 的 `name` 字段覆盖成你正在用的应用（Discord 未文档化但支持）。不依赖新应用名，所以不用为了改名重建应用。
- **过滤浮层**：`WS_EX_TOOLWINDOW`（且非 `WS_EX_APPWINDOW`）和 DWM cloaked（其他虚拟桌面/挂起的 UWP）窗口跳过，浮层抢焦点不会改状态；桌面前台（`Progman`/`WorkerW`）则清空状态。
- **离开检测**：`GetLastInputInfo`，超过 `PRESENCE_IDLE_MINUTES` 后 `hide` 清空、`show` 显示 `Away`；锁屏同样算离开。
- **限速**：Discord RPC 约 5 次/20 秒。桥接做 3 秒最小间隔 + 5/20s 令牌窗，连续切窗口只发最后一条；断线 3 秒重连并补发当前状态。
- **标题隐私**：标题会显示给好友（Discord 窗口标题里有频道名，所以默认排除 Discord）。`PRESENCE_SHOW_TITLE=false` 或 `PRESENCE_EXCLUDE` 控制。
- **图标**：最稳的是 Developer Portal 上传的 Art Asset key；填 `https://…` 部分客户端能渲染，但不是官方保证。
- **UWP/商店应用**：窗口由 `ApplicationFrameHost` 持有，助手按 `MainWindowHandle` 找回真正进程。
- **管理员权限的应用**：普通权限读不到 exe 描述，退化为窗口标题；以管理员身份跑桥接可解决。
- 同一时间只允许一个实例（`data/bridge.lock`）；退出时发 `activity: null` 清空。

## 目录

```
src/index.js      入口：模式分发、连接/重连、限速、退出清理
src/ipc.js        Discord IPC 帧编解码 + 握手 + 请求/响应
src/foreground.js 启动/解析 PowerShell 助手
src/activity.js   窗口 → activity 映射、标题清洗、限速器
src/config.js     .env → 配置
scripts/watcher.ps1  Win32 前台窗口/空闲时间探针
```