# Better Notice (`@local/dsh-better-notice`)

DSH 通知插件：当 **DSH 桌面客户端不在前台** 时，让 DSH 的任务栏图标黄色闪烁，并由桌面客户端弹出 **简体中文系统通知**。

纯插件实现，**不修改 DSH 核心、`app.asar` 或任何 profile**。

**本包只有一套实现，入口是 `lib/`。** `package.json` 的 `main` 与 `exports` 均指向 `lib/`，`files` 只发布 `lib`、`cordis.patch.yml`、`README.md`。测试只跑 `tests/*.test.mjs`。

---

## 行为

| 触发事件 | 通知内容 | 说明 |
| --- | --- | --- |
| 模型调用 `ask_user_question` | 模型正在等待你的回答 | 立即通知 |
| 同一回合后续的普通完成 | —— | 被提问**抑制** |
| 目标完成（`goal/change` 且 `operation === 'complete'`） | 目标已完成 | 优先于回合完成，并抑制随后的 `turn/end` |
| 回合完成（`turn/end` 且 reason 正常） | 回合已完成 | |
| 回合异常结束（`error`/`blocked`/`max-tokens`/`aborted`） | 回合异常结束 等 | 提问后**仍会**通知；并使该回合成为终态 |
| 任务看板卡片结算 | 任务执行成功／失败／已取消 | 仅卡片整体结算 |

优先级（无提问时，同一回合只发一条）：**错误 > 目标完成 > 回合完成**。

**不通知**的情况：

- `session.header.origin === 'subagent'` 的子代理会话；
- 任务板 execution 对应会话**自身**的 turn / goal 事件（只保留卡片整体结算）；仅**未结算**的 execution 参与排除；
- DSH 处于前台时（Host 用 `GetForegroundWindow` 与自身窗口比对，Client 再用 `document.hasFocus()` 防竞态）；
- 普通浏览器 Web GUI（只有桌面 Electron 客户端会订阅）。

**通知只包含「事件类型 + 会话/任务标题」，绝不包含问题内容、回答内容或错误详情。** 错误原因在 Host 侧就被替换为固定短语（见 `lib/policy.js` 的 `turnEndBody`），原始 `reason.error.message` 从不进入载荷。

### 精确去重（同一回合只弹一条）

真实事件顺序是 `turn/start` → `goal/change`（完成）→ `turn/end`。`goal/change` 的载荷**没有 turn 字段**，所以：

- Host 维护 `Map<sessionId, turn>`，从 `turn/start` 以及**任何**带安全整数 `event.data.turn` 的事件更新；目标完成用**当前跟踪到的 turn**归档。**不存在 `session.header.turn` / `session.turn` 这种回退**——`SessionHeader` 里没有 turn。
- 提问立即发出，并认领该 `(sessionId, turn)`；
- 提问后的普通完成被抑制，**最终错误仍可追加**；
- 目标完成与随后的 `turn/end` 落在**同一个 key** 上，因此 `turn/end` 的普通完成被抑制；
- `turn/end` 之后**迟到的**目标完成由终态保护（terminal guard）抑制，不会弹第二条；
- 不同 session 完全独立。

---

## 架构

```
DSH Host 进程
├── lib/index.js        监听 session/event（global）+ 注册 taskBoard extension + 注册 SSE 路由 + turn 跟踪
├── lib/policy.js       纯决策核心：TurnTracker、抑制、优先级、终态保护、TTL/容量、任务板结算映射
├── lib/bus.js          SSE 传输：新连接不重放历史、Last-Event-ID 断线补发、客户端释放
├── lib/win32-flash.js  koffi → user32：解析 DSH 窗口、前台判定、FlashWindowEx
└── lib/client.js       Electron 渲染进程：__ModuleLoader__ 注册 → apply(ctx) → EventSource → Notification
```

Host 只做**决策**，Client 只做**呈现**：只有 Electron 渲染进程能弹系统通知，也只有它知道当前是不是桌面端。因此普通浏览器不需要 Host 做任何按客户端记账。

### client 加载器契约（`apply` 是必需的）

`window.__ModuleLoader__.load({ id, factory })` 只把注册项**入队**；模块系统随后调用 `factory(require)`，并对返回的 exports 做插件判定（`@deepseek-ai/cordis` 的 `isApplicable`）：

```js
object && typeof object === 'object' && typeof object.apply === 'function'
```

因此**只导出 `{ dispose }` 的模块不是插件**，该行会挂载失败。`lib/client.js` 导出真实的 `apply(ctx)`：在 `ctx.effect(...)` 中开启订阅，并返回 / 注册释放函数。`scripts/check-contract.mjs` 会**真实执行**该 factory 并断言 `exports.apply` 是函数，而不是 grep 字符串。

### 桌面端判定

以 **`location.protocol === 'dsh-app:' && location.hostname === 'app'`** 为主信号，并要求 `globalThis.dshDesktop?.protocolVersion === 1` 作为第二信号。原因见下文「已核实的技术事实」：preload 对**每个**页面都写入 `dshDesktop`，非 shell 页面写的是桩 `{ protocolVersion: 1 }`，因此**只看该全局是否存在是不够的**；而 `protocolVersion` 是唯一对桩也成立的检查。普通 `http` 浏览器不满足 origin，永不连接，也**不调用不存在的 `dshDesktop.notify`**。

