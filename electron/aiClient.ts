import type {
  AgentChatMessage,
  AppSettings,
  ChatImageAttachment,
  ColumnDef,
  PluginDetailRule,
  PluginExtractRule,
  PluginPaginationRule,
  RegionDomContext,
  TokenUsage,
  WebHarvesterPlugin,
} from '@shared/types';
import { fetchWithSystemProxy } from './systemProxy';

export function formatFriendlyAiError(err: unknown, endpoint: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw === 'USER_ABORTED') return raw;
  const status = (err as { status?: number })?.status;
  let host = endpoint;
  try {
    host = new URL(endpoint).host || endpoint;
  } catch {
    // keep raw endpoint
  }
  if (/UnsupportedProxyProtocol|ProxyConnectionError|407|proxy authentication/i.test(raw)) {
    return `系统代理连接失败（${host}），请检查代理软件是否正在运行，或确认已开启 HTTP 代理端口。`;
  }
  if (/CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|SSL|TLS|certificate/i.test(raw)) {
    return `与模型服务器的加密连接校验失败（${host}），请检查系统时间或代理证书配置。`;
  }
  if (/ENOTFOUND|EAI_AGAIN|Unable to resolve|getaddrinfo/i.test(raw)) {
    return `无法连接模型接口（域名解析失败：${host}），请检查电脑是否已联网，或检查系统代理 / VPN 设置。`;
  }
  if (
    /ECONNREFUSED|ConnectionRefused|ETIMEDOUT|ECONNRESET|ConnectionClosed|FailedToOpenSocket|EHOSTUNREACH|ENETUNREACH|EPIPE|Unable to connect|fetch failed|socket/i.test(
      raw
    )
  ) {
    return `无法连接到模型服务器（${host}），请检查网络连接、防火墙或系统代理配置。`;
  }
  if (/TimeoutError|timed out|timeout|aborted|AbortError/i.test(raw)) {
    return `连接模型服务器超时（${host}），请检查网络或稍后重试。`;
  }
  if (status === 401) {
    return `API Key 无效或鉴权失败 (401)，请核对是否复制完整且不含多余空格。`;
  }
  if (status === 402) {
    return `账户余额不足 (402)，请前往服务商开放平台充值后再试。`;
  }
  if (status === 403) {
    return `模型接口拒绝访问 (403)，请检查 API Key 权限或当前网络 / 代理地区限制。`;
  }
  if (status === 404) {
    return `模型接口地址或模型名称不存在 (404)，请检查设置中的 Base URL 与模型名。`;
  }
  if (status === 429) {
    return `接口请求频率受限 (429)，请稍等几秒后重试。`;
  }
  if (typeof status === 'number' && status >= 500) {
    return `模型服务端暂时异常 (${status})，请稍后重试。`;
  }
  return raw;
}

function wrapFriendlyAiError(err: unknown, endpoint: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw === 'USER_ABORTED') {
    return err instanceof Error ? err : new Error('USER_ABORTED');
  }
  const friendly = formatFriendlyAiError(err, endpoint);
  const wrapped = new Error(friendly) as Error & { status?: number };
  const status = (err as { status?: number })?.status;
  if (typeof status === 'number') {
    wrapped.status = status;
  }
  return wrapped;
}

function parseApiJsonResponse<T>(text: string, endpoint: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    let host = endpoint;
    try {
      host = new URL(endpoint).host || endpoint;
    } catch {
      // keep raw
    }
    throw new Error(
      `模型接口（${host}）返回了非 JSON 响应，请检查设置中的 Base URL 是否正确，或检查是否被代理/登录页拦截。`
    );
  }
}

export function toImageDataUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('data:image/')) return trimmed;
  return `data:image/jpeg;base64,${trimmed}`;
}

export interface PageInspectionSnapshot {
  url: string;
  title: string;
  metaDescription: string;
  bodyTextSample: string;
  candidateLists: Array<{
    itemSelector: string;
    count: number;
    sampleHtml: string;
    sampleText: string;
  }>;
  paginationCandidates: Array<{
    selector: string;
    text: string;
    href?: string;
  }>;
  articleCandidate?: {
    containerSelector: string;
    titleSelector: string;
    textLength: number;
    sampleText: string;
  };
  activeModal?: {
    selector: string;
    textLength: number;
    sampleText: string;
  };
  commentsCandidate?: {
    containerSelector: string;
    itemSelector: string;
    count: number;
    totalLabel?: string;
    scrollContainerSelector?: string;
    expandRepliesSelector?: string;
    expandRepliesText?: string;
    sampleHtml: string;
    sampleText: string;
  };
  scrollableContainers?: Array<{
    selector: string;
    inModal: boolean;
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    textSample: string;
  }>;
  obstacleSignals: {
    hasPasswordInput: boolean;
    hasLoginModalText: boolean;
    hasCaptchaSignal: boolean;
    suspiciousKeywords: string[];
    visibleTextLength: number;
  };
}

export interface AiAnalysisPlan {
  status: 'ready' | 'needs_human';
  humanReason?: string;
  pageType: 'list' | 'article';
  siteTitle: string;
  summary: string;
  requiresLogin?: boolean;
  extract: PluginExtractRule;
  pagination: PluginPaginationRule;
  fallbackRows?: Record<string, string>[];
  articleFallback?: {
    title: string;
    author?: string;
    publishedAt?: string;
    summary?: string;
    markdown: string;
  };
  usage: TokenUsage;
}

export interface ContextBudgets {
  maxScreenshots: number;
  maxSnapshots: number;
  maxPriorHistoryTurns: number;
  maxBodySampleChars: number;
}

export function computeContextBudgets(contextWindowTokens?: number): ContextBudgets {
  const ctx =
    typeof contextWindowTokens === 'number' && Number.isFinite(contextWindowTokens)
      ? contextWindowTokens
      : 131072;
  if (ctx <= 70_000) {
    return {
      maxScreenshots: 1,
      maxSnapshots: 1,
      maxPriorHistoryTurns: 4,
      maxBodySampleChars: 3600,
    };
  }
  if (ctx <= 180_000) {
    return {
      maxScreenshots: 2,
      maxSnapshots: 1,
      maxPriorHistoryTurns: 6,
      maxBodySampleChars: 4800,
    };
  }
  return {
    maxScreenshots: 3,
    maxSnapshots: 2,
    maxPriorHistoryTurns: 10,
    maxBodySampleChars: 8000,
  };
}

function isAnthropicProtocol(settings: AppSettings): boolean {
  return settings.apiProtocol === 'anthropic';
}

function normalizeOpenAiEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function normalizeAnthropicEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/messages')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function parseDataUrlToAnthropicImage(rawUrl: string): Record<string, unknown> | null {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i.exec((rawUrl || '').trim());
  if (!m) return null;
  const mediaType = m[1].toLowerCase();
  const safeMediaType =
    mediaType === 'image/jpg'
      ? 'image/jpeg'
      : mediaType === 'image/png' ||
          mediaType === 'image/jpeg' ||
          mediaType === 'image/gif' ||
          mediaType === 'image/webp'
        ? mediaType
        : 'image/jpeg';
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: safeMediaType,
      data: m[2].trim(),
    },
  };
}

function convertContentToAnthropicBlocks(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    const t = content.trim();
    return t ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (p.type === 'text' && typeof p.text === 'string' && p.text.length > 0) {
      blocks.push({ type: 'text', text: p.text });
    } else if (p.type === 'image_url') {
      const imgUrl =
        typeof (p.image_url as { url?: unknown } | undefined)?.url === 'string'
          ? String((p.image_url as { url: string }).url)
          : '';
      const imgBlock = parseDataUrlToAnthropicImage(imgUrl);
      if (imgBlock) blocks.push(imgBlock);
    }
  }
  return blocks;
}

function safeParseToolArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return {};
  }
}

