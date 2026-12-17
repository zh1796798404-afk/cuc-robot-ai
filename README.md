<div align="center">

<img src="./docs/screenshots/hero-banner.png" alt="cuc robot AI版 — 原生多标签 AI 网页采集工作台" width="100%" />

<br />

<h3>
  不用写一行代码，像聊天一样驱动多标签原生浏览器采集全网数据。<br />
  AI 跑通一次，自动沉淀为 <b>0-Token 本地插件</b>，发给朋友免 Key 一键复用。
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
  <img src="https://img.shields.io/badge/Tauri%20v2-Native%20WebView-6366F1?style=for-the-badge&logo=tauri&logoColor=white" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/License-MIT-10B981?style=for-the-badge" alt="MIT License" />
</p>

<p>
  <a href="#-立即下载">立即下载</a> ·
  <a href="#-实机界面一览">实机界面</a> ·
  <a href="#-六大旗舰特性">核心亮点</a> ·
  <a href="#-一句话能干什么">指令速查</a> ·
  <a href="#-方案对比">为什么选它</a> ·
  <a href="#-架构设计">技术架构</a> ·
  <a href="#-常见问题">常见问题</a>
</p>

</div>

---

## 📦 立即下载

> **开箱即用，无需安装 Python、Node.js 或任何浏览器插件！** 基于 **Tauri v2** 原生壳直连 macOS `WKWebView` / Windows `Edge WebView2`，安装包仅为传统 Electron 工具的 **1/5**。

