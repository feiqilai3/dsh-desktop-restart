# dsh-desktop-restart

[English](README.md) | **中文**

## 这是什么

一个 DSH 插件，给桌面端侧栏加一个按钮：**重启应用**。不是把窗口关掉——整棵进程树一起下掉，新实例自己回来。点击 → 约 3 秒 → 一个能用的窗口，全程没有控制台窗口闪过。

用在「插件、Host 或界面代码改了，现在就要它生效」的时候。

## 它做什么、不做什么

会做：

- 杀掉应用主进程和它的全部子孙（Host、渲染进程、GPU、utility、插件子进程）。
- 用同一个可执行文件、正确的工作目录重新拉起来。
- 确认新进程真的出现了；没出现就明确报失败。

不会做：

- 只重启窗口，或者在原地热重载插件。
- 碰目标应用进程树之外的任何进程。
- 保住正在进行的工作：正在跑的回合、流式回复、输入框里的草稿都会随进程一起消失。

## 安装

把插件目录装进 profile：用应用里的插件页，或者用插件管理器：

```bash
dsh plugin install /path/to/dsh-desktop-restart
```

下次 Host 启动后，按钮出现在侧栏底部、设置按钮正上方。

## 使用

| 状态 | 外观 | 含义 |
| --- | --- | --- |
| 空闲 | 灰色箭头 | 可以点 |
| 待命 | 琥珀色箭头 | 第一下已记录，等第二下 |
| 重启中 | 蓝色转圈 | 请求已发出，应用正在退出 |
| 失败 | 红色 | 请求被拒，原因写在 `plugin.log` |

- **必须点两下**：第二下要在第一下之后 4.5 秒内落下。待命状态会自己过期，误点一下不会把正在跑的东西扔掉。
- 侧栏收窄成 56 px 图标栏时只显示图标，展开时显示图标加文字。
- 重启时窗口会关一次再打开；界面恢复的是持久化状态，不是内存里的东西。

## 输入输出的具体条件

### 一次重启要成立的前置条件

| 条件 | 由谁检查 | 不满足时 |
| --- | --- | --- |
| 同源请求 | `Origin` 头存在时必须与请求的 `Host` 头同 host | `403` |
| 请求方法正确 | 见下面两个接口 | `405` |
| 是打包安装的桌面端 | 先看 `DSH_NODE_EXECUTABLE`，再看 `process.execPath`：必须存在、后缀 `.exe`、文件名含 `deepseek` | `409`，`this is not a packaged desktop install` |
| Windows | `process.platform === 'win32'` | `409`，`windows only` |
| 目标还是自己 | `tasklist /FI "PID eq <main>" /FO CSV /NH` 的输出里必须出现该可执行文件名 | `409`，`pid N does not belong to <exe> any more` |

没有 `Origin` 头视为同源（应用自己页面里的普通 `fetch` 通常不带它）；带了就必须完全一致，否则拒绝。核对函数有三种结论：`match`（输出里有该名字）、`mismatch`（tasklist 正常回答但没有该名字）、`unknown`（输出为空、超时、tasklist 被拒）。只有 `mismatch` 会拦下重启，`unknown` 照常继续——tasklist 被拒不能当作「这个 pid 已经是别人的」的证据。

### `GET /api/dsh-desktop-restart/status`

请求：`GET` 或 `HEAD`，无请求体、无参数。

`200` 响应体：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `ok` | `true` | 请求已被理解 |
| `platform` | `string` | `process.platform`，例如 `win32` |
| `desktop` | `boolean` | 是否解析到了可执行文件 |
| `supported` | `boolean` | `desktop` 且是 Windows |
| `hostPid` | `number` | 处理这个请求的 Host 进程（`process.pid`） |
| `mainPid` | `number` | 应用主进程（`process.ppid`） |
| `exe` | `string \| null` | 解析到的可执行文件路径，不支持时为 `null` |
| `mode` | `string` | `"powershell-orphan"` |
| `scriptPath` | `string` | 重启脚本的落盘位置 |
| `logPath` | `string` | helper 日志文件 |
| `logTail` | `string` | helper 日志最后 1500 个字符，没有文件时是 `""` |

### `POST /api/dsh-desktop-restart/restart`

请求：`POST`，不需要请求体，无参数。

`202` 响应体——请求被接受、helper 已经起来了：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `ok` | `true` | helper 已启动 |
| `method` | `"powershell-orphan" \| "wmi"` | helper 的启动方式 |
| `mainPid` | `number` | 交给 helper 的 pid |
| `exe` | `string` | 将被重新拉起的可执行文件 |
| `logPath` | `string` | helper 日志文件 |

错误响应：`403` 跨源；`405` 非 POST；`409`，原因可能是 `this is not a packaged desktop install` / `windows only` / `pid N does not belong to <exe> any more`；`500`，`could not start the restart helper` 或 `restart request failed`。

`202` 的含义是「重启已经安排下去了」，不是「重启成功了」——正在返回响应的那个进程就是马上要死的那个。结论看 `restart.log`。

### helper 自己

调用形式：`powershell.exe -File restart.ps1 -MainPid <pid> -Exe "<path>"`。

| 阶段 | 写进 `restart.log` 的行 |
| --- | --- |
| 启动 | `ps-helper: start main=<pid> exe=<path> pid=<helper pid>` |
| 目标核对 | `ps-helper: abort - pid <pid> is <实际路径>, not <exe>`（退出码 `3`） |
| 杀树 | `ps-helper: tree = <pid>,<pid>,...`，然后 `main is gone after <n> ms`（杀不掉则退出码 `5`） |
| 重开 | `relaunching through explorer (...)`，之后 `attempt N worked, pid <新 pid>` / `relaunch observed` / `ERROR relaunch failed` |
| 结束 | `ps-helper: done` |

退出码：`0` 重启完成，`3` 目标不符（一个进程都没动），`5` 主进程扛住了强制结束。

## 日志

| 文件 | 内容 |
| --- | --- |
| `%LOCALAPPDATA%\dsh-desktop-restart\restart.log` | helper 的每一步，ASCII，一行一个动作 |
| `%LOCALAPPDATA%\dsh-desktop-restart\plugin.log` | 宿主侧：核对结果、拒绝原因、启动器 pid、异常栈 |
| `%LOCALAPPDATA%\dsh-desktop-restart\restart.ps1` | 下一次请求实际会执行的脚本 |

## 平台与限制

- Windows + DSH 桌面端。纯 CLI / headless 环境没有主进程可重启：`status` 返回 `desktop: false`、`supported: false`，按钮点下去只会提示不可用。
- 这是硬重启：短暂等待之后 `Stop-Process -Force`，应用没有机会跑自己的退出钩子。

## 做的时候踩过的坑

- `spawn(..., { detached: true })` 在 Windows 上对应 `DETACHED_PROCESS`，PowerShell 会**立刻退出、什么都不跑**。「脱离」只能靠孤儿进程，不能靠这个 flag。
- `WMI` 的 `Win32_Process.Create` 可以当兜底，但部分机器上安全软件会拦掉这种起源的脚本宿主，所以它不当主路径。
- 重开时不带 `-WorkingDirectory`，新实例会因为找不到资源立刻退出。
- `tasklist` 会回「拒绝访问。」，要把它当成「没结论」，不能当成「不是这个进程」。

## 许可

MIT
