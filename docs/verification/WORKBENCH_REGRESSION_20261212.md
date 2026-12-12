# Horizon 工作台修复与回归记录

2026-12-12，在 macOS 的当前工作区验证。编号沿用本轮 21 项审查清单。先做源码与生产构建回归，再用本地打包的 Apple Silicon 应用进行原生验收。

## 验证结果

| 范围 | 通过 | 说明 |
| --- | ---: | --- |
| 桌面前端与共享包 Vitest | 215 | 桌面 106，共享包 109 |
| Node 测试 | 32 | 插件 21，桌面反馈 11 |
| Rust 桌面宿主 | 182 | 默认忽略 5 项，另跳过将临时文件移入系统废纸篓的用例 |
| Rust Git 服务 | 30 | 使用本地临时仓库 |
| Chromium | 18 个脚本 | 桌面和编辑器各 9 个，单独统计 |
| macOS WKWebView | 1 轮离屏检查 | 加载生产构建，使用内存中的模拟宿主和非持久化存储 |

TypeScript、Vite 生产构建和 `git diff --check` 通过。前四组共 459 项通过，未把浏览器脚本的各步骤重复计入。

## macOS 实机验收

在单屏 Mac mini、macOS 26.3.1、Apple Silicon 上构建 Tauri Release，将 DMG 只读挂载并复制应用到临时目录。通过 LaunchServices 启动独立实例，使用系统辅助功能接口定位控件，向该实例发送键盘事件。配置目录、项目、Git 仓库与远端均为测试数据。没有替换已安装应用，也没有操作用户原有的 Horizon 实例。

| 原生场景 | 实测结果 |
| --- | --- |
| 中文输入与文件保存 | 系统简体拼音输入 zhongwen，空格确认后编辑器显示“中文”。在总览和插件中心按 ⌘S 不改磁盘，⌘W 返回原草稿。回到编辑器按 ⌘S，磁盘包含“中文”。 |
| 自动保存 | 设为 5 秒，先验证正常延迟写入。再次编辑后在 5 秒内关闭，7 秒后新内容仍仅在编辑器和恢复稿。 |
| 关闭与恢复 | ⌘W 弹出保存确认，取消保留输入。⌘Q 选择“保留恢复草稿”，正常退出。新实例从该测试配置恢复草稿，手动保存前原文件保持不变。 |
| 项目切换与休眠 | 使用文件树打开并固定 40 个标签，在两个项目间来回切换 10 轮。手动休眠并恢复项目后仍有 40 个文件标签，活动文件为 file-037.txt。Ctrl+Tab 到首个标签，再反向切回正常。 |
| 文件变更 | 确认期间替换同名临时文件，应用拒绝删除。第 201 个文件保存后仍在可见行。51 MiB 文本分块读取至第三页，外部等长改写后阻止继续读取。 |
| 搜索与同名标签 | 同行三次命中显示 3 处，向右两次并回车定位到第 2 行第 16 列。根目录与 a 目录下的 index.ts 可区分。 |
| Git 操作 | 切换项目恢复为仅提交。发布无上游分支时显示远端选择，未选择时推送按钮禁用。差异页切回文件树后仍能操作暂存。取消时暂存区不变，仅暂存磁盘时逐字节比对相同，编辑器仍保留新输入。四个本地裸仓最终均无引用。 |
| 窗口与专注模式 | 在 640、959、960、961 和 1280 像素窗口宽度下操作。窄窗与专注模式的侧栏、AI 抽屉互斥。Esc 先取消新建，再收起抽屉并把焦点送回按钮。 |

查看实机截图可核对[拼音输入](screenshots/workbench-20261212/chinese.png)、[拒绝移除变化后的文件](screenshots/workbench-20261212/protected-delete.png)和[草稿恢复](screenshots/workbench-20261212/draft.png)。

### 实机发现与修复

窗口为 640 × 480，连续放大到 200% 后，可用视口约为 320 × 240 CSS 像素。原先[右侧按钮和文件树被裁切](screenshots/workbench-20261212/zoom-before.png)。现已压缩顶栏和侧栏间距，为[文件树与操作按钮](screenshots/workbench-20261212/zoom-after.png)保留空间，同时增加[设置页可滚动内容的高度](screenshots/workbench-20261212/settings.png)。

