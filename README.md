<div align="center">

<img src="./docs/screenshots/hero-banner.png" alt="cuc robot AI版" width="100%" />

<br />

<h3>
  不用写一行代码，像聊天一样采集全网数据。<br />
  AI 跑通一次，沉淀为 <b>0-Token 本地插件</b>，发给朋友免 Key 一键复用。
</h3>

<p>
  <a href="https://github.com/zh1796798404-afk/cuc-robot-ai/releases/latest">
    <img src="https://img.shields.io/github/v/release/zh1796798404-afk/cuc-robot-ai?include_prereleases&style=for-the-badge&color=0064FA&label=最新版本" alt="Latest Release" />
  </a>
  <a href="https://github.com/zh1796798404-afk/cuc-robot-ai/releases/latest">
    <img src="https://img.shields.io/badge/macOS-Apple%20Silicon%20(26MB)-1C1F23?style=for-the-badge&logo=apple&logoColor=white" alt="macOS Download" />
  </a>
  <a href="https://github.com/zh1796798404-afk/cuc-robot-ai/releases/latest">
    <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64%20(42MB)-0078D4?style=for-the-badge&logo=windows11&logoColor=white" alt="Windows Download" />
  </a>
  <img src="https://img.shields.io/badge/License-MIT-10B981?style=for-the-badge" alt="MIT License" />
</p>

<p>
  <a href="#-立即下载">立即下载</a> ·
  <a href="#-界面预览">界面预览</a> ·
  <a href="#-核心亮点">核心亮点</a> ·
  <a href="#-3-步快速上手">3 步上手</a> ·
  <a href="#-架构设计">技术架构</a> ·
  <a href="#-常见问题">常见问题</a>
</p>

</div>

---

## 📦 立即下载

> **无需安装 Python、Node.js 或任何浏览器插件！** 基于 **Tauri v2** 原生内核直连 macOS `WKWebView` / Windows `Edge WebView2`，安装包仅传统 Electron 工具的 **1/5**。

