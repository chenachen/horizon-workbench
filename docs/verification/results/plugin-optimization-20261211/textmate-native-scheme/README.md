# macOS WebKit 长行高亮回归

夹具使用桌面端 Vite 配置构建生产资源。离屏 WKWebView 通过 `WKURLSchemeHandler` 从 `tauri://localhost` 加载页面、Worker 和 Oniguruma WASM，并对页面响应应用桌面端 CSP。独立、非持久化的视图不会打开或修改用户项目。

自定义 TextMate 语法引用第二个 scope。测试检查超长行中的多行注释、删除起始标记、连续三次修改，以及放弃待处理结果并切换编辑器状态后的颜色。最后单独让 Worker 资源加载失败，核对只报告一次错误且正文仍可编辑。通过条件包含真实 Worker 的创建与释放数量相同。夹具验证组件、构建和协议加载，不涉及完整 Tauri IPC。

在仓库根目录运行以下命令。结果输出到标准输出，已有实测见 [result.json](result.json)。

```sh
DIR=docs/verification/results/plugin-optimization-20261211/textmate-native-scheme
OUT=$(mktemp -d)
apps/desktop/node_modules/.bin/vite build "$DIR" --config apps/desktop/vite.config.ts --outDir "$OUT"
swift "$DIR/probe.swift" "$OUT"
```