原先终端与编辑区合计高度会超过窗口。修复后终端与状态栏留在窗口内，极矮窗口中暂时缩小终端并收起路径行。会话下拉框保留工作目录提示。新增回归检查八套布局的顶部按钮、文件树滚动范围、编辑器和终端输入区。终端用例包含可换成多行的长目录名。

### 采样边界

本轮原生测试使用多次本地 Release 构建。以下数据来自修复过程中的实机测量，包含宿主和由采样工具归属的 WebKit 等进程。构建期间没有清空系统缓存。

| 场景 | 采样范围 | 物理内存中位数 | 其他观察 |
| --- | --- | ---: | --- |
| 文件、Git、缩放及休眠操作 | 370 秒，181 个采样点 | 228 MiB | 峰值约 308 MiB |
| 保留 40 个标签，文件树展开，终端收起 | 空闲 122 秒，取第 60 秒后的 59 个点 | 203 MiB | CPU 占单核中位数 0.10%，P95 为 3.03% |

空闲测试结束时应用处于后台，测试期间同机还在进行编译。未做小时级压力测试、多显示器或整机睡眠验证。项目休眠指应用内释放项目资源。

### 工作台首轮验收包

本地验收包位于 `artifacts/macos/native-20261212-437947bb/`，沿用版本 0.1.0。DMG 通过镜像校验，ZIP 通过完整性测试，两者提取出的应用各有 2,142 个普通文件，内容及权限与 Release 构建一致。已通过本地 ad hoc 签名校验，未使用 Developer ID 签名或公证。安装包摘要见同目录 `SHA256SUMS`，采样摘要见 `verification.json`。

首轮 DMG 的主程序 SHA-256 为 `437947bb6d88d17eae01c87214fac45133519aa0e7b22bbc5ec48d612f2ff819`。从该镜像复制并启动后，恢复 40 个标签，保留活动文件 file-037.txt。在 640 × 480 窗口分别复测 150%、175%、200% 缩放，检查侧栏与顶部操作。200% 下在[真实 zsh 终端](screenshots/workbench-20261212/terminal.png)逐键输入 `echo ok`，可见输出和下一行提示符。正常结束该进程并退出测试应用。用户原有 Horizon 进程仍在运行。

### 插件作用范围提示复测

原先在插件中心下方点“启用”或“恢复”，全局限制提示出现在列表顶部。现将原因与切换按钮放在对应扩展的操作区下方。切换到“所有项目”后仍需明确执行一次操作，也可返回“当前项目”。

[工作台导航脚本](../../apps/desktop/tests/workbench-navigation.mjs)使用 Chromium 加载生产构建，模拟 Tauri 调用。在已安装、发现扩展、详情和运行状态四处检查提示与原操作按钮的可见性。还验证重复点击、Esc 取消、搜索和分类变化清理提示，以及切换范围不写入。全局启用和恢复各发出一次请求，均未附带项目 ID。已安装列表另测了 320 × 240 CSS 像素视口。

本次追加复测通过 TypeScript 检查、桌面 106 项单测、插件 21 项单测和工作台导航脚本。以上用例与首轮回归有重叠，未重复计数。

随后从新版 DMG 启动隔离的 Horizon 实例，通过 macOS 辅助功能操作四个入口。核对临时配置中的 `extensions/registry.json`，未操作原有应用或配置。

- 已安装列表的[终端卡片](screenshots/workbench-20261212/plugin-scope.png)就地提示全局停用。Esc 收起提示，焦点回到“启用”。在 640 × 480 窗口放大至 200% 后，[切换前](screenshots/workbench-20261212/plugin-zoom.png)和[切换后](screenshots/workbench-20261212/plugin-zoom-global.png)都能同时看到原按钮和完整提示。
- 终端插件保持版本 1，直到明确点击全局启用后升为 2。确认全局暂停后升为 3。在[运行状态](screenshots/workbench-20261212/plugin-resume.png)选择切换范围时，仍为已暂停。再次点击“恢复”后升为 4，状态变成“待激活”。各次切换前后注册表 SHA-256 均一致，未产生项目覆盖。
- 在发现扩展中对 Markdown 预览点击启用后取消，再进入[详情](screenshots/workbench-20261212/plugin-details.png)，切换到所有项目并返回当前项目。整个过程注册表 SHA-256 不变。