export function buildAnthropicMessagesPayload(params: {
  messages: Array<
    | { role: 'system' | 'user' | 'assistant'; content: unknown; tool_calls?: HarnessToolCall[] }
    | { role: 'tool'; tool_call_id: string; content: string }
  >;
  tools?: HarnessToolDefinition[];
  model: string;
  maxTokens: number;
  temperature: number;
}): Record<string, unknown> {
  const systemParts: string[] = [];
  const anthropicMsgs: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

  const pushMerged = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = anthropicMsgs[anthropicMsgs.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      anthropicMsgs.push({ role, content: [...blocks] });
    }
  };

  for (const m of params.messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string' ? m.content.trim() : '';
      if (text) systemParts.push(text);
    } else if (m.role === 'user') {
      const blocks = convertContentToAnthropicBlocks(m.content);
      pushMerged('user', blocks.length > 0 ? blocks : [{ type: 'text', text: ' ' }]);
    } else if (m.role === 'tool') {
      pushMerged('user', [
        {
          type: 'tool_result',
          tool_use_id: m.tool_call_id,
          content: m.content || '',
        },
      ]);
    } else if (m.role === 'assistant') {
      const blocks = convertContentToAnthropicBlocks(m.content);
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (const tc of tcs) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function.name,
          input: safeParseToolArgs(tc.function.arguments),
        });
      }
      pushMerged('assistant', blocks.length > 0 ? blocks : [{ type: 'text', text: ' ' }]);
    }
  }

  if (anthropicMsgs.length === 0 || anthropicMsgs[0].role !== 'user') {
    anthropicMsgs.unshift({ role: 'user', content: [{ type: 'text', text: '请开始处理。' }] });
  }

  const payload: Record<string, unknown> = {
    model: params.model,
    max_tokens: params.maxTokens,
    temperature: params.temperature,
    messages: anthropicMsgs,
  };
  if (systemParts.length > 0) {
    payload.system = systemParts.join('\n\n');
  }
  if (params.tools && params.tools.length > 0) {
    payload.tools = params.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
  }
  return payload;
}

interface AnthropicRawResponse {
  content?: Array<{
    type?: string;
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: unknown;
  }>;
  stop_reason?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

export function parseAnthropicResponseToHarness(parsed: AnthropicRawResponse): HarnessStepResult {
  const blocks = Array.isArray(parsed.content) ? parsed.content : [];
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: HarnessToolCall[] = [];

  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text);
    } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
      thinkingParts.push(b.thinking);
    } else if (b.type === 'tool_use' && b.name) {
      toolCalls.push({
        id: b.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function',
        function: {
          name: b.name,
          arguments: JSON.stringify(b.input ?? {}),
        },
      });
    }
  }

  const joinedText = textParts.join('\n').trim();
  const assistantMessage: HarnessAssistantMessage = {
    role: 'assistant',
    content: joinedText || null,
    ...(thinkingParts.length > 0 ? { reasoning_content: thinkingParts.join('\n') } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };

  const promptTokens = parsed.usage?.input_tokens ?? 0;
  const completionTokens = parsed.usage?.output_tokens ?? 0;
  const finishReason =
    parsed.stop_reason === 'tool_use'
      ? 'tool_calls'
      : parsed.stop_reason === 'max_tokens'
        ? 'length'
        : parsed.stop_reason || 'stop';

  return {
    assistantMessage,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      aiCalls: 1,
    },
    finishReason,
  };
}

function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  // 1. Direct parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }
  // 2. Inside ```json ... ``` fences
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }
  // 3. First balanced { ... } block
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const slice = trimmed.slice(start, end + 1);
    try {
      return JSON.parse(slice);
    } catch {
      // continue
    }
  }
  throw new Error('模型返回内容无法解析为合法 JSON');
}

interface ChatCompletionResult {
  content: string;
  usage: TokenUsage;
}

async function callChatCompletion(
  settings: AppSettings,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }>,
  options?: { maxTokens?: number; temperature?: number; timeoutMs?: number }
): Promise<ChatCompletionResult> {
  if (!settings.apiBaseUrl || !settings.apiKey) {
    throw new Error('尚未配置大模型 Base URL 或 API Key，请先在右上角「设置」中填写。');
  }

  const useAnthropic = isAnthropicProtocol(settings);
  const endpoint = useAnthropic
    ? normalizeAnthropicEndpoint(settings.apiBaseUrl)
    : normalizeOpenAiEndpoint(settings.apiBaseUrl);
  const modelName = settings.model || 'deepseek-flash';
  const maxTokens = options?.maxTokens ?? 4096;
  const temperature = options?.temperature ?? 0.1;
  const timeoutMs = options?.timeoutMs ?? 90_000;

  const body = useAnthropic
    ? buildAnthropicMessagesPayload({
        messages,
        model: modelName,
        maxTokens,
        temperature,
      })
    : {
        model: modelName,
        messages,
        max_tokens: maxTokens,
        temperature,
      };

  const headers: Record<string, string> = useAnthropic
    ? {
        'Content-Type': 'application/json',
        'x-api-key': settings.apiKey,
        'anthropic-version': '2023-06-01',
      }
    : {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      };

  const invokeOnce = async (): Promise<ChatCompletionResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const resp = await fetchWithSystemProxy(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await resp.text();
      if (!resp.ok) {
        const err = new Error(`模型 API 返回错误 (${resp.status}): ${text.slice(0, 300)}`) as Error & {
          status?: number;
        };
        err.status = resp.status;
        throw err;
      }

      if (useAnthropic) {
        const parsed = parseApiJsonResponse<AnthropicRawResponse>(text, endpoint);
        const step = parseAnthropicResponseToHarness(parsed);
        const content = step.assistantMessage.content || '';
        if (!content.trim()) {
          throw new Error('模型返回内容为空，请重试或增大 max_tokens。');
        }
        return { content, usage: step.usage };
      }

      const parsed = parseApiJsonResponse<{
        choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      }>(text, endpoint);

      const content = parsed.choices?.[0]?.message?.content || '';
      const usage: TokenUsage = {
        promptTokens: parsed.usage?.prompt_tokens ?? 0,
        completionTokens: parsed.usage?.completion_tokens ?? 0,
        totalTokens: parsed.usage?.total_tokens ?? 0,
        aiCalls: 1,
      };

      if (!content.trim()) {
        throw new Error('模型返回内容为空，请重试或增大 max_tokens。');
      }

      return { content, usage };
    } finally {
      clearTimeout(timer);
    }
  };

  const retryDelays = [1200, 2600];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      return await invokeOnce();
    } catch (err) {
      lastErr = err;
      const status = (err as { status?: number })?.status;
      const msg = err instanceof Error ? err.message : String(err);
      const transient =
        status === 429 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        /fetch failed|ECONNRESET|ConnectionClosed|ETIMEDOUT|socket hang up|502|503|504/i.test(msg);
      if (attempt < retryDelays.length && transient) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
        continue;
      }
      throw wrapFriendlyAiError(err, endpoint);
    }
  }
  throw wrapFriendlyAiError(lastErr, endpoint);
}

export async function testAiConnection(
  settings: AppSettings
): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const started = Date.now();
  try {
    const res = await callChatCompletion(
      settings,
      [
        {
          role: 'user',
          content: 'Reply strictly with JSON: {"ok": true}',
        },
      ],
      { maxTokens: 128, temperature: 0 }
    );
    const latencyMs = Date.now() - started;
    return {
      ok: true,
      message: `连接成功 (${settings.model}) · 耗时 ${latencyMs}ms · 返回: ${res.content.slice(0, 60)}`,
      latencyMs,
    };
  } catch (err) {
    const endpoint = isAnthropicProtocol(settings)
      ? normalizeAnthropicEndpoint(settings.apiBaseUrl || '')
      : normalizeOpenAiEndpoint(settings.apiBaseUrl || '');
    return {
      ok: false,
      message: formatFriendlyAiError(err, endpoint),
      latencyMs: Date.now() - started,
    };
  }
}