### 系统通知是如何弹出的

DSH 桌面客户端的 preload **没有暴露任何通知 IPC 通道**。但它也**不需要**：shell 的应用窗口是普通沙箱渲染器（`sandbox:true, contextIsolation:true, nodeIntegration:false`），因此标准 Web `Notification` API 对它可用；主进程为应用窗口安装的权限处理器对所有非 media 权限直接放行（`if (permission !== "media") { callback(true); return }`），`notifications` 因此**默认已授权**。这正是本插件能从一个 client 插件弹出系统通知的原因：它用的是平台自身的通知 API，而不是一个并不存在的桥。

### 重连与已读语义

- 全新 Client 连接、插件重新挂载或页面刷新时，如果请求没有有效 `Last-Event-ID`，**不重放任何历史通知**，只接收连接建立后的新事件。
- 同一个 `EventSource` 因短暂网络错误自动重连时，浏览器会携带 `Last-Event-ID`；Host 仍会从有界缓冲中补发真正遗漏的事件。
- DSH 页面重新可见且获得焦点时，Client 会关闭本 activation 创建且仍活跃的系统通知；teardown 也会关闭残留通知并移除焦点监听。

### 窗口识别（安全关键）

Host 是 Electron 主进程的**子进程**，而任务栏按钮属于**主进程**拥有的窗口。因此窗口通过「从本进程向上遍历父进程链」+「枚举这些进程拥有的可见顶层窗口」解析。

**绝不按窗口类名或标题匹配。** 实测中 `Chrome_WidgetWin_1` 同时属于阿里云盘、QQ、Helium、VS Code 等无关程序；按类名或标题匹配会闪到别人的窗口。

父进程链会从 DSH **穿出去**：下端起于启动本次运行的工具进程（`node.exe`/`powershell.exe`），上端止于启动 DSH 的 `explorer.exe`（实测拥有 13 个可见窗口）。因此：

- 链首的启动/代理进程 **跳过**（DSH 窗口在更上方）；
- 遇 shell/OS 边界 **停止**（再往上属于别的程序）；
- 进程名**不可读**时 **停止**——无法归属就不闪，永远是更安全的方向。

### 降级策略

闪烁是锦上添花，通知才是功能本体。以下任一失败都只告警**一次**并禁用闪烁，系统通知继续工作：

- koffi native binding 缺失或加载失败；
- `FLASHWINFO` 实际大小不等于 32（x64 ABI 假设被打破）；
- 找不到属于本进程树的窗口；
- `FlashWindowEx` 抛异常或 `GetLastError !== 0`。

`Notification` API 不可用或权限被拒时同样只告警一次，**不做 toast 兜底**。通知点击只做能力范围内的 `window.focus()`，**不承诺恢复最小化窗口**。

---

## 安装

本机 desktop profile 已通过本地 junction 安装本插件；其他环境安装时，把本包放入 profile 的 `node_modules` 并在 profile 的 `cordis.patch.yml` 中加入：

```yaml
- insert:
    - id: dsh-notice
      name: 'dsh-notice'
```

插件自带的 `cordis.patch.yml` 已含该内容。

---

## 开发

```bash
npm test             # 全部测试（仅 tests/*.test.mjs）
npm run check        # 契约检查（含真实执行 client factory）+ 全部测试
npm run smoke:win32  # 真实 Windows 冒烟（安全，见下）
```

### 测试覆盖

| 文件 | 覆盖 |
| --- | --- |
| `tests/policy.test.mjs` | TurnTracker、真实 `goal/change` 无 turn、事件映射、子代理过滤、提问后抑制/错误升级、目标抑制 `turn/end`、终态保护、优先级、会话隔离、TTL/容量 |
| `tests/bus.test.mjs` | SSE 序列化、全新连接不重放、有效 Last-Event-ID 补发、容量/TTL 清理、客户端释放、**敏感字段不外泄** |
| `tests/host.test.mjs` | 真实 `apply()` 接线、**真实事件序列**（`turn/start`→`goal/change`→`turn/end` 只一条；`turn/end`→迟到 goal 只一条；ask→`turn/end`；ask→error）、**仅未结算 execution 参与排除**、结算事件无 sessionId 时按 `executionId` 取会话、路由、dispose |
| `tests/win32.test.mjs` | 常量、**仅告警一次**、调用序列、`GetLastError` 处理、进程表缓存、**窗口选择安全规则** |
| `tests/client.test.mjs` | **真实执行 factory 并断言 `exports.apply`**、`apply(ctx)` 生命周期、仅桌面端订阅、焦点竞态、聚焦关闭活动通知、监听释放、无 API 降级、dispose/reapply |
| `tests/degradation.test.mjs` | koffi 不可用时**通知仍然送达**、无传输/注册失败时不崩 |

`scripts/check-contract.mjs` 在 `vm` 沙箱里求值 `lib/client.js`、取出注册的 factory、**执行它**并断言 `exports.apply` / `exports.dispose` 都是函数，同时校验 `files` 不发布第二套源码树。