| 操作系统 | 安装包 | 体积 | 适用环境 | 直接下载 |
| :--- | :--- | :---: | :--- | :---: |
| **macOS** | `cuc-robot-AI-v1.0.0-beta.1-macOS-arm64.dmg` | `~26 MB` | macOS 12+（Apple Silicon M1/M2/M3/M4） | [⬇️ 点击下载 Mac 版](https://github.com/zh1796798404-afk/cuc-robot-ai/releases/latest/download/cuc-robot-AI-v1.0.0-beta.1-macOS-arm64.dmg) |
| **Windows** | `cuc-robot-AI-v1.0.0-beta.1-Windows-x64-setup.exe` | `~42 MB` | Windows 10 / 11（x64 & ARM64 均可运行，免管理员安装） | [⬇️ 点击下载 Win 版](https://github.com/zh1796798404-afk/cuc-robot-ai/releases/latest/download/cuc-robot-AI-v1.0.0-beta.1-Windows-x64-setup.exe) |

<details>
<summary>💡 首次安装系统安全提示说明（Mac / Windows 未签名应用通用指引）</summary>

- **Windows 10 / 11**：双击 `.exe` 若弹出 *Microsoft Defender SmartScreen* 蓝色提示，点击 **「更多信息」→「仍要运行」** 即可完成安装。
- **macOS**：将应用拖入 `应用程序` 后，若首次打开提示“无法验证开发者”或“已损坏”，在「终端」执行下面一行命令即可正常打开：
  ```bash
  xattr -cr "/Applications/cuc robot AI版.app"
  ```

</details>

---

## ✨ 界面预览

<div align="center">

<img src="./docs/screenshots/workspace.png" alt="极简双栏主工作台" width="96%" />
<p><sub>▲ 左侧原生真实浏览器（50%–200% 无级缩放 · 拖拽框选 DOM）+ 右侧多模态 AI 采集助手（Semi Design 极简风格）</sub></p>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/onboarding.png" alt="新手 3 步首次启动引导页" width="100%" />
      <sub><b>🚀 小白友好首次引导</b>：粘贴 DeepSeek Key 自动匹配 <code>deepseek-flash</code>（V4.1-Flash-1214）</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/results.png" alt="多任务结构化结果台与导出" width="100%" />
      <sub><b>📊 多任务结果工作台</b>：统一发布时间格式 · AI 自然语言清洗 · Excel / CSV / Markdown 一键导出</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./docs/screenshots/plugins.png" alt="零 Token 本地插件生态中心" width="92%" />
      <sub><b>⚡ 0-Token 本地插件生态</b>：沉淀后免 API Key 永久免费运行，支持生成分享口令发给同事/朋友直接导入，支持多标签页定时并行采集</sub>
    </td>
  </tr>
</table>

</div>

---

## 🔥 核心亮点

| 特性 | 说明 |
| :--- | :--- |
| **🌐 原生单浏览器内核** | Mac 直连 Apple `WKWebView`，Windows 直连 Microsoft `Edge WebView2`。天然真实浏览器 TLS / 指纹环境，**零外部 Chrome 扩展依赖**，保留持久登录态，轻松打开国内外主流媒体与社交平台。 |
| **🧠 DeepSeek Harness 自主 Agent** | 深度借鉴 DeepSeek Harness 思路：先观察 DOM 与实时截图，再主动点击频道 Tab、展开全文、按日期筛选、批量进入详情页补齐正文与热门评论；DOM 难定位时支持**免权限页内视觉坐标兜底点击**。 |
| **⚡ 一次跑通 → 0-Token 插件分享** | AI 跑通一次后自动测速分级（**L1 极速 HTTP 直采** / **L3 真实浏览器**，失败自动升档），沉淀为纯声明式插件（不含 `eval`、Cookie 与密钥）。生成分享口令发给朋友，**对方不用配 API Key、消耗 0 Token 也能直接采！** |
| **🔔 跨平台强提醒人机协同** | 遇到扫码登录、短信验证或滑块验证时自动暂停等待：**macOS 持续 Dock 跳动 + 提示音 + 系统横幅**，**Windows 任务栏持续闪烁 + Toast 通知 + 提示音**，你手动完成后点「继续」无缝接力。 |
| **⏱️ 多标签页并行 & 定时采集** | 支持配置多站点并行任务（最多 4 路独立原生浏览器窗口同时采）与每日/每周/间隔定时自动执行，结果自动归档至「结果」列表。 |
| **🔌 OpenAI + Anthropic 双协议** | 新手默认一键对接 **DeepSeek 官方 `deepseek-flash`（V4.1-Flash-1214 · 128K · 原生识图）**；进阶用户支持任意 OpenAI 兼容网关、Anthropic Messages API、本机 Ollama 与自定义上下文窗口（64K ~ 1M），自动识别 Windows 系统代理。 |

---

## 🚀 3 步快速上手

1. **下载安装**：点击上方对应系统的安装包，双击 10 秒装好。
2. **配置 AI 密钥（约 1 分钟）**：
   - 首次启动会自动弹出新手引导页，点击 **「打开 DeepSeek 开放平台创建 Key」**（充 10 元可跑数百次，沉淀插件后 0 Token 复用），粘贴 `sk-...` 点验证即可。
   - *只想体验免费插件？* 点击底部 **「暂不配置，先用 0-Token 本地插件体验」**，直接运行内置示例或导入朋友分享的插件口令！
3. **像聊天一样开始采集**：
   - 在右侧对话框直接说：
     > *“打开联合早报实时新闻，采集今天前 15 条，包含发布时间、标题、摘要和完整正文”*
     > *“在小红书搜索「中国传媒大学」，抓前 10 篇笔记和每篇前 3 条热评”*
   - 采完后点击 **「沉淀为插件」**，以后一键 0-Token 复跑，或复制分享口令发给小伙伴！

---

## 🏗️ 架构设计

```mermaid
flowchart LR
  UI["React 19 + Semi Design<br/>双栏工作台 & 新手引导"] <-->|"Loopback RPC + SSE 实时推流"| Engine["cuc-engine 独立核心引擎<br/>DeepSeek Harness · L1/L3 调度 · 插件仓库"]
  Engine <-->|"Authenticated Host RPC"| Host["Tauri v2 Rust 宿主壳<br/>macOS WKWebView / Windows Edge WebView2"]
  Engine <-->|"OpenAI / Anthropic 双协议"| LLM["多模态大模型<br/>DeepSeek V4.1 Flash / Claude / Ollama"]
  Host --> OS["系统级原生能力<br/>Dock 跳动 · 任务栏闪烁 · 系统通知 · 代理适配"]
```

- **隐私与安全**：API Key、采集数据、历史会话与浏览器 Cookie **100% 仅保存在你的本机**，直连你配置的模型接口，无任何第三方云端中转或遥测上传。
- **插件安全规范**：导出/分享的插件包（`.whplugin.json` / 分享口令）仅包含纯声明式 CSS 选择器与翻页/过滤规则，**绝不携带任何可执行代码、个人 Cookie 或 API Key**。

---

## 🛠️ 开发者本地构建

前置依赖：Node.js 20+、Rust (`rustup`)、Bun。

```bash
# 1. 克隆并安装依赖
git clone https://github.com/zh1796798404-afk/cuc-robot-ai.git
cd cuc-robot-ai
npm install

# 2. 类型检查
npm run typecheck

# 3. 打包 macOS 安装包 (.app + .dmg)
npm run tauri:build:mac

# 4. 在 Windows 打包中文 NSIS 安装程序 (.exe)
npm run tauri:build:win
```

> 仓库内置 [.github/workflows/release.yml](./.github/workflows/release.yml)，推送 `v*` 标签或手动触发 Actions 即可自动产出双端安装包。

---

## ❓ 常见问题

<details>
<summary><b>Q1：使用过程需要花很多钱吗？</b></summary>

非常省。推荐的 DeepSeek 官方 `deepseek-flash` 模型价格极低（充值 10 元可探索采集数百个页面）；更重要的是，每个网站只需让 AI 跑通**第一次**，点「沉淀为插件」之后，后续每天复跑或分享给团队所有人使用都是 **纯本地执行、0 Token 消耗**。

</details>

<details>
<summary><b>Q2：Windows 电脑开了代理 / VPN（如 Clash、iKuuuVPN）能正常连模型吗？</b></summary>

可以。Windows 版内置**自动读取系统代理**机制（自动感知注册表 `ProxyEnable` / `ProxyServer`），开启系统代理后网页浏览与大模型调用均会自动走代理且不干扰本地引擎通信。

</details>

<details>
<summary><b>Q3：遇到需要扫码登录或人机验证的网站怎么办？</b></summary>

软件内置真实浏览器且持久保存登录态。遇到扫码或验证时，Agent 会自动暂停并通过系统通知 + Dock 跳动 / 任务栏闪烁提醒你，你在左侧浏览器里手动扫码或完成验证后点击「我已完成，继续」即可。

</details>

---

<div align="center">
  <p>如果这个小工具帮到了你，欢迎点右上角一颗 <b>⭐ Star</b> 支持一下，也欢迎分享给需要采集数据的朋友！</p>
  <sub>Made with ❤️ using Tauri v2 · React 19 · Semi Design · DeepSeek Harness · MIT License</sub>
</div>