export async function analyzeAndPlanExtraction(params: {
  settings: AppSettings;
  snapshot: PageInspectionSnapshot;
  screenshotBase64?: string;
  userPrompt: string;
  maxPages: number;
  fetchDetail?: boolean;
  regionHint?: RegionDomContext;
  referenceImageBase64?: string;
}): Promise<AiAnalysisPlan> {
  const {
    settings,
    snapshot,
    screenshotBase64,
    userPrompt,
    maxPages,
    fetchDetail,
    regionHint,
    referenceImageBase64,
  } = params;
  const wantsDetail =
    Boolean(fetchDetail) || /正文|全文|详情|文章内容/.test(userPrompt || '');

  const detailHint = wantsDetail
    ? `\n- 特别要求：用户希望进一步进入详情页采集文章正文，因此在 list 模式的 fields 中**务必包含一个指向单篇详情页的绝对链接字段**（例如 { "key": "url", "label": "原文链接", "selector": "a...", "attr": "href", "transform": "absolute_url" }），确保后续程序可自动逐篇打开抓取全文！`
    : `\n- 如果是新闻/文章/商品列表页，强烈建议在 fields 中包含指向详情页的链接字段（attr: "href", transform: "absolute_url"），方便用户一键补抓详情正文。`;

  const regionPromptHint =
    regionHint || referenceImageBase64
      ? `\n- **最高优先级用户框选/参考图指示**：用户在网页中框选或附带了一张目标区域截图${regionHint ? '（并已绑定该选区内的精确 DOM 选择器 userSelectedRegion）' : ''}！请优先提取用户框选/参考图所指区域内的同类型卡片或正文，优先选用 userSelectedRegion.candidateLists / matchedSelectors 中的真实稳定选择器，不要偏移到页面其他不相关模块！`
      : '';

  const systemPrompt = `你是「自助爬虫助手」的网页分析与插件规则生成专家。
你的任务是根据提供的【网页截图（如有）】和【DOM 结构摘要】，完成两件事：
1. 判断页面是否被「登录墙 / 扫码登录弹窗 / 人机验证码 / 访问拦截」挡住了主要内容。如果是，将 status 设为 "needs_human"，并在 humanReason 里用通俗中文告诉用户需要在浏览器里做什么。注意：如果页面主要内容已经清晰可见（只是角落有个普通登录按钮），则 status 必须为 "ready"！
2. 如果 status 为 "ready"，判断页面更适合按 "list"（列表/商品/新闻/表格/卡片集合）还是 "article"（单篇文章/文档/详情页）采集，并生成**稳定、可复用的声明式 CSS 选择器插件规则**（这样后续翻页和分享给别人导入插件时，可以 0 Token 纯本地执行！）。

请严格遵守以下规则：
- 只输出纯 JSON 对象，不要包含多余解释文字。
- 所有 CSS 选择器必须基于提供的 userSelectedRegion / candidateLists / paginationCandidates / articleCandidate 中的真实 DOM 结构，避免脆弱的 :nth-child 随机哈希类。
- 如果是 list 页面：
  - itemSelector 必须精准命中每一条数据卡片/行。
  - fields 里的 selector 是相对于 itemSelector 内部的子元素选择器（如果是元素本身则写 ":self"）。
  - attr 可选值："text" | "href" | "src" | "title" | "alt" | "class" 或其他只读 HTML 属性名。
  - transform 可选值："trim" | "number" | "absolute_url" | "collapse_whitespace"。
  - 如果有明确翻页按钮，pagination.type 设为 "click" 并给出 nextSelector；如果是无限滚动加载流，设为 "scroll"；单页设为 "none"。
  - 同时请在 fallbackRows 中直接提取前 3~8 条可见样例作为兜底校验。${detailHint}${regionPromptHint}
- 如果是 article 页面：
  - 给出 titleSelector、contentSelector（正文主容器）、可选 authorSelector/dateSelector/removeSelectors。
  - 同时在 articleFallback 中提供整理干净的 title、summary（一句话摘要）和 markdown 正文。

JSON 输出 Schema：
{
  "status": "ready" | "needs_human",
  "humanReason": "仅当 needs_human 时填写，说明用户需要完成登录或人机验证",
  "pageType": "list" | "article",
  "siteTitle": "简短易懂的页面/站点中文名称，用于后续生成插件名",
  "summary": "一句话用大白话说明识别到了什么内容",
  "requiresLogin": false,
  "extract": {
    "pageType": "list" | "article",
    "itemSelector": "列表项 CSS 选择器（list必填）",
    "fields": [
      { "key": "title", "label": "标题", "selector": "a.title", "attr": "text", "transform": "trim" }
    ],
    "titleSelector": "文章标题选择器（article选填）",
    "authorSelector": "作者选择器（article选填）",
    "dateSelector": "发布时间选择器（article选填）",
    "contentSelector": "正文主容器选择器（article必填）",
    "removeSelectors": ["nav", "footer", ".ad"]
  },
  "pagination": {
    "type": "none" | "click" | "scroll",
    "nextSelector": "下一页按钮选择器（click时必填）",
    "maxPages": ${maxPages},
    "delayMsMin": ${settings.delayMsMin},
    "delayMsMax": ${settings.delayMsMax}
  },
  "fallbackRows": [],
  "articleFallback": {
    "title": "",
    "author": "",
    "publishedAt": "",
    "summary": "",
    "markdown": ""
  }
}`;

  const domPayload = {
    url: snapshot.url,
    title: snapshot.title,
    metaDescription: snapshot.metaDescription,
    userPrompt: userPrompt.trim() || '请自动识别页面类型并提取最有价值的核心内容',
    ...(regionHint ? { userSelectedRegion: regionHint } : {}),
    obstacleSignals: snapshot.obstacleSignals,
    candidateLists: snapshot.candidateLists.slice(0, 6),
    paginationCandidates: snapshot.paginationCandidates.slice(0, 8),
    articleCandidate: snapshot.articleCandidate,
    bodyTextSample: snapshot.bodyTextSample.slice(0, 4500),
  };

  const textPart = `目标页面 DOM 摘要与采集需求：\n${JSON.stringify(domPayload, null, 2)}`;

  const visionParts: Array<Record<string, unknown>> = [];
  if (settings.useVision && (referenceImageBase64 || screenshotBase64)) {
    visionParts.push({ type: 'text', text: textPart });
    if (referenceImageBase64) {
      visionParts.push({
        type: 'text',
        text: '【最高优先级参考图】以下是用户直接框选或粘贴的目标区域截图，请以此区域为首要采集对象：',
      });
      visionParts.push({
        type: 'image_url',
        image_url: { url: toImageDataUrl(referenceImageBase64) },
      });
    }
    if (screenshotBase64) {
      visionParts.push({
        type: 'text',
        text: '【当前完整视口截图】用于辅助理解页面整体结构与翻页位置：',
      });
      visionParts.push({
        type: 'image_url',
        image_url: { url: toImageDataUrl(screenshotBase64) },
      });
    }
  }

  const hasVisionInput = visionParts.length > 0;
  const userContent = hasVisionInput ? visionParts : textPart;

  let completion: ChatCompletionResult;
  try {
    completion = await callChatCompletion(
      settings,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      { maxTokens: 4096, temperature: 0.1 }
    );
  } catch (err) {
    // Graceful fallback to text-only if user configured a non-vision model
    if (hasVisionInput) {
      completion = await callChatCompletion(
        settings,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: textPart },
        ],
        { maxTokens: 4096, temperature: 0.1 }
      );
    } else {
      throw err;
    }
  }

  const parsed = extractJsonObject(completion.content) as Partial<AiAnalysisPlan>;
  const pageType = parsed.pageType === 'article' ? 'article' : 'list';

  return {
    status: parsed.status === 'needs_human' ? 'needs_human' : 'ready',
    humanReason: parsed.humanReason,
    pageType,
    siteTitle: parsed.siteTitle || snapshot.title || '网页采集任务',
    summary: parsed.summary || '已完成页面结构识别',
    requiresLogin: Boolean(parsed.requiresLogin),
    extract: {
      pageType,
      itemSelector: parsed.extract?.itemSelector,
      fields: Array.isArray(parsed.extract?.fields) ? parsed.extract.fields : [],
      titleSelector: parsed.extract?.titleSelector,
      authorSelector: parsed.extract?.authorSelector,
      dateSelector: parsed.extract?.dateSelector,
      contentSelector: parsed.extract?.contentSelector,
      removeSelectors: parsed.extract?.removeSelectors,
    },
    pagination: {
      type:
        parsed.pagination?.type === 'click' || parsed.pagination?.type === 'scroll'
          ? parsed.pagination.type
          : 'none',
      nextSelector: parsed.pagination?.nextSelector,
      maxPages,
      delayMsMin: settings.delayMsMin,
      delayMsMax: settings.delayMsMax,
    },
    fallbackRows: Array.isArray(parsed.fallbackRows) ? parsed.fallbackRows : [],
    articleFallback: parsed.articleFallback,
    usage: completion.usage,
  };
}

