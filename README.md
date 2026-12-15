# cuc robot AI版（v1.0beta）

基于 **Tauri v2 + 原生单浏览器内核（macOS `WKWebView` / Windows `Edge WebView2`）+ React 19 + Semi Design** 的轻量跨平台多模态 AI 采集助手与零 Token 插件生态。

## 核心特性

- **原生单浏览器直采（零外部 Chrome 依赖）**：Mac 直连系统 `WKWebView`，Windows 直连系统原生 `Microsoft Edge WebView2`，安装包仅约 26 MB；支持无级缩放（50%–200%）、拖拽框选网页区域绑定 DOM、持久登录态与多标签页并行采集。
- **新手 3 步开箱即用 + 高级双协议配置**：
  - 首次启动自动进入新手引导页：一键打开 DeepSeek 开放平台创建 API Key，粘贴后自动匹配官方最新 `deepseek-flash`（DeepSeek-V4.1-Flash-1214，支持视觉识图）并验证连通性；也支持先跳过直接用 0-Token 本地插件体验。
  - 支持 **OpenAI 兼容协议（Chat Completions）** 与 **Anthropic 兼容协议（Messages API）**，支持自定义 Base URL、模型名称与上下文窗口大小（64K / 128K / 200K / 256K / 1M），内置 DeepSeek 官方、Anthropic 官方与本机 Ollama 快捷预设。
- **DeepSeek Harness 多模态 Agent + 视觉坐标兜底点击**：主动观察页面、点击分类/展开按钮、补齐详情页正文与评论、日期统一格式化；遇扫码登录或人机验证自动暂停，并在 Mac（Dock 持续跳动 + 提示音 + 系统横幅）和 Windows（任务栏持续闪烁 + 系统 Toast + 提示音）提醒人工接管。
- **自适应 L1 / L3 零 Token 插件生态与定时并行采集**：AI 跑通一次后自动测速定级（静态走 L1 极速直采、动态走 L3 原生浏览器），生成分享口令或 `.whplugin.json` 发给他人后无需 API Key、0 Token 即可运行，并支持多标签页定时并行采集。

## Mac 版打包构建

前置环境：Node.js 20+、Rust (`rustup`)、Bun (`curl -fsSL https://bun.sh/install | bash`)。

```bash
npm install
npm run typecheck
npm run tauri:build:mac
# 产物：src-tauri/target/release/bundle/dmg/cuc robot AI版_1.0.0-beta.1_aarch64.dmg
```

## Windows 版打包构建（Win 10 / Win 11 原生 Edge WebView2）

### 方式一：GitHub Actions 自动云端打包（推荐，无需本地 Windows 电脑）
将仓库推送到 GitHub 后，在 **Actions → Build Mac & Windows Releases → Run workflow** 点击运行（或推送 `v1.0.0-beta.1` 标签），自动产出：
- Mac Apple Silicon 安装包（`.dmg`）
- Windows x64 中文安装程序（`*-setup.exe`，NSIS 当前用户免管理员安装，自动复用系统 Edge WebView2）

### 方式二：在 Windows 电脑本地一键打包
前置环境：Node.js 20+、Rust (`rustup`，含 MSVC Build Tools)、Bun (`powershell -c "irm bun.sh/install.ps1 | iex"`)。

```powershell
npm install
npm run typecheck
npm run tauri:build:win
# 产物：src-tauri\target\release\bundle\nsis\cuc robot AI版_1.0.0-beta.1_x64-setup.exe
```