此次复测包位于 `artifacts/macos/native-20261212-9992f614/`，版本仍为 0.1.0。DMG 与 ZIP 解出的 2,142 个普通文件及权限均与 Release 应用一致，主程序 SHA-256 为 `9992f6142f4cdc7d135ea3bf4c2812705e46f01108a379212b5b1bb252f9f8b7`。安装包摘要见 `SHA256SUMS`，终端插件状态记录见 `plugin-scope.json`。通过本地 ad hoc 签名校验，未使用 Developer ID 签名或公证。首轮的其他原生验收项目未在该包上重复执行。

## 逐项验证

| 编号 | 通过的场景 | 主要回归用例 |
| --- | --- | --- |
| 1 | 切换项目后快捷键恢复为本地提交。无上游且存在多个远端时，需要选择目标后才能推送。 | [Git 操作](../../apps/desktop/tests/git-actions.mjs) |
| 2 | 关闭请求未返回时继续输入，保留新内容并重新关联文档。拒绝关闭后仍可编辑。 | [编辑器状态](../../packages/editor/src/store.test.ts)、[编辑视图](../../packages/editor/tests/view-lifecycle.mjs) |
| 3 | Pi 审查绑定任务副本的内容哈希。预览后副本变化时，应用失败，原文件不变。删除需明确传入空哈希。 | [Rust 审查](../../apps/desktop/src-tauri/src/agent_review.rs)、[Pi 审查](../../apps/desktop/tests/agent-review.mjs) |
| 4 | 打开删除确认前记录文件路径与版本。确认期间重命名、替换或产生未保存编辑时中止操作。 | [文件树](../../apps/desktop/tests/file-explorer.mjs)、[原生文件事件](../../apps/desktop/src-tauri/tests/file_events.rs) |
| 5 | 关闭延时自动保存后，前后台项目的旧定时器不再写盘。重新启用时不会补写旧稿。 | [编辑器状态](../../packages/editor/src/store.test.ts) |
| 6 | 从 Git 切回文件树后仍可在差异页暂存。可取消、仅暂存磁盘版本，或在保存失败后重试。 | [Git 操作](../../apps/desktop/tests/git-actions.mjs) |
| 7 | 历史请求乱序返回时保持当前会话。最早页可返回最近消息，满 100 条后翻页不漏消息。 | [Pi 历史](../../apps/desktop/tests/agent-history.mjs)、[会话状态](../../apps/desktop/src/features/agent/store.test.ts) |
| 8 | macOS 和 Windows 键位下，总览、插件中心和 Git 差异页优先退出当前页。背后的文档不会被关闭，草稿不会被保存。 | [工作台导航](../../apps/desktop/tests/workbench-navigation.mjs) |
| 9 | 内容保存保留已加载的第二页和滚动位置。原生监听器在子目录增删时通知父目录。 | [文件树](../../apps/desktop/tests/file-explorer.mjs)、[原生文件事件](../../apps/desktop/src-tauri/tests/file_events.rs) |
| 10 | 同一行内多个命中按实际数量统计，键盘可逐处定位。覆盖跨批次 101 个命中。 | [搜索与快速打开](../../packages/editor/tests/quick-open.mjs) |
| 11 | 损坏的恢复稿保留在原位置并提示用户，其他有效恢复稿仍可访问。 | [原生恢复](../../apps/desktop/src-tauri/tests/file_recovery.rs)、[恢复面板](../../packages/editor/tests/recovery-notice.mjs) |
| 12 | 640、959、960、961 px 边界及专注模式下验证面板互斥、焦点恢复、逐层退出和搜索草稿保留。放宽窗口后恢复原布局。 | [工作台导航](../../apps/desktop/tests/workbench-navigation.mjs) |
| 13 | 只读大文件翻页按文件标识、长度及变更时间检查版本。覆盖同长度且保留修改时间的改写。写盘仍走完整哈希校验。 | [原生分块读取](../../apps/desktop/src-tauri/tests/file_recovery.rs)、[唤醒分块文件](../../packages/editor/tests/chunked-wake.mjs) |
| 14 | 冷恢复 40 个标签，初始文档打开请求从 41 次降到 1 次。其余标签选中时加载并恢复位置。 | [编辑器状态](../../packages/editor/src/store.test.ts) |
| 15 | Pi 查看文件使用本轮审查索引，翻页不再遍历整个任务副本。为防止跨版本拼接，每页仍会读取并校验当前文件。 | [Rust 审查](../../apps/desktop/src-tauri/src/agent_review.rs) |
| 16 | 模拟计时下，Git 空闲首分钟轮询从 10 次降到 3 次，稳定后每分钟 1 次。文件通知、手动刷新、切回前台会触发更新。 | [Git 刷新](../../apps/desktop/tests/git-panel-refresh.mjs) |
| 17 | 超过 128 KiB 或 5,000 行时标明部分差异，完整文本可翻页。接受前列出未完整展示的文件并要求确认。 | [Pi 审查](../../apps/desktop/tests/agent-review.mjs) |
| 18 | 同名标签显示可区分的目录后缀，关闭重复项后恢复短名称。 | [焦点与标签](../../packages/editor/tests/focus-navigation.mjs) |
| 19 | 八套主题、两种模式、四层背景共 64 组次要文字对比度均达到 4.5∶1。文件工具按钮至少为 24 × 24 px。 | [外观](../../packages/appearance/src/index.test.ts)、[工作台导航](../../apps/desktop/tests/workbench-navigation.mjs) |
| 20 | 无活动项目时，侧栏、搜索、Git、AI 及两处终端入口禁用，命令面板仍可打开。 | [工作台导航](../../apps/desktop/tests/workbench-navigation.mjs) |
| 21 | 640 × 480 下砂岩导航宽 64 px，可区分 Dashboard 和 Docs。宽窗恢复至 180 px。八种布局的文件栏操作均未被裁切。 | [工作台导航](../../apps/desktop/tests/workbench-navigation.mjs) |