export async function healPluginWithAi(params: {
  settings: AppSettings;
  plugin: WebHarvesterPlugin;
  snapshot: PageInspectionSnapshot;
  screenshotBase64?: string;
  previousFailureHint?: string;
}): Promise<{ extract: PluginExtractRule; pagination: PluginPaginationRule; note: string; usage: TokenUsage }> {
  const { settings, plugin, snapshot, screenshotBase64, previousFailureHint } = params;
  const systemPrompt = `你是网页采集插件自愈专家。用户导入或保存的本地插件规则在目标页面上未能提取到数据（可能是网页改版了）。
请结合旧规则与目标页面最新的 DOM 摘要和截图，修复其中的 CSS 选择器，严格遵守：
1. 只输出纯 JSON 对象，不要包含额外说明文字。
2. 所有 CSS 选择器必须来自当前页面真实 DOM（candidateLists / paginationCandidates / articleCandidate），绝不要编造不存在的类名或保留旧的失效选择器。
3. 列表型插件必须提供有效的 itemSelector 及非空 fields（尽量保留原有字段语义与链接字段）。
4. 文章型插件必须提供有效的 contentSelector。

JSON 输出格式：
{
  "note": "简短说明修复了什么",
  "extract": { ...与原 extract 结构一致的新规则... },
  "pagination": { ...与原 pagination 结构一致的新规则... }
}`;

  const textPart = JSON.stringify(
    {
      oldPluginName: plugin.name,
      oldExtract: plugin.extract,
      oldPagination: plugin.pagination,
      currentUrl: snapshot.url,
      pageTitle: snapshot.title,
      ...(previousFailureHint ? { previousFailureHint } : {}),
      candidateLists: snapshot.candidateLists.slice(0, 8),
      paginationCandidates: snapshot.paginationCandidates.slice(0, 8),
      articleCandidate: snapshot.articleCandidate,
      bodyTextSample: snapshot.bodyTextSample.slice(0, 3000),
    },
    null,
    2
  );

  const hasVisionInput = Boolean(settings.useVision && screenshotBase64);
  const userContent = hasVisionInput
    ? [
        { type: 'text', text: textPart },
        {
          type: 'image_url',
          image_url: { url: toImageDataUrl(screenshotBase64!) },
        },
      ]
    : textPart;

  let completion: ChatCompletionResult;
  try {
    completion = await callChatCompletion(
      settings,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      { maxTokens: 3072, temperature: 0.1 }
    );
  } catch (err) {
    if (hasVisionInput) {
      completion = await callChatCompletion(
        settings,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: textPart },
        ],
        { maxTokens: 3072, temperature: 0.1 }
      );
    } else {
      throw err;
    }
  }

  const parsed = extractJsonObject(completion.content) as {
    note?: string;
    extract?: PluginExtractRule;
    pagination?: PluginPaginationRule;
  };

  return {
    note: parsed.note || '已根据最新页面结构修复选择器',
    extract: parsed.extract || plugin.extract,
    pagination: parsed.pagination || plugin.pagination,
    usage: completion.usage,
  };
}

const BODY_COL_KEY_RE = /^(content|detailcontent|fulltext|article|markdown|body)$/i;
const BODY_COL_LABEL_RE = /正文|全文/;
const COMMENTS_COL_KEY_RE = /^(comments|commentstext|comment_text)$/i;
const COMMENTS_COL_LABEL_RE = /评论内容|评论区|热评/;

export interface RefineIntentPlan {
  targetLongCols: string[];
  skipMetaStep: boolean;
  wantsGlobalOrder: boolean;
}

/**
 * Classifies whether a user's AI-clean instruction intends to transform long body/comment columns
 * (and whether metadata columns can be skipped for a fast body-only parallel pass).
 */
export function classifyRefineIntent(
  instruction: string,
  columns: ColumnDef[],
  rows: Record<string, string>[]
): RefineIntentPlan {
  const inst = (instruction || '').trim();
  const bodyCols = columns
    .filter((c) => BODY_COL_KEY_RE.test(c.key) || BODY_COL_LABEL_RE.test(c.label || ''))
    .filter((c) => rows.some((r) => String(r?.[c.key] ?? '').trim().length > 0))
    .map((c) => c.key);

  const commentsCols = columns
    .filter((c) => COMMENTS_COL_KEY_RE.test(c.key) || COMMENTS_COL_LABEL_RE.test(c.label || ''))
    .filter((c) => rows.some((r) => String(r?.[c.key] ?? '').trim().length > 0))
    .map((c) => c.key);

  const deleteBody = /(?:删除|去掉|移除|隐藏|删掉)\s*(?:正文|全文|content)/i.test(inst);
  const excludeBody =
    deleteBody ||
    /不(?:要|用|需)?(?:翻译|处理|改|动|修改|重写|润色)(?:正文|全文)|保留(?:英文|原|原始)?(?:正文|全文)|(?:只|仅)(?:翻译|清洗|处理|修改|格式化|保留|提取|去重|排序)(?:标题|摘要|分类|时间|作者|数字|价格|链接|非正文)/i.test(
      inst
    );
  const explicitBody =
    !deleteBody &&
    /正文|全文|文章内容|正文内容|详细内容|detailcontent|fulltext|\bcontent\b|\bbody\b/i.test(inst);
  const wholeTableTranslateOrRewrite =
    !excludeBody &&
    /(?:翻译|译成|译为|翻成|转成中文|转为中文|转成英文|中文化|英文化|translate)/i.test(inst);

  const wantsCommentsRewrite =
    !/(?:删除|去掉|移除|删掉)\s*评论/i.test(inst) &&
    /评论|热评|comment/i.test(inst) &&
    /(?:翻译|译成|译为|翻成|润色|改写|总结|精简|清洗|translate)/i.test(inst);

  const targetLongCols: string[] = [];
  if ((explicitBody || wholeTableTranslateOrRewrite) && !excludeBody) {
    targetLongCols.push(...bodyCols);
  }
  if (wantsCommentsRewrite || (wholeTableTranslateOrRewrite && /全部|所有|整张?表|所有列/i.test(inst))) {
    for (const ck of commentsCols) {
      if (!targetLongCols.includes(ck)) targetLongCols.push(ck);
    }
  }

  const mentionsOtherColsOrTableOps =
    /(?:删除|去掉|移除|过滤|筛选|只保留|保留.*行|排序|倒序|升序|去重|新增|添加|加一列|合并|拆分|重命名|格式|时间|日期|链接|价格|数字|排名|标题|摘要|分类|作者|全部|所有|每一列|整张?表|顺便|连同)/i.test(
      inst
    );

  const skipMetaStep =
    targetLongCols.length > 0 && explicitBody && !mentionsOtherColsOrTableOps;

  const wantsGlobalOrder =
    /(?:排序|倒序|升序|去重|合并|汇总|前\s*\d+\s*条|top\s*\d+)/i.test(inst);

  return {
    targetLongCols,
    skipMetaStep,
    wantsGlobalOrder,
  };
}

/**
 * Splits an extra-long article cleanly on paragraph boundaries so each chunk stays safely inside
 * a single LLM output window without losing Markdown formatting.
 */
