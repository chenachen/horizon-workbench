# Horizon 插件性能修复与复测 · 2026-12-11

针对[原分析](PLUGIN_PERFORMANCE_20261211.md)的六处开销修改了 Git、编辑器、插件状态刷新、宿主初始化和资源概览。基线源码为 `58ed9e8`，复测使用当前工作区。设备为 Apple M2 Pro、32 GiB、macOS 26.3.1。

| 场景 | 修复前 | 修复后 |
|---|---:|---:|
| Git 分支页刷新，一个 64 MiB 未跟踪文件 | 618 ms，读取文件两遍 | 306 ms，读取一遍 |
| 同仓库读取提交历史 | 287 ms | 72 ms |
| 编辑一条 5 万字符 JS 行，WKWebView 同步编辑中位数 | 142 ms | 2 ms，重复测量 4 ms |
| 打开 4 MiB 文件的完整差异，首屏所需续页请求 | 32 次 | 0 次 |
| 读完整份差异，32 个续页累计消耗的缓存字节 | 132.02 MiB | 4.01 MiB |
| 访问 10 个项目后，当前项目一次插件事件触发的列表查询 | 11 次；同时查看全局列表时 22 次 | 1 次；同时查看全局列表时 2 次 |
| 再次启动时重写的未变化语言包文件 | 38 个，1,621,279 B | 0 个，0 B |
| 资源连续 20 次轮询无变化时，工作台外壳重新渲染 | 20 次 | 0 次 |

### Git

分支信息和工作区状态现在共用一次状态扫描。历史查询仅读取 HEAD、浅克隆标记和提交记录。侧栏隐藏且没有可见的工作区差异或冲突视图时，暂停状态轮询，恢复显示时重新查询。用户启用的远端定时 fetch 保持原配置。写操作继续按当前索引和实际变更内容校验版本。

分支与历史数据来自新旧 release Git 子进程。两个版本在同一临时仓库交替运行，取九轮中位数。[查询耗时和 Git 命令](results/plugin-analysis-20261211/git-refresh-after.json) · [可见性、远端引用与自动刷新测试](../../apps/desktop/tests/git-panel-refresh.mjs)

大 diff 改为有分页索引的 UTF-8 补丁缓存。首次回复即可显示，滚动、下一处变更与手动加载按需取页。4 MiB、65,536 行的文件只改中间一行，全量加载时子进程请求耗时之和从 **440 ms 降至 328 ms**，为五轮交替测试的中位数。逻辑读取量包括索引和续页正文，系统缓冲预读不在该计数内。真实 Git 子进程连接 Chromium 差异页时，确认首屏无续页请求，跳到中部变更读取 16 页。[缓存 A/B](results/plugin-analysis-20261211/git-diff-after.json) · [修复前首屏](results/plugin-optimization-20261211/diff-first-page-before.json) · [修复后首屏](results/plugin-optimization-20261211/diff-first-page-after.json)

对中英文、emoji、跨页长行、多段变更、末行无换行逐页比对，两种上下文模式共 18 页和 76 个附加偏移均保留原正文、行号、游标及错误码。AI 上下文从同一份补丁取全文，保留仓库、版本、有效期和正文长度检查。[偏移对照](results/plugin-optimization-20261211/diff-offsets.json) · [原生 AI 快照测试](../../apps/desktop/src-tauri/tests/git_diff_snapshot.rs)

### 编辑器

TextMate 对长行按需启动 Worker。正文先更新，颜色随后应用。短行沿用同步路径。测试只统计替换一个字符时的同步编辑阶段，后台仍需完成分词。1,000 字符行在两种引擎均约 4 ms。10,000 字符行在两轮 WKWebView 测试中均为 2 ms，原来为 30 ms；50,000 字符行在两轮 Chromium 测试中分别为 1.4 和 1.5 ms，原来为 115.8 ms。大文件既有只读策略未改。[WKWebView 首轮](results/plugin-optimization-20261211/editor-webkit.json) · [重复测量](results/plugin-optimization-20261211/editor-webkit-repeat.json) · [Chromium](results/plugin-optimization-20261211/editor-chromium.json) · [重复测量](results/plugin-optimization-20261211/editor-chromium-repeat.json)

