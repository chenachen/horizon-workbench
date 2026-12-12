# Horizon 插件性能分析 · 2026-12-11

对应修改及同场对照见[修复与复测](PLUGIN_PERFORMANCE_FIXES_20261211.md)。

建议先处理 Git 后台刷新、长行编辑和大 diff 分页。第一项在用户看不到 Git 面板时也会发生，后两项直接影响输入和阅读。多项目插件事件和启动时重复写盘可单独修复。

本轮分析源码 `58ed9e8`。本机为 Apple M2 Pro、32 GiB、macOS 26.3.1。编辑器使用当前工作区组件，Git 测试使用仓库的 macOS release sidecar，所有测试仓库和注册表均为临时数据。以下耗时均为本机样本，各项不相加。

## 1. Git 分支页重复扫描，侧栏隐藏后仍刷新

开启自动刷新并选中 Git 时，工作台可见就每 6 秒请求一次完整状态。收起侧栏或打开全页插件中心只会隐藏侧栏，Git 面板仍然挂载。在分支页，每个新状态又触发一次分支查询，服务在查询分支前重新计算完整状态。计算过程中会读入 Git 索引，并对返回列表中可读的变更文件和未跟踪文件逐个计算内容哈希。[工作台挂载](../../apps/desktop/src/App.tsx#L475) · [刷新条件](../../apps/desktop/src/features/git/GitPanel.tsx#L190) · [分支刷新](../../apps/desktop/src/features/git/GitPanel.tsx#L333) · [文件哈希](../../apps/git-service/src/lib.rs#L396) · [分支查询](../../apps/git-service/src/lib.rs#L902)

| 单次本地子进程耗时中位数 | 干净仓库 | 加入一个 64 MiB 未跟踪文件 |
|---|---:|---:|
| 查询状态 | 73 ms | 264 ms |
| 查询分支 | 101 ms | 289 ms |

分支页一次完整刷新会读取该文件两遍，合计 **128 MiB 逻辑读取**。系统页缓存可能承担其中大部分，SHA-256 仍需计算。每个操作预热一次，再轮换顺序各测 9 次。Git Trace2 另行确认两种查询分别执行 5 和 7 个 Git 命令。[原始样本](results/plugin-analysis-20261211/git-read.json)

**改法**　先在 Git 面板隐藏且没有可见视图依赖该快照时暂停自动查询，重新显示或用户主动刷新时补查。随后让状态和分支列表共用本轮快照。分支引用可单独变化，仍需刷新引用。暂存、提交等写入继续校验仓库和文件版本。验收时应覆盖侧栏隐藏一分钟、重新展开、外部修改文件和外部新增分支。

## 2. 一行压缩 JavaScript 足以阻塞输入

单行重复 `sum+=items[i].value;`，每次替换行首一个字符。两组均启用相同的 CodeMirror JavaScript 结构解析器，只切换 Horizon 的 TextMate 高亮。每组预热两次，记录接下来 9 次同步编辑事务的中位耗时。

| 单行长度 | macOS WKWebView，开高亮 | macOS WKWebView，关高亮 | Chromium，开高亮 |
|---|---:|---:|---:|
| 1,000 字符 | 4 ms | 1 ms | 4.1 ms |
| 10,000 字符 | 30 ms | ≤1 ms | 25.3 ms |
| 50,000 字符 | **142 ms** | **≤1 ms** | **115.8 ms** |

WebKit 使用独立离屏视图，关高亮时有样本低于计时分辨率。测量从 `view.dispatch` 开始，到同步更新返回结束，后续绘制时间另计。[WebKit 样本](results/plugin-analysis-20261211/editor-webkit.json) · [Chromium 样本](results/plugin-analysis-20261211/editor-long-lines.json)

[高亮器](../../apps/desktop/src/features/editor/textmate.ts#L101)有 8 ms 的时间预算，但只在两行之间检查。一次同步分词能独占主线程处理完整长行。[文件简化规则](../../apps/desktop/src-tauri/src/files.rs#L140)的长行阈值是 10 万字符，且会同时影响编辑权限。

**改法**　将耗时长行的分词移到后台，输入先显示正文，完成后应用与当前文档版本匹配的颜色。将高亮降级与只读策略分开。验收时同时检查连续打字、跨行注释、撤销和切换标签，防止迟到的结果覆盖新文本。

## 3. Git 大 diff 读完全部续页才显示

4 MiB、65,536 行的已跟踪文件只改一行，桌面默认请求完整上下文，生成 4,260,010 字节补丁。首次请求加 32 个续页，共 33 次。每个续页重新读入并解析同一份 4,325,884 字节 JSON，再从开头计算当前位置的行号。续页合计 **132 MiB 逻辑读取**。[前端加载循环](../../apps/desktop/src/features/git/DiffViewer.tsx#L99) · [缓存读取](../../apps/git-service/src/lib.rs#L481) · [续页处理](../../apps/git-service/src/lib.rs#L816)

预热一次后测 5 轮。首个子进程请求中位 **170 ms**，同一轮全部子进程耗时之和的中位数为 **459 ms**。这段时间还未包含桌面桥接和绘制。[原始样本](results/plugin-analysis-20261211/git-diff.json)

**改法**　缓存补丁正文及分页位置对应的新旧行号，续页直接按偏移读取。首屏数据就绪后先显示，再按阅读需要加载。验收时核对多字节字符、跨页长行、行号、取消读取及切换文件。

## 4. 一个项目的插件事件会刷新所有访问过的项目

隔离测试中先初始化全局作用域，再依次访问 10 个项目，每次切换都释放旧页面订阅。最后只给当前项目派发一次事件，触发 **11 次** `extension_list` 和 11 次状态发布。若插件中心同时查看「所有项目」，同一事件触发 **22 次**查询和发布。测试使用真实插件服务和 Cordis 运行时，桥接替身返回空列表，因此这些是调用次数。[事件监听](../../apps/desktop/src/features/plugins/service.ts#L18) · [探针输出](results/plugin-analysis-20261211/frontend-probes.txt)

**改法**　共用一个原生事件监听。带项目标识的事件刷新受影响项目，全局变更覆盖仍有订阅或运行实例的作用域，同时回收已离开的空作用域。验收需保留后台运行插件的停用、卸载和租约清理。

## 其余可省的工作

- **启动写盘**　34 个内置包无变化时，初始化仍改写 38 个语言包文件，内容逐字节相同，共 **1,621,279 字节**。已有注册表的初始化中位 4.89 ms，另一次应用引导中 7 个插件状态检查合计中位 3.95 ms。按内置资源变更或缺失执行同步，在同一次引导内共用注册表，保留升级、修复和启停检查。[初始化源码](../../apps/desktop/src-tauri/src/extensions.rs#L245) · [引导源码](../../apps/desktop/src-tauri/src/projects.rs#L40) · [原生探针](results/plugin-analysis-20261211/startup-probe.txt)
- **工作台空闲更新**　资源一直为空时，手动推进 20 个三秒轮询周期，得到 20 次资源查询和 20 次 React 探针组件更新。主界面只在资源或错误变化时更新；设置页另行显示最近读取时间。可先消除无变化更新，再补齐资源事件以降低轮询频率。[资源订阅](../../apps/desktop/src/useProjectActivity.ts#L15) · [探针输出](results/plugin-analysis-20261211/frontend-probes.txt)

## 内存与适用范围

对本机已运行的 Horizon 只读采样 125 秒，后 64 秒有 62 个有效样本。全关联进程 physical footprint 均值 **324.95 MB**，其中 WebContent **233.01 MB**；CPU 均值为**单核的 0.72%**。安装版二进制与工作区构建不同，窗口和项目状态未知，采样期间机器也运行过轻量测试。这组数据能确定 WebContent 值得优先做内存分解，无法确定哪个插件占用了多少，也不能据此判断泄漏。[进程摘要](results/plugin-analysis-20261211/native-observation.json)

[历史性能报告](PERFORMANCE.md)中的 228.01 MB 是旧版长期运行、卸载插件后回到空宿主的结果。要量化当前版可回收内存，应在相同 release、项目、文档和窗口状态下，比较首次进入与重复编辑、打开和关闭插件面板后的占用。本轮未做 Windows 原生计时，也未改产品代码或估算优化后整机降幅。

## 复现

以下为分析时的基线脚本。复现基线需在 `58ed9e8` 源码上保留本目录的探针；修复后的编辑器须使用[复测脚本](../../packages/editor/tests/long-line-highlighting.mjs)，它会等待后台高亮完成再检查颜色。在仓库根目录运行，使用已安装的工作区依赖。Git 测试使用已构建的 macOS arm64 sidecar，输出写入 `.work/plugin-analysis-rerun/`。WebKit 探针需要 macOS 与 Swift，Chromium 探针使用 Playwright 浏览器。

```sh
D=docs/verification/results/plugin-analysis-20261211
python3 "$D/repro-git.py"
node "$D/editor-long-lines.mjs" --webkit
node "$D/editor-long-lines.mjs"
node "$D/frontend-probes.cjs"
```

原生启动探针使用已构建的 release 宿主库，数据写入独立临时目录。

```sh
D=docs/verification/results/plugin-analysis-20261211
DEPS=apps/desktop/src-tauri/target/release/deps
TMP_PROBE=$(mktemp -d)
rustc --edition 2021 -O "$D/startup-probe.rs" --extern "horizon_host=$DEPS/libhorizon_host.rlib" -L "dependency=$DEPS" -o "$TMP_PROBE/probe"
"$TMP_PROBE/probe" "$TMP_PROBE/data"
```