export function splitLongTextChunks(text: string, maxChars = 6500): string[] {
  const clean = String(text || '');
  if (clean.length <= maxChars) return [clean];
  const paragraphs = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let buf = '';
  for (const para of paragraphs) {
    if (para.length > maxChars) {
      if (buf.trim()) {
        chunks.push(buf.trim());
        buf = '';
      }
      // Split oversized single paragraph by lines or sentence boundaries
      let remaining = para;
      while (remaining.length > maxChars) {
        let cut = remaining.lastIndexOf('\n', maxChars);
        if (cut < maxChars * 0.4) cut = remaining.lastIndexOf('. ', maxChars);
        if (cut < maxChars * 0.4) cut = remaining.lastIndexOf('。', maxChars);
        if (cut < maxChars * 0.4) cut = maxChars;
        else cut += 1;
        chunks.push(remaining.slice(0, cut).trim());
        remaining = remaining.slice(cut).trim();
      }
      if (remaining) buf = remaining;
      continue;
    }
    const candidate = buf ? `${buf}\n\n${para}` : para;
    if (candidate.length > maxChars && buf.trim()) {
      chunks.push(buf.trim());
      buf = para;
    } else {
      buf = candidate;
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks.length > 0 ? chunks : [clean];
}

function addTokenUsage(a: TokenUsage, b?: TokenUsage): TokenUsage {
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + (b.promptTokens || 0),
    completionTokens: a.completionTokens + (b.completionTokens || 0),
    totalTokens: a.totalTokens + (b.totalTokens || 0),
    aiCalls: a.aiCalls + (b.aiCalls || 0),
  };
}

async function runMetadataTableBatch(params: {
  settings: AppSettings;
  instruction: string;
  columns: ColumnDef[];
  rows: Record<string, string>[];
  strippedCols: Set<string>;
}): Promise<{ columns: ColumnDef[]; rows: Record<string, string>[]; note: string; usage: TokenUsage }> {
  const { settings, instruction, columns, rows, strippedCols } = params;
  const hasStrippedLongContent = strippedCols.size > 0;
  const origById = new Map<string, Record<string, string>>();
  const origByUrl = new Map<string, Record<string, string>>();
  const origByTitle = new Map<string, Record<string, string>>();

  const rowsForLlm = rows.map((row, idx) => {
    const idStr = String(idx);
    origById.set(idStr, row);

    for (const val of Object.values(row)) {
      const s = typeof val === 'string' ? val.trim() : '';
      if (/^https?:\/\//i.test(s) && !origByUrl.has(s)) {
        origByUrl.set(s, row);
      }
    }
    const titleCandidate = (row.title || row[columns[0]?.key || ''] || '').trim();
    if (titleCandidate && !origByTitle.has(titleCandidate)) {
      origByTitle.set(titleCandidate, row);
    }

    if (!hasStrippedLongContent) return row;

    const compact: Record<string, string> = { _rowId: idStr };
    for (const [k, v] of Object.entries(row)) {
      const str = v === undefined || v === null ? '' : String(v);
      if (strippedCols.has(k) && str.length > 400) {
        compact[k] = `[已省略原文 ${str.length} 字，保留该列]`;
      } else {
        compact[k] = str;
      }
    }
    return compact;
  });

  const stripNote = hasStrippedLongContent
    ? `\n重要对齐规则：
- 输入每行带有临时对齐键 "_rowId"，长正文列已以 "[已省略原文 N 字，保留该列]" 占位；
- 请在返回 rows 的每一行中务必原样保留 "_rowId" 字段（columns 数组中不要添加 "_rowId"）；
- 请保留长正文列不要删除，单元格直接保持占位文本即可，系统会按 "_rowId" 自动还原或交由长正文并发引擎独立处理！`
    : '';

  const systemPrompt = `你是数据清洗助手。用户会给你一组采集到的表格数据和一个中文微调指令（例如过滤、格式化数字、去重、翻译、新增摘要列等）。
请严格返回 JSON：
{
  "note": "一句话说明做了哪些清洗",
  "columns": [{ "key": "字段key", "label": "显示名" }],
  "rows": [{ "字段key": "字符串值" }]
}
所有单元格值请统一转为字符串。不要输出 JSON 以外的任何文字。${stripNote}`;

  const completion = await callChatCompletion(
    settings,
    [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: JSON.stringify(
          {
            instruction,
            columns,
            rows: rowsForLlm,
          },
          null,
          2
        ),
      },
    ],
    { maxTokens: 8192, temperature: 0.1, timeoutMs: 110_000 }
  );

  const parsed = extractJsonObject(completion.content) as {
    note?: string;
    columns?: ColumnDef[];
    rows?: Record<string, unknown>[];
  };

  let safeCols =
    Array.isArray(parsed.columns) && parsed.columns.length > 0
      ? parsed.columns.filter((c) => c && c.key && c.key !== '_rowId')
      : [...columns];
  if (safeCols.length === 0) {
    safeCols = [...columns];
  }

  if (hasStrippedLongContent) {
    for (const origCol of columns) {
      if (strippedCols.has(origCol.key) && !safeCols.some((c) => c.key === origCol.key)) {
        safeCols.push(origCol);
      }
    }
  }

  const findOriginalRow = (
    r: Record<string, unknown> | undefined,
    outIdx: number,
    outTotal: number
  ): Record<string, string> | undefined => {
    if (!r) return undefined;
    const rawId = r._rowId !== undefined && r._rowId !== null ? String(r._rowId).trim() : '';
    if (rawId && origById.has(rawId)) {
      return origById.get(rawId);
    }
    for (const val of Object.values(r)) {
      const s = typeof val === 'string' ? val.trim() : '';
      if (/^https?:\/\//i.test(s) && origByUrl.has(s)) {
        return origByUrl.get(s);
      }
    }
    const rawTitle = String(r.title ?? r[columns[0]?.key || ''] ?? '').trim();
    if (rawTitle && origByTitle.has(rawTitle)) {
      return origByTitle.get(rawTitle);
    }
    if (outTotal === rows.length) {
      return rows[outIdx];
    }
    return undefined;
  };

  const safeRows = Array.isArray(parsed.rows)
    ? parsed.rows.map((r, outIdx, arr) => {
        const origRow = hasStrippedLongContent
          ? findOriginalRow(r, outIdx, arr.length)
          : undefined;
        const clean: Record<string, string> = {};
        for (const col of safeCols) {
          if (col.key === '_rowId') continue;
          const val = r?.[col.key];
          const strVal = val === undefined || val === null ? '' : String(val);
          if (
            hasStrippedLongContent &&
            strippedCols.has(col.key) &&
            origRow &&
            typeof origRow[col.key] === 'string' &&
            origRow[col.key].length > 0 &&
            (!strVal || strVal.startsWith('[已省略原文') || strVal.length < origRow[col.key].length)
          ) {
            clean[col.key] = origRow[col.key];
          } else {
            clean[col.key] = strVal;
          }
        }
        return clean;
      })
    : rows;

  return {
    note: parsed.note || '已完成数据清洗',
    columns: safeCols,
    rows: safeRows,
    usage: completion.usage,
  };
}

async function transformLongCellWithAi(params: {
  settings: AppSettings;
  instruction: string;
  colLabel: string;
  rowTitle?: string;
  text: string;
}): Promise<{ text: string; usage: TokenUsage }> {
  const { settings, instruction, colLabel, rowTitle, text } = params;
  const chunks = splitLongTextChunks(text, 7000);
  let totalUsage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    aiCalls: 0,
  };
  const outParts: string[] = [];

  const systemPrompt = `你是专业的多语种编辑与长正文处理助手。请严格按用户要求处理下方单篇「${colLabel}」内容（例如精准翻译、润色、改写或提炼）。
严格遵守以下输出规则：
1. 直接输出处理后的完整文本本身，保留原有 Markdown 标题层级、段落空行与列表结构；
2. 严禁添加任何开场白、说明、注脚、JSON 外壳或 \`\`\`markdown 代码围栏；
3. 翻译或改写时务必逐段完整处理，严禁跳段、缩写或省略原文内容。`;

  for (let i = 0; i < chunks.length; i += 1) {
    const partHint = chunks.length > 1 ? `（第 ${i + 1}/${chunks.length} 段）` : '';
    const titleLine = rowTitle ? `文章标题参考：${rowTitle}\n` : '';
    const completion = await callChatCompletion(
      settings,
      [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `处理要求：${instruction}\n${titleLine}待处理「${colLabel}」${partHint}：\n\n${chunks[i]}`,
        },
      ],
      { maxTokens: 8192, temperature: 0.15, timeoutMs: 120_000 }
    );
    totalUsage = addTokenUsage(totalUsage, completion.usage);
    let cleaned = (completion.content || '').trim();
    // Strip accidental outer markdown code fence if model still added one
    if (/^```(?:markdown|md|text)?\s*\n/i.test(cleaned) && /\n```\s*$/.test(cleaned)) {
      cleaned = cleaned.replace(/^```(?:markdown|md|text)?\s*\n/i, '').replace(/\n```\s*$/, '').trim();
    }
    outParts.push(cleaned || chunks[i]);
  }

  return {
    text: outParts.join('\n\n'),
    usage: totalUsage,
  };
}