| 操作系统 | 安装包文件 | 体积 | 适用环境 | 直接下载 |
| :--- | :--- | :---: | :--- | :---: |
| **macOS** | `cuc-robot-AI-v1.0.0-beta.1-macOS-arm64.dmg` | `~26 MB` | macOS 12+（Apple Silicon M1/M2/M3/M4） | [⬇️ 下载 Mac 版](https://github.com/zh1796798404-afk/cuc-robot-ai/releases/latest/download/cuc-robot-AI-v1.0.0-beta.1-macOS-arm64.dmg) |
| **Windows** | `cuc-robot-AI-v1.0.0-beta.1-Windows-x64-setup.exe` | `~42 MB` | Windows 10 / 11（x64 & ARM64 均可，免管理员安装） | [⬇️ 下载 Win 版](https://github.com/zh1796798404-afk/cuc-robot-ai/releases/latest/download/cuc-robot-AI-v1.0.0-beta.1-Windows-x64-setup.exe) |

<details>
<summary>💡 首次安装系统安全提示说明（Mac / Windows 未签名独立软件通用指引）</summary>

- **Windows 10 / 11**：双击 `.exe` 若弹出 *Microsoft Defender SmartScreen* 蓝色提示，点击 **「更多信息」→「仍要运行」** 即可 10 秒完成中文向导安装（自动创建桌面与开始菜单快捷方式）。
- **macOS**：将应用拖入 `应用程序` 后，若首次打开提示“无法验证开发者”或“已损坏”，在「终端」执行下面一行命令即可正常打开：
  ```bash
  xattr -cr "/Applications/cuc robot AI版.app"
  ```

</details>

---

## ✨ 实机界面一览

<div align="center">

<img src="./docs/screenshots/multitab-fleet.png" alt="内置多标签页多 Agent 并行军团" width="96%" />
<p><sub>▲ <b>内置原生多标签页浏览器 × 多子智能体并行军团</b>：主窗口同时展开多站点真实标签页并行采集，毫秒级切换实时观看，彻底告别黑盒后台窗</sub></p>

<br />

<img src="./docs/screenshots/silk-veil-live.png" alt="Quiet Luxury 丝绸星雾极光采集动效" width="96%" />
<p><sub>▲ <b>Quiet Luxury 丝绸星雾极光（Editorial Indigo Veil）</b>：WebGL2 四边齐平低饱和星雾光晕，零干扰正文阅读，完成泛过柔和翡翠光息</sub></p>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/results-agent.png" alt="通用型工作台 AI Agent 与结果排错" width="100%" />
      <sub><b>🧠 通用型工作台 AI Agent</b>：直接粘贴结果截图或原地提问，AI 实时感知当前表格并精准定位字段原因，零冗余跳页</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/plugins.png" alt="零 Token 本地插件生态中心" width="100%" />
      <sub><b>⚡ 0-Token 本地插件生态</b>：一次跑通自动测速分级，复制分享口令发给朋友，对方免配 API Key 也能一键免费复跑</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./docs/screenshots/onboarding.png" alt="小白 3 步首次启动引导页" width="84%" />
      <sub><b>🚀 小白友好 3 步首次引导</b>：粘贴 DeepSeek Key 自动匹配官方 <code>deepseek-flash</code>（V4.1-Flash-1214 · 128K · 原生识图），也支持一键切换高级双协议配置</sub>
    </td>
  </tr>
</table>

</div>

---

## 🔥 六大旗舰特性

| 核心能力 | 亮点说明 |
| :--- | :--- |
| **🗂️ 内置多标签页 × 满血多 Agent 军团** | 借鉴 **DeepSeek Harness 主从架构**，主窗口左侧原生挂载多个 `WKWebView` / `Edge WebView2` 标签页（支持 `+` 手动新建与 AI 并行派发）。每个子标签都拥有与单页 **100% 同源满血的采集内核**（首篇详情探查、Shadow DOM / iframe 显微镜、视觉坐标兜底点击、L1/L3 极速升级），互不串站、不覆盖已成功标签。 |
| **🧠 全能通用型工作台 AI Agent** | 右侧不只是“发爬虫命令的输入框”，而是真正懂你整个工作台的通用型助手：实时感知当前所在 Tab 与选中结果、**始终直达解析你粘贴的截图**，能自由对话、截图排错、跨站总结舆情简报、原地清洗删行、管理插件与定时任务、一键切换视图——纯问答零浏览器干扰。 |
| **✨ 丝绸星雾极光（Editorial Indigo Veil）** | 在原生网页视口内注入闭环 Shadow DOM + WebGL2（自带 Canvas2D 无缝兜底）四边齐平星雾光晕：采集中呈低饱和靛蓝丝绸微光、遇人机验证切暖琥珀提醒、完成时泛过柔和翡翠光息并自动卸载（空闲 **0% GPU/CPU**，截图/框选自动隐身）。 |
| **⚡ 一次跑通 → 0-Token 插件分享 & 自愈** | AI 跑通一次后自动测速分级（**L1 极速 HTTP** / **L3 真实浏览器**，失败自动升档），沉淀为纯声明式插件（无 `eval`、无 Cookie、无密钥）。生成 `cuc-plugin://v1/...` 分享口令发给同事，**对方免 Key、0 Token 一键运行**；站点改版时支持防串站 AI 自愈（先干跑验证出有效数据后才升版落盘）。 |
| **🔔 标签页内联人机协同验证** | 共享本机真实浏览器持久化登录态。无论单页还是多标签并行，遇到扫码登录或滑块验证时对应标签自动亮起**暖琥珀脉冲徽标** + 系统强提醒（macOS Dock 跳动 / Windows 任务栏闪烁 + 提示音），顶部原地弹出「我已完成，继续本页」，其余未受阻标签全程不阻塞继续跑。 |
| **🔌 双协议 & Mac/Win 系统代理自适应** | 新手一键直连 **DeepSeek `deepseek-flash`**；进阶支持任意 OpenAI 兼容网关、Anthropic Messages API、本机 Ollama 与 64K–1M 上下文窗口调节；**自动识别 macOS（`scutil --proxy`）与 Windows 注册表系统代理**，开着 Clash / Surge / VPN 也能开箱直连。 |

---

## 💬 一句话能干什么？

直接在右侧对话框里像聊天一样下达指令：

| 常见场景 | 直接这样说 |
| :--- | :--- |
| **多站多标签并行采集** | *“同时打开联合早报、BBC News 和 Hacker News，各采前 5 条新闻，包含发布时间和完整正文”* |
| **定向搜索 + 正文与热评** | *“打开小红书搜索「中国传媒大学」，抓前 10 篇笔记的标题、作者、点赞数和每篇前 3 条热评”* |
| **粘贴截图秒级排错** | *（在结果页直接 `Cmd/Ctrl+V` 贴图）“这一行的发布时间为什么没有采集到？”* |
| **结果分析与二次清洗** | *“把刚才抓的 BBC 新闻用中文总结成 3 条舆情要点”* / *“删掉没有发布时间的行并导出成 Excel”* |
| **沉淀插件与口令分享** | *“把这套联合早报规则保存成插件，给我一个发给同事 0-Token 运行的分享口令”* |
| **定时多站自动巡检** | *“帮我建个定时任务，每天早上 8 点并行跑联合早报和 BBC 插件”* |
| **采集手动打开的标签页** | *（自己点 `+` 打开 3 个网页后）“把我现在开着的这几个标签页全部采一遍”* |

---

## ⚖️ 方案对比

| 对比维度 | **cuc robot AI版** | 传统 Python / Playwright 脚本 | Chrome 爬虫插件 | 云端 SaaS 采集平台 |
| :--- | :---: | :---: | :---: | :---: |
| **零代码自然语言上手** | ✅ 像聊天一样用，小白 3 分钟上手 | ❌ 需写代码维护选择器 | ⚠️ 需手动点选配置规则 | ⚠️ 模板固定、定制门槛高 |
| **多标签并行 + 满血 Agent** | ✅ 主窗口内置多标签实时可见 | ⚠️ 无界面黑盒难调试 | ❌ 多数仅支持单页串行 | ⚠️ 并发按量计费昂贵 |
| **登录态 / 验证码协同** | ✅ 真浏览器持久登录 + 内联接力 | ❌ 极易触发风控报错 | ⚠️ 缺乏自动暂停与强提醒 | ❌ 云端 IP 频遭拦截 |
| **长期复跑成本** | ✅ **一次跑通后 0-Token 永久复用** | ✅ 免费但改版维护成本高 | ⚠️ 站点改版即失效 | ❌ 持续按次/月订阅扣费 |
| **数据与密钥隐私** | ✅ **100% 本地直连，零云端中转** | ✅ 本地运行 | ⚠️ 部分插件上传云端 | ❌ 数据与 Cookie 过第三方 |

---

## 🚀 3 步快速上手

1. **下载安装**：点击上方对应系统的安装包，双击 10 秒装好。
2. **配置 AI 密钥（约 1 分钟）**：
   - 首次启动自动进入新手引导页，点击 **「打开 DeepSeek 开放平台创建 Key」**（充 10 元可探索数百个页面，沉淀插件后 0 Token 复用），粘贴 `sk-...` 点击验证即可。
   - *只想免费体验？* 点击底部 **「暂不配置，先用 0-Token 本地插件体验」**，直接运行内置示例或导入朋友发来的分享口令。
3. **开始采集与沉淀分享**：
   - 在右侧对话框输入采集需求或贴图提问；跑通后点 **「沉淀为插件」**，即可零 Token 一键复跑、加入定时并行任务或生成口令分享给团队！

---

## 🏗️ 架构设计

```mermaid
flowchart LR
  UI["React 19 + Semi Design<br/>多标签工作台 · 结果台 · 插件中心 · 定时任务"] <-->|"Loopback RPC + SSE 实时推流"| Engine["cuc-engine 独立核心引擎 (Bun)<br/>通用型 Coordinator · 满血多标签 Sub-Agent 军团<br/>L1/L3 调度 · 0-Token 插件与定时仓库"]
  Engine <-->|"Authenticated Host RPC"| Host["Tauri v2 Rust 原生宿主<br/>主窗口多子视图 WKWebView / Edge WebView2<br/>WebGL2 丝绸星雾极光注入"]
  Engine <-->|"OpenAI / Anthropic 双协议<br/>macOS scutil & Win 注册表代理自适应"| LLM["多模态大模型<br/>DeepSeek V4.1 Flash / Claude / Ollama"]
  Host --> OS["系统级原生能力<br/>Dock 跳动 · 任务栏闪烁 · 系统通知 · 原生文件弹窗"]
```

- **隐私与安全**：API Key、采集结果、历史会话与浏览器 Cookie **100% 仅保存在本机**，直连你配置的模型接口，无任何第三方云端中转或遥测上传。
- **插件安全规范**：导出/分享的插件包（`.whplugin.json` / `cuc-plugin://v1/...` 分享口令）仅包含纯声明式 CSS 选择器、前置动作与过滤规则，**绝不携带任何可执行代码、个人 Cookie 或 API Key**。

---

## 🛠️ 开发者本地构建

前置依赖：Node.js 20+、Rust（`rustup`）、Bun。

```bash
# 1. 克隆并安装依赖
git clone https://github.com/zh1796798404-afk/cuc-robot-ai.git
cd cuc-robot-ai
npm install

# 2. TypeScript 静态类型检查
npm run typecheck

# 3. 打包 macOS 原生应用与 DMG 安装包
npm run tauri:build:mac

# 4. 在 Windows 打包中文 NSIS 安装程序 (.exe)
npm run tauri:build:win
```

> 仓库内置 [.github/workflows/release.yml](./.github/workflows/release.yml)，推送 `v*` 标签或在 GitHub Actions 手动触发即可自动构建 Mac / Windows 双端安装包。

---

## ❓ 常见问题

<details>
<summary><b>Q1：使用过程需要花很多钱吗？</b></summary>

非常省。默认推荐的 DeepSeek 官方 `deepseek-flash` 模型价格极低（充值 10 元可探索采集数百个页面）；更重要的是，每个网站只需让 AI 跑通**第一次**，点「沉淀为插件」之后，后续每天复跑、定时并行跑或分享给同事使用都是 **纯本地执行、0 Token 消耗**。

</details>

<details>
<summary><b>Q2：Mac 或 Windows 开了代理 / VPN（如 Clash、Surge、iKuuuVPN）能正常连模型和网页吗？</b></summary>

完全可以。软件内置跨平台系统代理自动识别引擎：**macOS 自动读取 `scutil --proxy`**，**Windows 自动读取注册表 `Internet Settings`**（自动遵守系统绕过规则并跳过 `127.0.0.1` / `localhost`），开着代理工具也能直接连上大模型与国内外网站，无需手动配置环境变量。

</details>

<details>
<summary><b>Q3：多标签并行采集时，部分网站碰到扫码登录或验证码怎么办？</b></summary>

软件主窗口内置多个真实原生标签页并共享持久化登录态。并行采集时，哪一个标签撞到扫码或滑块验证，该标签会立刻亮起**暖琥珀脉冲徽标**并弹出系统提醒（macOS Dock 跳动 / Windows 任务栏闪烁），同时在标签页顶部原地显示 **「我已完成，继续本页」** 按钮；你顺手点进去过完验证点继续即可，其余未受阻的标签全程不受影响照常并行完成。

</details>

<details>
<summary><b>Q4：之前沉淀好的插件过一阵子网站改版失效了怎么办？</b></summary>

运行插件若提取为空，可直接点击「AI 修复插件并重试」（或直接在对话里让 AI 帮你修）。自愈引擎会严格锁定该插件所属域名重新探查页面，并**先在本地干跑验证能稳定抽取出有效数据后**才升版覆盖保存，绝不会把其他无关网站的规则串写进来。

</details>

---

<div align="center">
  <p>如果这个小工具帮到了你，欢迎点右上角一颗 <b>⭐ Star</b> 支持一下，也欢迎把开源仓库和 0-Token 插件分享给身边的朋友！</p>
  <sub>Made with ❤️ using Tauri v2 · React 19 · Semi Design · DeepSeek Harness · MIT License</sub>
</div>
