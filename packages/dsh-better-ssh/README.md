# DSH Better SSH（远程文件）

独立的 Better Sidebar 附属包。复用原 SSH 插件的主机、认证和连接池，不修改 DSH、Better Sidebar 或 SSH 本体。已针对 DSH Desktop `0.2.2-rc.5`、Better Sidebar `0.32.1`、`@linxin666/dsh-ssh 0.4.20` 开发；不要把其他版本视作已验收。

## 安装与授权

1. 在 DSH「插件 → 添加插件」安装本目录或 `dist/dsh-better-ssh-0.6.3.tgz`。在当前 Desktop profile 已安装链接原型的情况下，**直接完全退出再启动 DSH 桌面端**即可加载更新后的目录，不要重复安装。若插件管理器显示「需要重启」，网页刷新不足以激活。
2. 仍用原 SSH 插件管理主机和凭据。默认**零开放**（工作区与每个会话初始均锁定全部 SSH 主机，互不继承）：
   - 打开右侧「远程文件」，在上方「SSH 主机锁定」面板的「工作区开放列表」中勾选允许该工作区使用的 SSH 主机池（不同工作区完全独立）；
   - 再在「当前会话开放主机」中勾选要开放给**当前会话**的 SSH 主机（同一工作区的不同会话各自独立、默认零开放，且始终受所属工作区开放列表限制；取消工作区勾选将立即收回该工作区下所有会话权限）；
   - 开放主机后再选择主机点击「添加授权目录」，填远端绝对路径（例如 `/home/user/project`）并点击「授权并打开」。初始没有任何目录授权；输入 `/` 不会授权整台服务器。
   - 也可在插件设置中管理 `workspaceHosts`、`sessionHosts` 与 `roots`，下例仅供参考：

   ```yaml
   desktopLinkPort: 45877
   workspaceHosts:
     "<workspaceId 或 cwd:<规范化路径>>":
       - lab
       - gpu
   sessionHosts:
     "<sessionId-1>":
       - lab
     "<sessionId-2>":
       - gpu
   roots:
     lab:
       - /srv/project
       - /home/user/notes
   ```

   工作区与会话的 SSH 主机锁定同时作用于本插件（远程文件浏览、编辑、预览、上传下载与 `remote_file_link`）以及 **Agent 调用原 `@linxin666/dsh-ssh` 的 SSH 工具**（通过 DSH 工具守卫拦截 `ssh_exec`、`ssh_upload`、`ssh_download`、`ssh_forward`/`ssh_tunnel`、`ssh_cluster`、`ssh_list` 等调用）。原 SSH 独立面板中的手动终端/端口转发界面不受本插件修改。

3. 远端需要 Linux、Python 3、标准 `/proc` 和支持 `renameat2(RENAME_NOREPLACE)` 的运行库／文件系统。主机账户只需要目标目录的普通访问权限；无需 sudo。传输会检查授权根目录及祖先的所有权和可写权限，不能安全使用的目录会拒绝传输。请先用测试目录验收。

## 远程资源管理器

- 在桌面会话右侧点「+」→「远程文件」，选择 SSH 主机和目录。目录逐级加载，支持光标处右键菜单、键盘操作、刷新以及文件名／内容搜索；双击文件、按 Enter 或右键点「预览文件」会在右栏打开原生预览。若要修改 SSH 上的原文件，请右键选「编辑远程原文件」；同会话可在远程编辑器内切换多个文件。
- 右键可复制远端绝对路径，或复制相对于当前授权根目录的路径。「重命名」或 `F2` 只改名称；跨目录移动用「移动」。可新建、移至远程回收区并撤销、上传和下载。普通文件可在右键菜单中永久删除，须单独确认且无法撤销；不会递归删除目录。移动不覆盖，也不跨文件系统复制。终端和端口转发在原 SSH 面板使用。
- UTF-8 文本可分页预览，小于或等于 1 MiB 可编辑；`Ctrl+S`（macOS `⌘S`）保存。与其他进程修改发生冲突时保留当前页面中的草稿，不静默覆盖。草稿没写入磁盘或会话日志，完全刷新或退出前请先保存。二进制不在线编辑，可下载。传输单文件上限 100 MiB；搜索上限为 5,000 个文件／64 MiB／200 条结果，并标记截断。
- 远程操作不跟随符号链接，不访问授权根之外。插件用私有 `.dsh-better-ssh` 保存操作回执、回收文件和暂存。正常完成会清理传输暂存；断线时远程清理可能无法完成。已回收的文件与操作回执默认保留，不会自动清理。SSH 传输开始后，上游不支持立即取消；取消会阻止可取消的后续提交，但已开始的提交可能需要刷新判断结果。版本比较也不能阻止不受此插件控制的外部程序同时写入。