export async function refineRowsWithAi(params: {
  settings: AppSettings;
  instruction: string;
  columns: ColumnDef[];
  rows: Record<string, string>[];
  onProgress?: (progress: {
    phase: 'meta' | 'body' | 'done';
    current: number;
    total: number;
    message: string;
  }) => void;
}): Promise<{ columns: ColumnDef[]; rows: Record<string, string>[]; note: string; usage: TokenUsage }> {
  const { settings, instruction, columns, rows, onProgress } = params;
  let totalUsage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    aiCalls: 0,
  };

  if (!rows || rows.length === 0) {
    return { columns: [...columns], rows: [], note: '暂无可清洗数据', usage: totalUsage };
  }

  const intent = classifyRefineIntent(instruction, columns, rows);

  // Track A always strips long body/comment columns (>400 chars) so tabular JSON never truncates!
  const strippedCols = new Set<string>();
  for (const col of columns) {
    const isLongStructuredCol =
      BODY_COL_KEY_RE.test(col.key) ||
      BODY_COL_LABEL_RE.test(col.label || '') ||
      COMMENTS_COL_KEY_RE.test(col.key) ||
      COMMENTS_COL_LABEL_RE.test(col.label || '');
    const maxLen = rows.reduce((mx, r) => Math.max(mx, String(r?.[col.key] ?? '').length), 0);
    if ((isLongStructuredCol && maxLen > 400) || maxLen > 1200) {
      const explicitlyMentionedNonBody =
        !isLongStructuredCol &&
        Boolean(
          (col.label && instruction.includes(col.label)) ||
            (col.key && new RegExp(`\\b${col.key}\\b`, 'i').test(instruction))
        );
      if (!explicitlyMentionedNonBody) {
        strippedCols.add(col.key);
      }
    }
  }
  for (const fallbackKey of ['content', 'detailContent']) {
    const maxLen = rows.reduce(
      (mx, r) => Math.max(mx, String(r?.[fallbackKey] ?? '').length),
      0
    );
    if (maxLen > 400) {
      strippedCols.add(fallbackKey);
    }
  }

  // Track A: Metadata / Tabular Columns (chunked safely so rows > 80 are NEVER silently dropped!)
  let workingCols: ColumnDef[] = columns.map((c) => ({ ...c }));
  let workingRows: Record<string, string>[] = rows.map((r) => ({ ...r }));
  let metaNote = '';

  if (!intent.skipMetaStep) {
    const batchSize = intent.wantsGlobalOrder ? 120 : 40;
    const totalBatches = Math.max(1, Math.ceil(rows.length / batchSize));
    if (totalBatches === 1) {
      onProgress?.({
        phase: 'meta',
        current: 0,
        total: 1,
        message:
          intent.targetLongCols.length > 0
            ? '正在处理表格元数据列（稍后将并发处理正文）...'
            : '正在执行表格 AI 清洗...',
      });
      const res = await runMetadataTableBatch({
        settings,
        instruction,
        columns: workingCols,
        rows: workingRows,
        strippedCols,
      });
      workingCols = res.columns;
      workingRows = res.rows;
      metaNote = res.note;
      totalUsage = addTokenUsage(totalUsage, res.usage);
      onProgress?.({
        phase: 'meta',
        current: 1,
        total: 1,
        message: '表格元数据列处理完成',
      });
    } else {
      const mergedRows: Record<string, string>[] = [];
      let chosenCols: ColumnDef[] | null = null;
      for (let b = 0; b < totalBatches; b += 1) {
        onProgress?.({
          phase: 'meta',
          current: b,
          total: totalBatches,
          message: `正在分批清洗表格（第 ${b + 1}/${totalBatches} 批）...`,
        });
        const slice = rows.slice(b * batchSize, (b + 1) * batchSize);
        const res = await runMetadataTableBatch({
          settings,
          instruction,
          columns: chosenCols || workingCols,
          rows: slice,
          strippedCols,
        });
        if (!chosenCols) chosenCols = res.columns;
        mergedRows.push(...res.rows);
        if (!metaNote) metaNote = res.note;
        totalUsage = addTokenUsage(totalUsage, res.usage);
      }
      workingCols = chosenCols || workingCols;
      workingRows = mergedRows;
    }
  }

  // Track B: Concurrent Per-Article Markdown/Text Engine for Long Body Columns (NO 8192 JSON cliff!)
  const activeLongCols = intent.targetLongCols.filter((k) =>
    workingCols.some((c) => c.key === k)
  );
  let bodyNote = '';

  if (activeLongCols.length > 0 && workingRows.length > 0) {
    type BodyJob = { rowIdx: number; colKey: string; colLabel: string; text: string; title: string };
    const jobs: BodyJob[] = [];
    for (let rIdx = 0; rIdx < workingRows.length; rIdx += 1) {
      const row = workingRows[rIdx];
      const titlePreview = String(row.title || row[workingCols[0]?.key || ''] || `第 ${rIdx + 1} 条`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 22);
      for (const colKey of activeLongCols) {
        const rawText = String(row?.[colKey] ?? '').trim();
        if (!rawText) continue;
        const colLabel = workingCols.find((c) => c.key === colKey)?.label || colKey;
        jobs.push({ rowIdx: rIdx, colKey, colLabel, text: rawText, title: titlePreview });
      }
    }

    if (jobs.length > 0) {
      const totalJobs = jobs.length;
      let doneJobs = 0;
      let succeededJobs = 0;
      const failedRowNums: number[] = [];
      let lastBodyErr = '';
      const concurrency = Math.min(3, totalJobs);
      let cursor = 0;

      onProgress?.({
        phase: 'body',
        current: 0,
        total: totalJobs,
        message: `正在并发处理长正文（0/${totalJobs} 篇）...`,
      });

      const worker = async () => {
        while (true) {
          const jobIdx = cursor++;
          if (jobIdx >= totalJobs) break;
          const job = jobs[jobIdx];
          try {
            const res = await transformLongCellWithAi({
              settings,
              instruction,
              colLabel: job.colLabel,
              rowTitle: job.title,
              text: job.text,
            });
            workingRows[job.rowIdx] = {
              ...workingRows[job.rowIdx],
              [job.colKey]: res.text,
            };
            totalUsage = addTokenUsage(totalUsage, res.usage);
            succeededJobs += 1;
          } catch (err) {
            failedRowNums.push(job.rowIdx + 1);
            lastBodyErr = err instanceof Error ? err.message : String(err);
          } finally {
            doneJobs += 1;
            onProgress?.({
              phase: 'body',
              current: doneJobs,
              total: totalJobs,
              message: `正在并发处理长正文（${doneJobs}/${totalJobs} 篇）...`,
            });
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      if (succeededJobs === 0 && intent.skipMetaStep) {
        throw new Error(`长正文处理失败：${lastBodyErr || '模型调用异常'}`);
      }

      const colNames = activeLongCols
        .map((k) => workingCols.find((c) => c.key === k)?.label || k)
        .join('、');
      bodyNote =
        failedRowNums.length > 0
          ? `已并发完成 ${succeededJobs}/${totalJobs} 篇「${colNames}」处理（第 ${Array.from(new Set(failedRowNums)).join('、')} 条保留原文）`
          : `已并发完成 ${succeededJobs} 篇「${colNames}」全文处理`;
    }
  }

  let finalNote = metaNote || '已完成数据清洗';
  if (bodyNote) {
    if (intent.skipMetaStep || !metaNote) {
      finalNote = bodyNote;
    } else {
      // Clean out any stale placeholder remark from Track A's note now that Track B actually processed the body!
      const cleanedMeta = metaNote.replace(/[，,。;；]?\s*正文列[^，,。;；]*占位[^，,。;；]*/g, '').trim();
      finalNote = cleanedMeta ? `${cleanedMeta}；${bodyNote}` : bodyNote;
    }
  }

  onProgress?.({
    phase: 'done',
    current: 1,
    total: 1,
    message: finalNote,
  });

  return {
    note: finalNote,
    columns: workingCols,
    rows: workingRows,
    usage: totalUsage,
  };
}

export async function analyzeDetailPageRule(params: {
  settings: AppSettings;
  snapshot: PageInspectionSnapshot;
  screenshotBase64?: string;
  url: string;
}): Promise<{
  extract: PluginDetailRule['extract'];
  note: string;
  usage: TokenUsage;
}> {
  const { settings, snapshot, screenshotBase64, url } = params;

  const systemPrompt = `你是「自助爬虫助手」的详情页正文规则生成专家。
你的任务是根据提供的【新闻/文章详情页截图（如有）】与【DOM 摘要】，生成稳定、可复用的声明式 CSS 选择器规则，用于提取该站点所有同类详情页的干净正文（第 2~N 篇以及打包分享为插件后将 100% 本地 0 Token 复用此规则）。

请严格遵守：
1. 只输出纯 JSON 对象，不要输出任何额外说明文字。
2. contentSelector 应尽量紧贴文章正文段落主容器（基于 articleCandidate 或常见语义选择器，避免脆弱的随机哈希类），不要直接写 body。
3. removeSelectors 列出正文容器内需要剔除的广告、相关推荐、分享按钮、订阅提示栏、作者简介卡片等干扰元素选择器。

JSON 输出 Schema：
{
  "note": "一句话说明识别到的正文主容器结构",
  "extract": {
    "titleSelector": "主标题选择器（可选）",
    "authorSelector": "作者选择器（可选）",
    "dateSelector": "发布时间选择器（可选）",
    "contentSelector": "正文主容器 CSS 选择器（必填）",
    "removeSelectors": ["广告或推荐模块选择器（可选）"]
  }
}`;

  const domPayload = {
    url: url || snapshot.url,
    title: snapshot.title,
    metaDescription: snapshot.metaDescription,
    articleCandidate: snapshot.articleCandidate,
    obstacleSignals: snapshot.obstacleSignals,
    bodyTextSample: snapshot.bodyTextSample.slice(0, 3200),
  };

  const textPart = `目标详情页 DOM 摘要：\n${JSON.stringify(domPayload, null, 2)}`;
  const userContent =
    settings.useVision && screenshotBase64
      ? [
          { type: 'text', text: textPart },
          {
            type: 'image_url',
            image_url: { url: toImageDataUrl(screenshotBase64) },
          },
        ]
      : textPart;

  let completion: ChatCompletionResult;
  try {
    completion = await callChatCompletion(
      settings,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      { maxTokens: 1536, temperature: 0.1 }
    );
  } catch (err) {
    if (settings.useVision && screenshotBase64) {
      completion = await callChatCompletion(
        settings,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: textPart },
        ],
        { maxTokens: 1536, temperature: 0.1 }
      );
    } else {
      throw err;
    }
  }

  const parsed = extractJsonObject(completion.content) as {
    note?: string;
    extract?: PluginDetailRule['extract'];
  };

  const cleanStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;

  const rawExtract = parsed.extract || {};
  const extract: PluginDetailRule['extract'] = {
    titleSelector: cleanStr(rawExtract.titleSelector),
    authorSelector: cleanStr(rawExtract.authorSelector),
    dateSelector: cleanStr(rawExtract.dateSelector),
    contentSelector:
      cleanStr(rawExtract.contentSelector) || snapshot.articleCandidate?.containerSelector,
    removeSelectors: Array.isArray(rawExtract.removeSelectors)
      ? rawExtract.removeSelectors.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : undefined,
  };

  return {
    extract,
    note: parsed.note || '已识别详情页正文结构规则',
    usage: completion.usage,
  };
}