## 实测范围

- 100 MiB 文本在热缓存下分成 400 页，每页 256 KiB。一次临时探针实测 debug 宿主读取总计 242 ms，中位数 0.276 ms，P95 为 1.668 ms。数据不含前端渲染与进程间通信，不作端到端耗时承诺。
- 工作台脚本加载 Vite 生产构建，以内存响应替换 Tauri 接口。另用系统 WKWebView 离屏检查砂岩导航、文件工具栏、总览快捷键和专注模式。Windows 键位通过模拟平台验证，大文件元数据逻辑做过 Windows 目标的独立编译检查。未运行 Windows 客户端。
- Git 服务和 Pi 写入逻辑使用临时目录及本地测试数据，未推送到用户远端，未连接真实模型。外部工具仅改动 `.git` 且未发出文件通知时，前台空闲面板最多等待约 60 秒，也可手动刷新。
- Rust 默认忽略项包括 Pi 实例、系统钥匙串、两项真实语言服务和一个子进程夹具。真实 TypeScript 7 语言服务器的浏览器脚本也未执行。

## 从仓库根目录复测

以下命令需要项目依赖、Chromium 和 Rust 构建环境。两组 Vitest 分开执行，以免把文档中的历史测试副本当作当前源码。

```sh
npm run desktop:check
npm run desktop:build
./node_modules/.bin/vitest run --root apps/desktop src --cache=false
./node_modules/.bin/vitest run --root packages --exclude 'plugins/tests/**' --cache=false
node --import tsx --test packages/plugins/tests/*.test.ts
node --test apps/desktop/tests/*.test.mjs
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --offline -- --skip file_trash_uses_native_trash_without_finder
cargo test --manifest-path apps/git-service/Cargo.toml --locked --offline

for script in apps/desktop/tests/*.mjs packages/editor/tests/*.mjs
do
  case "$script" in
    *.test.mjs|*/real-language-services.mjs) continue ;;
  esac
  node "$script" || exit 1
done
```