## 在文档与会话里放链接

- **DSH 会话内原生跳转**：
  - 模型可调用 `remote_file_link(alias, path, label)` 生成标准 HTTP 链接（默认以文件名作链接文本；支持传入已开放 SSH 主机的任意合法绝对路径，不连接 SSH）。
  - 在 DSH 会话中，模型直接输出的 **DSH 原生远程路径链接**（如 `[report.md](/srv/project/report.md)`、`[report.pdf](/srv/exp/report.pdf)`）以及 **`ssh://alias/path`** 链接也会被自动接管。
  - 在会话内点击远程文件链接时，若目标主机已向当前工作区/会话开放且路径命中 `roots`，将**直接拉取只读安全快照并打开 Better Sidebar / DSH 原生预览**；若主机已开放但目录尚未授权，右侧栏将展示「授权目录并立即预览」一键授权卡片；目录链接则定位到远程文件树。
- **外部 Word、PDF 或 HTML**：将 `remote_file_link` 返回的 URL 写入实际超链接（手写示例见下）。在本机浏览器点击「发送到桌面」，回到 DSH 后仍保留桌面确认弹窗，再在目标会话确认打开。链接只对运行该插件的同一台电脑有效；不会将远程文件上传到网页。桌面端须已运行，阅读器可能要求确认链接；若系统协议未切回窗口，请手动回到 DSH。若调整端口，旧链接仍指向旧端口。

```text
http://127.0.0.1:45877/open#v=1&alias=lab&path=%2Fsrv%2Fproject%2Freport.md
```

- [Markdown](fixtures/external-link.md)、[Word](fixtures/external-link.docx)、[PDF](fixtures/external-link.pdf) 与 [HTML](fixtures/external-link.html) 验收样件使用占位别名 `pilot`。未配置该别名时，可以核对确认页上的别名和路径；确认后显示未授权是预期结果，不访问 SSH。

## 原生预览的范围

- 文本、Markdown、代码和静态 HTML 不超过 2 MiB；PDF、PNG/JPEG/GIF/WebP 等位图，以及 `.docx`、`.xlsx`、`.pptx` 不超过 24 MiB。PDF、图片和 Office 使用 DSH 原生查看器；Office 需原生转换器可用。无法预览的文件仍可通过远程文件树下载。
- Markdown 和 HTML 不自动加载本机文件、相对资源或远端附件；静态 HTML 不执行脚本。Office 拒绝宏、嵌入对象和外部关系（包括含外部超链接的 Office 文件作为**预览目标**）。PDF 和图片沿用 DSH 原生渲染器，格式检查不等于恶意文档检测。
- 首次打开直接准备受限快照；下载后的远端暂存清理在后台进行。再次打开现有预览时会先核对远端版本，未改动则直接打开同一副本。
- 临时文件不放进工作区。关闭最后一个引用标签才清理；收起侧栏、切换会话或浮动标签不是关闭。未认领的副本约 1 分钟后清理，失联且不再续租的副本约 30 分钟后回收；下次启动清理已退出宿主的遗留目录。原生 Office 转换缓存由 DSH 自己管理。

## 构建和验证

```sh
npm ci
npm run build
npm test
npm pack
```

Node 测试覆盖链接交接协议、宿主授权和传输桥、客户端逻辑、远程 helper 线协议。真实 Linux 文件系统用例在 Windows 上跳过；可在 Linux 本地运行 `node --test tests/remote-engine.test.mjs`。不要将本地测试视作对真实 SFTP 或各种桌面阅读器的验证。
