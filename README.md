# cuc robot AI版（v1.0beta）

一款基于 **Electron + React + Semi Design** 的轻便跨平台（Mac / Windows）对话式多模态浏览器采集助手，支持网页框选截图、两级详情正文采集、系统通知人工接管与**零 Token 可分享插件生态**。

## 核心能力

- **极简浏览器 + 无级缩放 + 双引擎自动切换**：左侧宽屏真实 Chromium `WebContentsView`（支持 50%–200% 无级缩放、`Cmd +/-/0` 快捷键、一键刷新、拖拽框选截图自动绑定区域 DOM、持久登录态）；内置配套 Chrome MV3 扩展（`chrome-extension/`），遇强风控站点自动弹窗征求一键允许，无缝切至你本机真实 Chrome 浏览器继续采集。
- **右侧轻盈多模态 Agent 对话（DeepSeek Harness）**：支持多轮原生工具调用（观察页面、主动点击频道/折叠「展开」按钮、按日期与主题过滤、自动深入详情页抓取摘要与完整正文）及 `Cmd+V` 贴图；遇扫码登录或人机验证自动暂停并弹出系统桌面通知。
- **自适应 L1 / L3 分层零 Token 插件生态（`.whplugin.json`）**：AI 跑通一次后 1 秒自动测速定级（静态/SSR 走 L1 极速直采、动态站走 L3 真实浏览器，失败自动无缝升档），打包分享给他人导入后**无需配置 API Key、消耗 0 Token** 即可直接运行（不含任何 `eval` 代码、Cookie 或密钥）。
- **多格式导出与清洗**：支持导出 Excel (`.xlsx`)、CSV (UTF-8 BOM)、Markdown、JSON，并支持自然语言对话清洗数据。

## 快速启动（Mac）

```bash
# 1. 安装依赖（如首次下载 Electron 较慢可加国内镜像）
ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" npm install

# 2. 开发模式运行（Vite 热更新 + Electron 客户端）
npm run dev

# 3. 构建并以生产模式直接启动桌面客户端
npm start
```

## 打包发布安装包

```bash
# 打包 macOS 安装包 (.dmg / .zip)
npm run dist:mac

# 打包 Windows 安装包 (.exe)
npm run dist:win
```

## 环境配置

首次运行会自动读取根目录 `.env` 作为默认模型配置（也可随时在客户端左下角「设置」中修改并测试连接），参考 [.env.example](./.env.example)。`.env` 已加入 `.gitignore`，不会被提交到 Git。