### Windows 冒烟脚本

`scripts/smoke-win32.mjs` 只闪烁**本进程树拥有的**窗口，并断言 `FLASHWINFO` 大小为 32、start/stop 后 `GetLastError === 0`；每次 start 都在同一次运行内 stop。

在 DSH 之外运行会以 **SKIP（退出码 0）** 结束，绝不去猜一个窗口。

**实测记录**：在 DSH 桌面客户端进程树内运行时，本脚本成功解析到真实窗口（hwnd `655594`），并断言通过 `FLASHWINFO size is 32`、`start leaves GetLastError = 0`、`stop leaves GetLastError = 0`，退出码 `0`。

---

## 已核实的技术事实

以下均对**本机 DSH 分发实测确认**（源码级读取 `app.asar`，非推测）：

- **client 加载器**：`window.__ModuleLoader__` 是 HTML 注入的引导门面 `{ mode:"queue", pendingQueue, load(registration), create(options) }`；`load` 只是入队，模块系统随后调用 `factory(require)`。cordis 判定插件用 `object && typeof object === 'object' && typeof object.apply === 'function'`（`isApplicable`），否则抛 “invalid plugin, expect function or object with an \"apply\" method”。
- **`goal/change` 载荷没有 turn**：其唯一构造点是 `{ kind:'goal/change', version:1, operation, goal, roundsStarted, createdAt, updatedAt }`。同理 `SessionHeader` 无 turn。turn 只能从 `turn/start`（`event.data.turn`）等事件跟踪。
- **`turn/start` / `turn/end` 载荷**：`turn/start` 为 `{ turn }`；`turn/end` 为 `{ turn, reason }`，`reason` 是**对象**，`reason.kind` ∈ `completed | blocked | max-tokens | aborted | error | interrupted | forked`；成功值是 `completed`（**不是** `complete`），`interrupted`/`forked` 是分叉/中断的正常收尾，不算错误。
- **`goal/change` 的 `operation`** ∈ `create | edit | pause | resume | complete | block | clear`，`goal.phase` ∈ `active | paused | blocked | complete`。
- **`dshDesktop` 的真实来源**：preload 无条件 `exposeInMainWorld("dshDesktop", location.protocol === 'dsh-app:' && location.hostname === 'app' && process.isMainFrame ? createProductApi() : { protocolVersion: 1 })`。所以普通页面也有该全局、但只是桩；判定必须以 origin 为主。
- `FLASHWINFO` 在 x64 下 `size === 32`，成员偏移 `cbSize:0, hwnd:8, dwFlags:16, uCount:20, dwTimeout:24`。
- koffi 版本 **3.1.1**；无顶层 `sizeof`（用结构体的 `.size`）；函数通过 `library.func(signature)` 声明；指针返回 **BigInt**。`FlashWindowEx` 可直接传结构体对象；返回值是**此前的闪烁状态**，不是成功标志。
- `ctx.on(name, fn, { global: true })` 的 `global` 是**必需**的：cordis 否则会按派发上下文的 filter 过滤掉其他会话的事件。
- `webServer.register({kind, path, handler})` 返回释放函数；`text/event-stream` 被显式排除在 gzip 之外。
- 子代理会话为 `session.header.origin === 'subagent'`；带 `header.parentSession` 的派生会话同样应按委派处理。
- **`SessionHeader` 没有 `title` 字段**（字段仅 `version,id,createdAt,cwd,parentSession,isSeeded,origin,delegationDepth,agentPreset`）；标题来自独立的 `session/title` 事件。按 `header.title` 读标题会**永远取到 undefined**。
- 桌面渲染进程为普通沙箱渲染器，主进程权限处理器对**所有非 media 权限**直接放行，Web `Notification` API 在桌面端**可用且已获授权**。preload **未暴露任何通知 IPC 通道**。
- 从插件路径 `require('@koromix/koffi-win32-x64')`（裸包名）**实测失败**（`MODULE_NOT_FOUND`：JS 封装在 asar 内、二进制在 asar 外）；按**绝对路径** `require` 落盘的 `koffi.node` **实测成功**。因此必须自行推导 `resources/app.asar.unpacked/...` 下的 `.node` 路径。

---

## 运行时验收与剩余边界

本机 desktop profile 已完成端到端验收：真实任务板 execution 成功结算后，Host SSE 输出 `task` notice，用户确认 DSH 任务栏黄色闪烁且系统通知正常弹出。另有真实 SSE 探针验证 Host 路由返回 200 并传送 ask、turn、task 事件。

仍保留以下边界：

1. 通知点击只做 renderer 能力范围内的 `window.focus()`，不承诺恢复最小化窗口。
2. 多窗口/多桌面场景仍只选择当前 DSH 进程树内第一个可见顶层窗口。
3. 全新 Client 连接有意不补发历史事件；如果通知恰好发生在页面完整重载的短窗口内，该通知可能被放弃，以换取已读通知绝不重复弹出。
4. 插件复用 DSH 私有 koffi native binding；DSH 升级改变布局时会告警一次并降级为仅系统通知。
