# 一键重启桌面端

侧栏最下面、设置按钮上面有一个环形箭头按钮。点一下不会立刻重启——它会变成琥珀色等你确认，4.5 秒内再点一次才真正重启。整个过程大约 2~3 秒，没有控制台窗口闪一下。

## 为什么不能「关掉窗口再打开」

DSH 桌面端关掉窗口之后后台还在跑（托盘、Host 进程、后台任务都活着），所以需要的是把主进程连同它的整棵进程树一起重启。

插件在 Host 进程里跑，而 Host 是应用的子进程——它不能直接调用 Electron 的 `app.relaunch()`（那个只在主进程里有），也没有任何 IPC 通道可以做这件事。所以走的是「外部帮手」路线：

1. 把 `restart.ps1` 写进 `%LOCALAPPDATA%\dsh-desktop-restart\`（内容一致就不重复写）。
2. 起一个几十毫秒就退出的 PowerShell 启动器，它用 `CreateNoWindow` 拉起真正的帮手然后立刻消失——帮手因此变成孤儿进程，**不在应用的进程树里**，待会儿 `taskkill /F /T` 不会连它一起杀掉。这一步也保证了全程不出现控制台窗口。
3. 帮手先核对「这个 PID 是不是 DeepSeek Harness.exe」，对不上就一个进程都不碰；对上了先按 `Win32_Process` 把子孙进程全找出来逐个 `Stop-Process -Force`，再补一记 `taskkill /F /T`，然后轮询直到主进程真的消失。
4. 确认干净之后用同一个 exe 路径重新 `Start-Process`，并轮询确认新进程出现；没出现就走 `explorer.exe` 兜底再试一次。

和旧版本的区别：不再先「请求应用自己关掉」再等 6 秒，直接强杀，所以从点击到窗口回来是 2~3 秒；也不再有 cmd 窗口。

## 两个按钮状的东西

- 图标栏（56px 收窄态）：只有箭头图标，`aria-label` 会说全名。
- 展开侧栏：箭头 + 文字「重启桌面端」。

状态颜色：灰=可用，琥珀=等你再点一次，蓝=正在重启，红=失败（详情页说的日志路径能查到原因）。

## 已知副作用

- 重启会中断正在跑的任务和会话连接，正在生成的回复会丢；这就是要你点两次的原因。
- 只在打包的桌面端里有意义：纯 CLI / headless 环境没有主进程可重启，`/api/dsh-desktop-restart/status` 会回 `desktop: false`，按钮点下去只会提示不可用。

## 排障

`%LOCALAPPDATA%\dsh-desktop-restart\restart.log` 是帮手的流水账（ASCII，每步一行，带毫秒时间戳），一次成功重启的日志（下面用 cmd.exe 当替身测的，真实目标是应用自己的 exe）：

```
[01:11:25.897] ps-helper: start main=12148 exe=C:\Windows\System32\cmd.exe pid=8884
[01:11:26.933] ps-helper: tree = 12148,15932,3724
[01:11:27.556] ps-helper: main is gone after 545 ms
[01:11:27.559] ps-helper: relaunching C:\Windows\System32\cmd.exe
[01:11:27.946] ps-helper: relaunch observed
[01:11:27.948] ps-helper: done
```

`plugin.log` 是宿主侧记录（探测结果、启动器 PID、异常栈）。常见日志：

- `abort - pid N is <other.exe>`：PID 被别的进程复用了，帮手拒绝动手；
- `main survived the force kill`：杀不掉（多半是权限或受保护进程），需要手动关一次；
- `ERROR relaunch failed`：应用没被拉起来，手动开一次。

## 接口

- `GET /api/dsh-desktop-restart/status` — 平台、宿主 PID、主进程 PID、可执行文件、脚本路径、日志尾部。
- `POST /api/dsh-desktop-restart/restart` — 触发重启，202 表示帮手已拉起；响应里的 `method` 说明走的是 `powershell-orphan` 还是 `wmi` 兜底。

两个接口都只接受同源请求，跨源直接 403。