生产 Vite 构建在原生 WKWebView、`tauri://localhost` 与桌面 CSP 下实际加载了 Worker 和 WASM，验证跨包语法、跨行注释、连续编辑、切换标签，以及 Worker 加载失败后正文仍可编辑。该探针创建的 3 个 Worker 均已释放。[复现方式与运行结果](results/plugin-optimization-20261211/textmate-native-scheme/README.md)

### 插件、启动和资源

- 插件生命周期共用一个原生监听。项目事件定向刷新；全局列表打开时同时更新汇总。全局撤销仍覆盖后台实例，离开且无实例的项目释放订阅。无实例及十个项目均有实例的两组探针，查询数结果一样。窗口 resize 不再请求整个插件列表。[普通项目](results/plugin-optimization-20261211/events.txt) · [含后台实例](results/plugin-optimization-20261211/events-retained.txt) · [外观探针](results/plugin-optimization-20261211/appearance.txt)
- 内置资源按内容同步。注册表无变化则跳过写入。缺失或损坏的内置资源仍会修复，外部、卸载及其他版本的包保留原策略。已有注册表时，原生插件初始化中位数从 **4.42 ms 降至 1.88 ms**（15 次）。单次 `app_bootstrap` 共用一次注册表读取，中位数从 **3.87 ms 降至 0.57 ms**（100 次）。二者都是原生调用耗时。[对照数据](results/plugin-optimization-20261211/startup-comparison.txt) · [探针源码](results/plugin-optimization-20261211/startup-comparison.rs)
- 资源徽标仅订阅资源列表，最近读取时间与读取错误由设置页单独订阅。无项目时不查询，不创建定时器。窗口隐藏时撤销定时器，恢复时立即补查。有项目且窗口可见时，仍每三秒补查缺少完整生命周期事件的 Git、搜索等任务；同一份列表无变化时，工作台外壳不重新渲染。[前端场景测试](../../apps/desktop/tests/project-activity.mjs) · [运行结果](results/plugin-optimization-20261211/project-activity.txt)

### 回归与复现

恢复草稿、编辑器生命周期、大文件唤醒、语义导航、插件配置草稿及进程日志重试共六项 Chromium 组件回归、47 个阶段通过。[结果摘要](results/plugin-optimization-20261211/component-regressions.json)

在仓库根目录运行可复现以下定向检查。WebKit 探针需要 macOS 与 Swift。

```sh
node apps/desktop/tests/git-panel-refresh.mjs
node apps/desktop/tests/git-diff-paging.mjs
node packages/editor/tests/long-line-highlighting.mjs --webkit
node packages/editor/tests/long-line-highlighting.mjs
node apps/desktop/tests/project-activity.mjs
node docs/verification/results/plugin-optimization-20261211/events.cjs --retained
```

Git 子进程对照脚本接受旧、新两个 release 二进制及 JSON 输出路径。[分支与历史基准](results/plugin-analysis-20261211/git-refresh-benchmark.py) · [补丁分页基准](results/plugin-analysis-20261211/git-diff-benchmark.py)。本轮没有运行 Windows 原生界面。前文的 Git 子进程耗时、组件耗时和总内存分别计量。

### 最终 macOS 应用

最终 arm64 release 通过严格签名校验。隔离副本使用独立的 HOME 和应用标识，连续两次启动均能从欢迎页打开插件中心并返回，34 个内置包齐全。第二次启动前后，38 个语言包文件的内容和修改时间均保持不变。宿主 Rust 全套 174 项通过、5 项既有用例忽略，Git 全套 30 项通过。桌面 `src` 的 98 项 Vitest 用例和 TypeScript 检查通过。[原生应用验证记录](results/plugin-optimization-20261211/macos-release.json)

第二次启动停在无项目欢迎页后采样 125.07 秒。去掉前 60 秒，剩余 62 个样本、64.83 秒，归属进程稳定为 6 个。全关联 physical footprint 均值 **111.53 MB**，WebContent 占 **41.53 MB**，CPU 均值为单核的 **0.016%**。窗口起末均在屏幕上，采样过程中前台状态发生变化。先前测得 324.95 MB 的用户实例有不同版本和工作状态，两组不能用来计算节省比例。用户安装版未被替换。