export type ChatAgentAction =
  | 'navigate_and_harvest'
  | 'enrich_detail'
  | 'refine_data'
  | 'run_plugin'
  | 'navigate_only'
  | 'ask_human'
  | 'reply';

export interface ChatAgentPlan {
  action: ChatAgentAction;
  replyText: string;
  url?: string;
  harvestPrompt?: string;
  maxPages?: number;
  fetchDetail?: boolean;
  detailMaxItems?: number;
  pluginId?: string;
  refineInstruction?: string;
  humanReason?: string;
  usage: TokenUsage;
}

export async function planChatAgentTurn(params: {
  settings: AppSettings;
  history: AgentChatMessage[];
  userText: string;
  images?: ChatImageAttachment[];
  browserContext: { url: string; title: string };
  currentRunSummary?: {
    runId: string;
    url: string;
    status: string;
    pageType?: 'list' | 'article';
    rowCount: number;
    detailCount: number;
    columns: ColumnDef[];
  };
  plugins: WebHarvesterPlugin[];
}): Promise<ChatAgentPlan> {
  const {
    settings,
    history,
    userText,
    images = [],
    browserContext,
    currentRunSummary,
    plugins,
  } = params;

  const systemPrompt = `你是「自助爬虫助手」的右侧多模态对话采集 Agent。左侧是一个真实可交互的桌面浏览器，用户会用自然语言或附带「网页框选截图 / 粘贴截图」指挥你打开网页、采集数据、抓取详情正文、清洗表格，或等待用户先手动扫码登录。

请你根据【最近对话】【用户本轮指令与截图】【左侧浏览器当前页面】【当前已采集数据摘要】【已安装零 Token 插件列表】，输出严格的纯 JSON 决策（不要输出 JSON 以外任何文字）。

可用 action 说明：
1. "run_plugin"：当目标网址明确命中某个已安装本地插件的 urlPatterns，且用户没有要求自定义新字段、没有附带框选特定局部区域截图时，**优先走此模式（0 Token 本地极速执行）**！填 pluginId、可选 url、maxPages、fetchDetail、detailMaxItems。
2. "navigate_and_harvest"：打开目标网址（或直接使用左侧浏览器当前页）并用 AI 分析提取结构化数据。填 url、harvestPrompt、maxPages（默认1，用户若提翻N页填N）、fetchDetail（true/false）、detailMaxItems（默认5）。
3. "enrich_detail"：当 currentRunSummary 已有列表数据（rowCount > 0），且用户追问“把正文也采了 / 抓前N篇详情 / 点进去看全文”时，直接对已有列表补抓正文！填 detailMaxItems（默认5）。
4. "refine_data"：当 currentRunSummary 已有数据时，用户追问筛选、去重、翻译、改列名、加摘要列、排序、格式化等清洗需求。填 refineInstruction。
5. "ask_human"：当用户明确说“打开 XXX，等我扫码/登录后再采”或需要用户先在左侧浏览器完成手动操作再继续采集。填 url（如需先打开页面）、humanReason（告知用户左侧做什么）和 harvestPrompt（如果用户说了登录后要采什么，也带上方便后续衔接）。
6. "navigate_only"：用户仅要求“帮我打开 XXX 看看”，没有要求采集数据。填 url。
7. "reply"：纯问答、解释功能、或信息不足需要追问网址时使用。

关键判断规则：
- 常见站点网址自动补齐：
  - 联合早报 / 早报 -> "https://www.zaobao.com/realtime"
  - 小红书 -> "https://www.xiaohongshu.com/explore"
  - 微博热搜 / 微博热搜榜 -> "https://s.weibo.com/top/summary"
  - 微博 -> "https://weibo.com/"
  - 知乎热榜 -> "https://www.zhihu.com/hot"
  - Hacker News / HN -> "https://news.ycombinator.com/"
  - 名言 / Quotes -> "https://quotes.toscrape.com/"
- **框选截图/当前页优先**：如果用户附带了网页框选截图（带 regionContext）或说了“采集这一块 / 采当前页 / 把这个列表抓下来”且未给出新网址，**必须沿用左侧浏览器 browserContext.url（或 regionContext.pageUrl）**！
- **正文联动**：只要用户本轮提到「正文 / 全文 / 详情 / 点进去」，若尚未采集列表则设 action="navigate_and_harvest" 且 fetchDetail=true（未提篇数默认 detailMaxItems=5）；若当前已有列表结果且针对该列表追问正文，则设 action="enrich_detail"。
- **replyText**：用简洁、专业、自然的中文回复用户（1~2 句话，不要使用 Emoji），清楚告知你即将执行的动作。

JSON 输出 Schema：
{
  "action": "navigate_and_harvest" | "enrich_detail" | "refine_data" | "run_plugin" | "navigate_only" | "ask_human" | "reply",
  "replyText": "简短自然中文回复（不含 Emoji）",
  "url": "目标完整 https URL（可选）",
  "harvestPrompt": "给采集引擎的明确中文采集指令（可选）",
  "maxPages": 1,
  "fetchDetail": false,
  "detailMaxItems": 5,
  "pluginId": "命中已安装插件的 id（仅 run_plugin 必填）",
  "refineInstruction": "数据清洗指令（仅 refine_data 必填）",
  "humanReason": "需要用户在左侧浏览器完成的操作说明（仅 ask_human 必填）"
}`;

  const compactHistory = history.slice(-8).map((m) => ({
    role: m.role,
    text: m.text.slice(0, 400),
    imageCount: m.images?.length || 0,
    resultCard: m.resultCard
      ? {
          rowCount: m.resultCard.rowCount,
          detailCount: m.resultCard.detailCount,
          url: m.resultCard.url,
        }
      : undefined,
  }));

  const compactPlugins = plugins.map((p) => ({
    id: p.id,
    name: p.name,
    defaultUrl: p.defaultUrl,
    urlPatterns: p.urlPatterns,
    hasDetail: Boolean(p.detail?.enabled),
    defaultMaxPages: p.pagination.maxPages,
    fields: p.extract.fields?.map((f) => f.label) || [],
  }));

  const regionHints = images
    .map((img) => img.regionContext)
    .filter((ctx): ctx is RegionDomContext => Boolean(ctx));

  const contextPayload = {
    browserContext,
    currentRunSummary: currentRunSummary || null,
    installedPlugins: compactPlugins,
    recentHistory: compactHistory,
    attachedImagesSummary: images.map((img) => ({
      label: img.label,
      source: img.source,
      hasRegionDom: Boolean(img.regionContext),
      regionPageUrl: img.regionContext?.pageUrl,
      regionSampleText: img.regionContext?.sampleText?.slice(0, 300),
      regionSelectors: img.regionContext?.matchedSelectors?.slice(0, 5),
    })),
    regionHints: regionHints.slice(0, 1),
    userText: userText.trim() || '请根据我发送的截图采集目标区域的数据',
  };

  const textPart = `当前上下文与用户本轮消息：\n${JSON.stringify(contextPayload, null, 2)}`;

  const visionImages = settings.useVision ? images.slice(0, 2) : [];
  const userContent =
    visionImages.length > 0
      ? [
          { type: 'text', text: textPart },
          ...visionImages.map((img) => ({
            type: 'image_url',
            image_url: { url: toImageDataUrl(img.dataUrl) },
          })),
        ]
      : textPart;

  let completion: ChatCompletionResult;
  try {
    completion = await callChatCompletion(
      settings,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      { maxTokens: 1024, temperature: 0.1 }
    );
  } catch (err) {
    if (visionImages.length > 0) {
      completion = await callChatCompletion(
        settings,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: textPart },
        ],
        { maxTokens: 1024, temperature: 0.1 }
      );
    } else {
      throw err;
    }
  }

  const parsed = extractJsonObject(completion.content) as Partial<ChatAgentPlan>;
  const validActions: ChatAgentAction[] = [
    'navigate_and_harvest',
    'enrich_detail',
    'refine_data',
    'run_plugin',
    'navigate_only',
    'ask_human',
    'reply',
  ];
  const action: ChatAgentAction = validActions.includes(parsed.action as ChatAgentAction)
    ? (parsed.action as ChatAgentAction)
    : 'reply';

  return {
    action,
    replyText:
      typeof parsed.replyText === 'string' && parsed.replyText.trim()
        ? parsed.replyText.trim()
        : '好的，正在为你处理。',
    url: typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : undefined,
    harvestPrompt:
      typeof parsed.harvestPrompt === 'string' && parsed.harvestPrompt.trim()
        ? parsed.harvestPrompt.trim()
        : undefined,
    maxPages:
      typeof parsed.maxPages === 'number' && parsed.maxPages >= 1
        ? Math.min(30, Math.floor(parsed.maxPages))
        : undefined,
    fetchDetail: typeof parsed.fetchDetail === 'boolean' ? parsed.fetchDetail : undefined,
    detailMaxItems:
      typeof parsed.detailMaxItems === 'number' && parsed.detailMaxItems >= 1
        ? Math.min(50, Math.floor(parsed.detailMaxItems))
        : undefined,
    pluginId:
      typeof parsed.pluginId === 'string' && parsed.pluginId.trim()
        ? parsed.pluginId.trim()
        : undefined,
    refineInstruction:
      typeof parsed.refineInstruction === 'string' && parsed.refineInstruction.trim()
        ? parsed.refineInstruction.trim()
        : undefined,
    humanReason:
      typeof parsed.humanReason === 'string' && parsed.humanReason.trim()
        ? parsed.humanReason.trim()
        : undefined,
    usage: completion.usage,
  };
}

