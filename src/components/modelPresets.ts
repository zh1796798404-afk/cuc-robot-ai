import type { ApiProtocol, AppSettings } from '@shared/types';

export interface ModelPreset {
  id: string;
  label: string;
  apiProtocol: ApiProtocol;
  apiBaseUrl: string;
  model: string;
  contextWindowTokens: number;
  useVision: boolean;
}

export const DEEPSEEK_OFFICIAL_URL = 'https://platform.deepseek.com/api_keys';
export const DEEPSEEK_NOVICE_BASE_URL = 'https://api.deepseek.com';
export const DEEPSEEK_NOVICE_MODEL = 'deepseek-flash';
export const DEEPSEEK_NOVICE_CONTEXT_TOKENS = 131072;

export const MODEL_PRESETS: ModelPreset[] = [
  {
    id: 'deepseek-openai',
    label: 'DeepSeek 官方',
    apiProtocol: 'openai',
    apiBaseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    contextWindowTokens: 131072,
    useVision: true,
  },
  {
    id: 'deepseek-anthropic',
    label: 'DeepSeek (Anthropic)',
    apiProtocol: 'anthropic',
    apiBaseUrl: 'https://api.deepseek.com/anthropic',
    model: 'deepseek-flash',
    contextWindowTokens: 131072,
    useVision: true,
  },
  {
    id: 'deepseek-pro',
    label: 'DeepSeek V4 Pro',
    apiProtocol: 'openai',
    apiBaseUrl: 'https://api.deepseek.com',
    model: 'deepseek-v4-pro',
    contextWindowTokens: 131072,
    useVision: true,
  },
  {
    id: 'anthropic-official',
    label: 'Anthropic 官方',
    apiProtocol: 'anthropic',
    apiBaseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-5',
    contextWindowTokens: 200000,
    useVision: true,
  },
  {
    id: 'local-ollama',
    label: '本机 Ollama',
    apiProtocol: 'openai',
    apiBaseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:14b',
    contextWindowTokens: 65536,
    useVision: false,
  },
];

export const CONTEXT_WINDOW_OPTIONS: Array<{ value: number; label: string; desc: string }> = [
  { value: 65536, label: '64K (65,536)', desc: '轻量化 · 节省 Token' },
  { value: 131072, label: '128K (131,072 · 推荐)', desc: 'DeepSeek 官方默认窗口' },
  { value: 200000, label: '200K (200,000)', desc: 'Claude / 长网页深度分析' },
  { value: 262144, label: '256K (262,144)', desc: '多步复杂长程任务' },
  { value: 1048576, label: '1M (1,048,576)', desc: '超长上下文模型' },
];

export const DEFAULT_APP_SETTINGS: AppSettings = {
  apiProtocol: 'openai',
  apiBaseUrl: DEEPSEEK_NOVICE_BASE_URL,
  apiKey: '',
  model: DEEPSEEK_NOVICE_MODEL,
  contextWindowTokens: DEEPSEEK_NOVICE_CONTEXT_TOKENS,
  onboardingCompleted: false,
  useVision: true,
  defaultMaxPages: 3,
  delayMsMin: 1200,
  delayMsMax: 2400,
  respectRobotsAdvisory: true,
  authorName: '本地用户',
};

export function formatContextWindowLabel(tokens?: number): string {
  const n = Number(tokens) || 131072;
  if (n >= 1_000_000) return `${Math.round((n / 1_048_576) * 10) / 10}M`;
  if (n === 200_000) return '200K';
  return `${Math.round(n / 1024)}K`;
}