export interface HarnessToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface HarnessToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface HarnessAssistantMessage {
  role: 'assistant';
  content: string | null;
  reasoning_content?: string | null;
  tool_calls?: HarnessToolCall[];
}

export type HarnessMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Array<Record<string, unknown>> }
  | HarnessAssistantMessage
  | { role: 'tool'; tool_call_id: string; content: string };

export interface HarnessStepResult {
  assistantMessage: HarnessAssistantMessage;
  usage: TokenUsage;
  finishReason?: string;
}

function messagesContainImages(messages: HarnessMessage[]): boolean {
  return messages.some(
    (m) =>
      m.role === 'user' &&
      Array.isArray(m.content) &&
      m.content.some((part) => part && typeof part === 'object' && part.type === 'image_url')
  );
}

function stripImagesFromHarnessMessages(messages: HarnessMessage[]): HarnessMessage[] {
  return messages.map((m) => {
    if (m.role !== 'user' || !Array.isArray(m.content)) return m;
    const imgCount = m.content.filter(
      (part) => part && typeof part === 'object' && part.type === 'image_url'
    ).length;
    const textParts = m.content
      .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => String(part.text));
    const fallbackNote =
      imgCount > 0
        ? `\n[系统提示：此消息原附带 ${imgCount} 张图片，但当前配置的模型接口不支持图片输入（已降级为纯文本）。若需要基于截图判断，请诚实告知用户你看不到截图内容，或通过工作台工具（如 inspect_result / list_results）查证事实，切勿凭空猜测！]`
        : '';
    return {
      role: 'user',
      content: `${textParts.join('\n')}${fallbackNote}`.trim() || '（图片附件因模型不支持识图已略去）',
    };
  });
}

/**
 * Native OpenAI Tool-Calling multi-step call with DeepSeek Thinking (`reasoning_content`) pass-through.
 * Automatically preserves `reasoning_content` + `tool_calls` for subsequent turns,
 * and gracefully retries without images if the configured model/gateway rejects `image_url`.
 */
export async function callHarnessStep(params: {
  settings: AppSettings;
  messages: HarnessMessage[];
  tools: HarnessToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}): Promise<HarnessStepResult> {
  const { settings, messages, tools, maxTokens = 4096, temperature = 0.1, signal } = params;

  if (!settings.apiBaseUrl || !settings.apiKey) {
    throw new Error('尚未配置大模型 Base URL 或 API Key，请先在右上角「设置」中填写。');
  }

  const useAnthropic = isAnthropicProtocol(settings);
  const endpoint = useAnthropic
    ? normalizeAnthropicEndpoint(settings.apiBaseUrl)
    : normalizeOpenAiEndpoint(settings.apiBaseUrl);
  const modelName = settings.model || 'deepseek-flash';

  const headers: Record<string, string> = useAnthropic
    ? {
        'Content-Type': 'application/json',
        'x-api-key': settings.apiKey,
        'anthropic-version': '2023-06-01',
      }
    : {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      };

  const invokeOnce = async (payloadMessages: HarnessMessage[]): Promise<HarnessStepResult> => {
    const body = useAnthropic
      ? buildAnthropicMessagesPayload({
          messages: payloadMessages,
          tools,
          model: modelName,
          maxTokens,
          temperature,
        })
      : {
          model: modelName,
          messages: payloadMessages,
          tools,
          tool_choice: 'auto',
          max_tokens: maxTokens,
          temperature,
        };

    if (signal?.aborted) {
      throw new Error('USER_ABORTED');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 110_000);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const resp = await fetchWithSystemProxy(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await resp.text();
      if (!resp.ok) {
        const err = new Error(`模型 API 返回错误 (${resp.status}): ${text.slice(0, 360)}`) as Error & {
          status?: number;
        };
        err.status = resp.status;
        throw err;
      }

      if (useAnthropic) {
        const parsed = parseApiJsonResponse<AnthropicRawResponse>(text, endpoint);
        return parseAnthropicResponseToHarness(parsed);
      }

      const parsed = parseApiJsonResponse<{
        choices?: Array<{
          finish_reason?: string;
          message?: {
            role?: 'assistant';
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: HarnessToolCall[];
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      }>(text, endpoint);

      const choice = parsed.choices?.[0];
      const rawMsg = choice?.message;
      if (!rawMsg) {
        throw new Error('模型未返回有效 assistant 消息');
      }

      const assistantMessage: HarnessAssistantMessage = {
        role: 'assistant',
        content: rawMsg.content ?? null,
        ...(rawMsg.reasoning_content !== undefined
          ? { reasoning_content: rawMsg.reasoning_content }
          : {}),
        ...(Array.isArray(rawMsg.tool_calls) && rawMsg.tool_calls.length > 0
          ? { tool_calls: rawMsg.tool_calls }
          : {}),
      };

      const usage: TokenUsage = {
        promptTokens: parsed.usage?.prompt_tokens ?? 0,
        completionTokens: parsed.usage?.completion_tokens ?? 0,
        totalTokens: parsed.usage?.total_tokens ?? 0,
        aiCalls: 1,
      };

      return {
        assistantMessage,
        usage,
        finishReason: choice?.finish_reason,
      };
    } catch (err) {
      if (signal?.aborted) {
        throw new Error('USER_ABORTED');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  const isTransientError = (err: unknown): boolean => {
    if (signal?.aborted) return false;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'USER_ABORTED') return false;
    const status = (err as { status?: number })?.status;
    if (status === 429 || status === 502 || status === 503 || status === 504) return true;
    return /fetch failed|ECONNRESET|ConnectionClosed|ETIMEDOUT|socket hang up|aborted|502|503|504/i.test(msg);
  };

  const invokeWithRetry = async (payloadMsgs: HarnessMessage[]): Promise<HarnessStepResult> => {
    const retryDelays = [1200, 2600, 4500];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        return await invokeOnce(payloadMsgs);
      } catch (err) {
        lastErr = err;
        if (attempt < retryDelays.length && isTransientError(err)) {
          await new Promise((r) => setTimeout(r, retryDelays[attempt]));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  };

  try {
    return await invokeWithRetry(messages);
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (messagesContainImages(messages) && (status === 400 || status === 422)) {
      try {
        return await invokeWithRetry(stripImagesFromHarnessMessages(messages));
      } catch (retryErr) {
        throw wrapFriendlyAiError(retryErr, endpoint);
      }
    }
    throw wrapFriendlyAiError(err, endpoint);
  }
}
