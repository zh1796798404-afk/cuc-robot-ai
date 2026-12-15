import React, { useMemo, useState } from 'react';
import {
  Button,
  Input,
  InputNumber,
  Radio,
  RadioGroup,
  Select,
  Switch,
  Tag,
} from '@douyinfe/semi-ui-19';
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconExternalOpen,
  IconLock,
  IconSetting,
  IconTickCircle,
  IconAlertCircle,
  IconBolt,
} from '@douyinfe/semi-icons';
import type { ApiProtocol, AppSettings } from '@shared/types';
import {
  CONTEXT_WINDOW_OPTIONS,
  DEEPSEEK_NOVICE_BASE_URL,
  DEEPSEEK_NOVICE_CONTEXT_TOKENS,
  DEEPSEEK_NOVICE_MODEL,
  DEEPSEEK_OFFICIAL_URL,
  DEFAULT_APP_SETTINGS,
  MODEL_PRESETS,
  type ModelPreset,
} from './modelPresets';

interface OnboardingViewProps {
  settings: AppSettings | null;
  canDismiss?: boolean;
  onDismiss?: () => void;
  onComplete: (patch: Partial<AppSettings>) => Promise<void>;
  onSkip: () => Promise<void>;
  onTestAiConnection: (
    candidate: AppSettings
  ) => Promise<{ ok: boolean; message: string; latencyMs: number }>;
  onOpenExternalUrl: (url: string) => Promise<void>;
}

type SetupMode = 'novice' | 'advanced';

export const OnboardingView: React.FC<OnboardingViewProps> = ({
  settings,
  canDismiss = false,
  onDismiss,
  onComplete,
  onSkip,
  onTestAiConnection,
  onOpenExternalUrl,
}) => {
  const base = settings ?? DEFAULT_APP_SETTINGS;
  const isAlreadyCustom =
    Boolean(base.apiKey?.trim()) &&
    (base.apiProtocol === 'anthropic' ||
      (base.apiBaseUrl && !base.apiBaseUrl.includes('api.deepseek.com')));

  const [mode, setMode] = useState<SetupMode>(isAlreadyCustom ? 'advanced' : 'novice');
  const [showGuideSteps, setShowGuideSteps] = useState(false);

  // Novice tab state (DeepSeek official 1-key flow)
  const [noviceKey, setNoviceKey] = useState<string>(
    base.apiBaseUrl.includes('api.deepseek.com') ? base.apiKey : ''
  );

  // Advanced tab state
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>(base.apiProtocol || 'openai');
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(
    base.apiBaseUrl || DEEPSEEK_NOVICE_BASE_URL
  );
  const [apiKey, setApiKey] = useState<string>(base.apiKey || '');
  const [model, setModel] = useState<string>(base.model || DEEPSEEK_NOVICE_MODEL);
  const [contextWindowTokens, setContextWindowTokens] = useState<number>(
    base.contextWindowTokens || DEEPSEEK_NOVICE_CONTEXT_TOKENS
  );
  const [useVision, setUseVision] = useState<boolean>(base.useVision ?? true);
  const [customCtxMode, setCustomCtxMode] = useState<boolean>(
    !CONTEXT_WINDOW_OPTIONS.some((o) => o.value === (base.contextWindowTokens || 131072))
  );

  const [isTesting, setIsTesting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSkipping, setIsSkipping] = useState(false);
  const [feedback, setFeedback] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);

  const isMac = useMemo(() => {
    const plat = window.__CUC_ENGINE_BOOTSTRAP__?.platform;
    if (plat) return plat === 'macos';
    return typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
  }, []);

  const buildNoviceCandidate = (): AppSettings => ({
    ...base,
    apiProtocol: 'openai',
    apiBaseUrl: DEEPSEEK_NOVICE_BASE_URL,
    apiKey: noviceKey.trim(),
    model: DEEPSEEK_NOVICE_MODEL,
    contextWindowTokens: DEEPSEEK_NOVICE_CONTEXT_TOKENS,
    useVision: true,
    onboardingCompleted: true,
  });

  const buildAdvancedCandidate = (): AppSettings => ({
    ...base,
    apiProtocol,
    apiBaseUrl: apiBaseUrl.trim().replace(/\/+$/, ''),
    apiKey: apiKey.trim(),
    model: model.trim() || DEEPSEEK_NOVICE_MODEL,
    contextWindowTokens: Math.max(16384, Math.min(2_097_152, Number(contextWindowTokens) || 131072)),
    useVision,
    onboardingCompleted: true,
  });

  const applyPreset = (preset: ModelPreset) => {
    setApiProtocol(preset.apiProtocol);
    setApiBaseUrl(preset.apiBaseUrl);
    setModel(preset.model);
    setContextWindowTokens(preset.contextWindowTokens);
    setCustomCtxMode(!CONTEXT_WINDOW_OPTIONS.some((o) => o.value === preset.contextWindowTokens));
    setUseVision(preset.useVision);
    setFeedback(null);
  };

  const switchSetupMode = (nextMode: SetupMode) => {
    if (nextMode === 'advanced' && noviceKey.trim() && !apiKey.trim()) {
      setApiKey(noviceKey.trim());
    } else if (
      nextMode === 'novice' &&
      apiKey.trim() &&
      !noviceKey.trim() &&
      apiBaseUrl.includes('api.deepseek.com')
    ) {
      setNoviceKey(apiKey.trim());
    }
    setMode(nextMode);
    setFeedback(null);
  };

  const handleNoviceVerifyAndStart = async () => {
    if (isTesting || isSaving) return;
    const trimmed = noviceKey.trim();
    if (!trimmed) {
      setFeedback({ ok: false, message: '请先粘贴从 DeepSeek 开放平台复制的 API Key（以 sk- 开头）。' });
      return;
    }
    const candidate = buildNoviceCandidate();
    setIsTesting(true);
    setFeedback(null);
    try {
      const res = await onTestAiConnection(candidate);
      setFeedback(res);
      if (res.ok) {
        setIsSaving(true);
        await onComplete({
          apiProtocol: candidate.apiProtocol,
          apiBaseUrl: candidate.apiBaseUrl,
          apiKey: candidate.apiKey,
          model: candidate.model,
          contextWindowTokens: candidate.contextWindowTokens,
          useVision: true,
          onboardingCompleted: true,
        });
      }
    } catch (err) {
      setFeedback({
        ok: false,
        message: err instanceof Error ? err.message : '连接验证失败，请检查网络或 API Key 后重试。',
      });
    } finally {
      setIsTesting(false);
      setIsSaving(false);
    }
  };

  const handleAdvancedTest = async () => {
    if (isTesting || isSaving) return;
    const candidate = buildAdvancedCandidate();
    if (!candidate.apiBaseUrl || !candidate.apiKey) {
      setFeedback({ ok: false, message: '请先填写完整的 Base URL 和 API Key。' });
      return;
    }
    setIsTesting(true);
    setFeedback(null);
    try {
      const res = await onTestAiConnection(candidate);
      setFeedback(res);
    } catch (err) {
      setFeedback({
        ok: false,
        message: err instanceof Error ? err.message : '连接测试失败，请检查接口地址与密钥。',
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleAdvancedSaveAndStart = async () => {
    if (isSaving || isTesting) return;
    const candidate = buildAdvancedCandidate();
    if (!candidate.apiBaseUrl || !candidate.apiKey || !candidate.model) {
      setFeedback({ ok: false, message: '请完整填写 Base URL、API Key 与模型名称。' });
      return;
    }
    setIsSaving(true);
    setFeedback(null);
    try {
      await onComplete({
        apiProtocol: candidate.apiProtocol,
        apiBaseUrl: candidate.apiBaseUrl,
        apiKey: candidate.apiKey,
        model: candidate.model,
        contextWindowTokens: candidate.contextWindowTokens,
        useVision: candidate.useVision,
        onboardingCompleted: true,
      });
    } catch (err) {
      setFeedback({
        ok: false,
        message: err instanceof Error ? err.message : '保存配置失败，请重试。',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleSkipNow = async () => {
    if (isSkipping) return;
    setIsSkipping(true);
    try {
      await onSkip();
    } finally {
      setIsSkipping(false);
    }
  };

  const endpointPreview =
    apiProtocol === 'anthropic'
      ? `${(apiBaseUrl || 'https://api.deepseek.com/anthropic').replace(/\/+$/, '')}${
          (apiBaseUrl || '').trim().endsWith('/messages')
            ? ''
            : (apiBaseUrl || '').trim().endsWith('/v1')
              ? '/messages'
              : '/v1/messages'
        }`
      : `${(apiBaseUrl || 'https://api.deepseek.com').replace(/\/+$/, '')}${
          (apiBaseUrl || '').trim().endsWith('/chat/completions')
            ? ''
            : (apiBaseUrl || '').trim().endsWith('/v1')
              ? '/chat/completions'
              : '/v1/chat/completions'
        }`;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#f7f8fa] text-[#1c1f23] select-none">
      {/* Subtle Draggable Window Top Strip */}
      <div
        data-tauri-drag-region=""
        className={`h-[44px] shrink-0 flex items-center justify-between pr-4 app-drag ${
          isMac ? 'pl-[80px]' : 'pl-4'
        }`}
      >
        <div className="flex items-center gap-2 app-no-drag">
          <img
            src="./app-icon.png"
            alt="cuc robot AI版"
            className="h-5 w-5 rounded-[5px] object-cover"
          />
          <span className="text-[13px] font-semibold text-[#1c1f23]">cuc robot AI版</span>
          <span className="text-[11px] font-mono-code px-1.5 py-[2px] rounded-[4px] bg-[rgba(28,31,35,0.06)] text-[rgba(28,31,35,0.58)]">
            v1.0beta
          </span>
        </div>

        {canDismiss && onDismiss && (
          <Button
            theme="borderless"
            type="tertiary"
            size="small"
            icon={<IconClose />}
            onClick={onDismiss}
            className="app-no-drag"
          >
            返回工作台
          </Button>
        )}
      </div>

      {/* Centered Clean Setup Card (my-auto prevents top clipping on smaller/HiDPI Windows screens) */}
      <div className="flex-1 overflow-y-auto px-5 py-4 flex flex-col">
        <div className="w-full max-w-[580px] mx-auto my-auto">
          {/* Welcome Header */}
          <div className="text-center mb-4">
            <div className="inline-flex items-center justify-center mb-2.5">
              <img
                src="./app-icon.png"
                alt="cuc robot AI版"
                className="h-11 w-11 rounded-[11px] object-cover shadow-sm"
              />
            </div>
            <h1 className="text-[21px] font-semibold tracking-[-0.02em] text-[#1c1f23] m-0">
              欢迎使用 cuc robot AI版
            </h1>
            <p className="text-[13px] text-[rgba(28,31,35,0.62)] mt-1 mb-0">
              配置好 AI 密钥即可对话采集任意中英文网页，一次跑通后沉淀为 0-Token 本地插件
            </p>
          </div>

          {/* Main Elevated Semi Card */}
          <div
            className="bg-white rounded-[12px] shadow-[0_6px_28px_rgba(28,31,35,0.06)] overflow-hidden"
            style={{ border: '1px solid rgba(28, 31, 35, 0.08)' }}
          >
            {/* Mode Switcher Header */}
            <div
              className="px-6 py-3.5 bg-[#fafbfc] flex items-center justify-between gap-3"
              style={{ borderBottom: '1px solid rgba(28, 31, 35, 0.07)' }}
            >
              <RadioGroup
                type="button"
                buttonSize="middle"
                value={mode}
                onChange={(e) => switchSetupMode(e.target.value as SetupMode)}
              >
                <Radio value="novice">
                  <span className="inline-flex items-center gap-1.5">
                    <IconBolt size="small" />
                    <span>新手快速上手（推荐）</span>
                  </span>
                </Radio>
                <Radio value="advanced">
                  <span className="inline-flex items-center gap-1.5">
                    <IconSetting size="small" />
                    <span>高级自定义配置</span>
                  </span>
                </Radio>
              </RadioGroup>

              <Tag size="small" color="blue" type="light">
                {mode === 'novice' ? 'DeepSeek 官方' : apiProtocol === 'anthropic' ? 'Anthropic 协议' : 'OpenAI 协议'}
              </Tag>
            </div>

            {/* Card Body */}
            <div className="p-6">
              {mode === 'novice' ? (
                <div className="space-y-5">
                  {/* Step 1: Go to DeepSeek Platform */}
                  <div
                    className="rounded-[8px] bg-[#f8fafc] p-4"
                    style={{ border: '1px solid rgba(0, 100, 250, 0.12)' }}
                  >
                    <div className="flex items-start gap-3">
                      <span className="h-5 w-5 rounded-full bg-[#0064fa] text-white text-[11.5px] font-semibold flex items-center justify-center shrink-0 mt-0.5">
                        1
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="text-[14px] font-semibold text-[#1c1f23]">
                          获取 DeepSeek API Key
                        </div>
                        <p className="text-[12.5px] text-[rgba(28,31,35,0.65)] mt-1 mb-3 leading-relaxed">
                          前往 DeepSeek 官方开放平台登录，微信或支付宝充值 10 元即可跑数百次采集；沉淀 0-Token 插件后长期免费复用。
                        </p>
                        <div className="flex flex-wrap items-center gap-2.5">
                          <Button
                            theme="light"
                            type="primary"
                            size="small"
                            icon={<IconExternalOpen />}
                            onClick={() => void onOpenExternalUrl(DEEPSEEK_OFFICIAL_URL)}
                          >
                            打开 DeepSeek 开放平台创建 Key
                          </Button>
                          <button
                            type="button"
                            onClick={() => setShowGuideSteps((v) => !v)}
                            className="inline-flex items-center gap-1 text-[12px] text-[rgba(28,31,35,0.6)] hover:text-[#0064fa] bg-transparent border-0 cursor-pointer p-1"
                          >
                            {showGuideSteps ? <IconChevronDown size="small" /> : <IconChevronRight size="small" />}
                            <span>3 步申请教程</span>
                          </button>
                        </div>

                        {showGuideSteps && (
                          <ol className="mt-3 mb-0 pl-4 space-y-1.5 text-[12px] text-[rgba(28,31,35,0.72)] leading-relaxed">
                            <li>点击上方按钮进入 DeepSeek 开放平台，使用手机号或微信登录。</li>
                            <li>在左侧菜单「充值」中按需充值（首次建议充 10 元，余额永不过期）。</li>
                            <li>在左侧菜单「API keys」点击「创建 API key」，复制生成的 <span className="font-mono-code">sk-...</span> 粘贴到下方即可。</li>
                          </ol>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Step 2: Paste API Key */}
                  <div className="space-y-2.5">
                    <div className="flex items-center gap-2.5">
                      <span className="h-5 w-5 rounded-full bg-[#0064fa] text-white text-[11.5px] font-semibold flex items-center justify-center shrink-0">
                        2
                      </span>
                      <label className="text-[14px] font-semibold text-[#1c1f23]">
                        粘贴你的 DeepSeek API Key
                      </label>
                    </div>
                    <div className="pl-[30px] space-y-2">
                      <Input
                        mode="password"
                        size="large"
                        value={noviceKey}
                        onChange={(val) => {
                          setNoviceKey(val);
                          setFeedback(null);
                        }}
                        onEnterPress={() => void handleNoviceVerifyAndStart()}
                        placeholder="sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                        autoFocus
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[rgba(28,31,35,0.56)]">
                        <span className="inline-flex items-center gap-1.5">
                          <IconTickCircle size="small" style={{ color: '#0064fa' }} />
                          <span>
                            自动匹配官方模型{' '}
                            <span className="font-mono-code font-medium text-[#1c1f23]">
                              {DEEPSEEK_NOVICE_MODEL}
                            </span>
                            （V4.1-Flash-1214 · 128K · 原生识图）
                          </span>
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 text-[11.5px] text-[rgba(28,31,35,0.48)]">
                        <IconLock size="small" />
                        <span>API Key 仅保存在本机配置文件，直连官方接口，不经过任何第三方中转。</span>
                      </div>
                    </div>
                  </div>

                  {/* Feedback Banner */}
                  {feedback && (
                    <div
                      className={`rounded-[8px] px-3.5 py-2.5 text-[12.5px] flex items-start gap-2 ${
                        feedback.ok
                          ? 'bg-[#f0fdf4] text-[#15803d]'
                          : 'bg-[#fef2f2] text-[#b91c1c]'
                      }`}
                      style={{
                        border: feedback.ok
                          ? '1px solid rgba(21, 128, 61, 0.2)'
                          : '1px solid rgba(185, 28, 28, 0.2)',
                      }}
                    >
                      {feedback.ok ? (
                        <IconTickCircle className="shrink-0 mt-0.5" />
                      ) : (
                        <IconAlertCircle className="shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0 flex-1 break-all leading-relaxed">
                        {feedback.message}
                      </div>
                    </div>
                  )}

                  {/* Step 3: Primary Verify & Enter CTA */}
                  <div className="pl-[30px] pt-1">
                    <Button
                      theme="solid"
                      type="primary"
                      size="large"
                      block
                      loading={isTesting || isSaving}
                      onClick={() => void handleNoviceVerifyAndStart()}
                    >
                      {isTesting ? '正在验证 DeepSeek 连接...' : '验证连接并开始使用'}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Quick Provider Presets */}
                  <div>
                    <div className="text-[12px] font-medium text-[rgba(28,31,35,0.58)] mb-2">
                      快捷预设（点击一键填充）
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {MODEL_PRESETS.map((preset) => (
                        <Button
                          key={preset.id}
                          size="small"
                          theme="light"
                          type="tertiary"
                          onClick={() => applyPreset(preset)}
                        >
                          {preset.label}
                        </Button>
                      ))}
                    </div>
                  </div>

                  {/* Protocol Switcher */}
                  <div>
                    <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                      接口协议
                    </label>
                    <RadioGroup
                      type="button"
                      buttonSize="middle"
                      value={apiProtocol}
                      onChange={(e) => {
                        setApiProtocol(e.target.value as ApiProtocol);
                        setFeedback(null);
                      }}
                    >
                      <Radio value="openai">OpenAI 兼容协议 (Chat Completions)</Radio>
                      <Radio value="anthropic">Anthropic 兼容协议 (Messages API)</Radio>
                    </RadioGroup>
                  </div>

                  {/* Base URL */}
                  <div>
                    <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                      API Base URL
                    </label>
                    <Input
                      value={apiBaseUrl}
                      onChange={(val) => {
                        setApiBaseUrl(val);
                        setFeedback(null);
                      }}
                      placeholder={
                        apiProtocol === 'anthropic'
                          ? 'https://api.deepseek.com/anthropic'
                          : 'https://api.deepseek.com'
                      }
                    />
                    <div className="text-[11.5px] font-mono-code text-[rgba(28,31,35,0.45)] mt-1 truncate">
                      实际请求地址：{endpointPreview}
                    </div>
                  </div>

                  {/* API Key + Model */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                        API Key
                      </label>
                      <Input
                        mode="password"
                        value={apiKey}
                        onChange={(val) => {
                          setApiKey(val);
                          setFeedback(null);
                        }}
                        placeholder="sk-..."
                      />
                    </div>
                    <div>
                      <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                        模型名称
                      </label>
                      <Input
                        value={model}
                        onChange={(val) => {
                          setModel(val);
                          setFeedback(null);
                        }}
                        placeholder="deepseek-flash"
                      />
                    </div>
                  </div>

                  {/* Context Window + Vision */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 items-start">
                    <div>
                      <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                        模型上下文窗口 (Tokens)
                      </label>
                      <Select
                        style={{ width: '100%' }}
                        value={customCtxMode ? 'custom' : String(contextWindowTokens)}
                        onChange={(val) => {
                          if (val === 'custom') {
                            setCustomCtxMode(true);
                          } else {
                            setCustomCtxMode(false);
                            setContextWindowTokens(Number(val) || 131072);
                          }
                        }}
                      >
                        {CONTEXT_WINDOW_OPTIONS.map((opt) => (
                          <Select.Option key={opt.value} value={String(opt.value)}>
                            {opt.label}
                          </Select.Option>
                        ))}
                        <Select.Option value="custom">自定义数值...</Select.Option>
                      </Select>
                      {customCtxMode && (
                        <InputNumber
                          className="mt-2"
                          style={{ width: '100%' }}
                          min={16384}
                          max={2097152}
                          step={8192}
                          value={contextWindowTokens}
                          onChange={(v) => setContextWindowTokens(Number(v) || 131072)}
                        />
                      )}
                      <div className="text-[11.5px] text-[rgba(28,31,35,0.48)] mt-1">
                        自动调节历史快照与视觉截图保留量
                      </div>
                    </div>

                    <div className="pt-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-medium text-[#1c1f23]">
                          多模态视觉识图
                        </span>
                        <Switch
                          checked={useVision}
                          onChange={(checked) => setUseVision(checked)}
                        />
                      </div>
                      <div className="text-[11.5px] text-[rgba(28,31,35,0.48)] mt-1.5 leading-relaxed">
                        开启后 Agent 可直接查看网页截图与框选区域；若使用纯文本模型请关闭。
                      </div>
                    </div>
                  </div>

                  {/* Feedback Banner */}
                  {feedback && (
                    <div
                      className={`rounded-[8px] px-3.5 py-2.5 text-[12.5px] flex items-start gap-2 ${
                        feedback.ok
                          ? 'bg-[#f0fdf4] text-[#15803d]'
                          : 'bg-[#fef2f2] text-[#b91c1c]'
                      }`}
                      style={{
                        border: feedback.ok
                          ? '1px solid rgba(21, 128, 61, 0.2)'
                          : '1px solid rgba(185, 28, 28, 0.2)',
                      }}
                    >
                      {feedback.ok ? (
                        <IconTickCircle className="shrink-0 mt-0.5" />
                      ) : (
                        <IconAlertCircle className="shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0 flex-1 break-all leading-relaxed">
                        {feedback.message}
                      </div>
                    </div>
                  )}

                  {/* Advanced Actions */}
                  <div className="flex items-center justify-end gap-2.5 pt-2">
                    <Button
                      theme="light"
                      type="tertiary"
                      loading={isTesting}
                      onClick={() => void handleAdvancedTest()}
                    >
                      测试连接
                    </Button>
                    <Button
                      theme="solid"
                      type="primary"
                      loading={isSaving}
                      onClick={() => void handleAdvancedSaveAndStart()}
                    >
                      保存配置并进入工作台
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* Footer Secondary Links */}
            <div
              className="px-6 py-3 bg-[#fafbfc] flex flex-wrap items-center justify-between gap-2 text-[12px]"
              style={{ borderTop: '1px solid rgba(28, 31, 35, 0.06)' }}
            >
              {mode === 'novice' ? (
                <button
                  type="button"
                  onClick={() => switchSetupMode('advanced')}
                  className="text-[rgba(28,31,35,0.6)] hover:text-[#0064fa] bg-transparent border-0 cursor-pointer p-0"
                >
                  使用中转网关、Anthropic 或本地 Ollama？切换高级配置
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => switchSetupMode('novice')}
                  className="text-[rgba(28,31,35,0.6)] hover:text-[#0064fa] bg-transparent border-0 cursor-pointer p-0"
                >
                  返回 DeepSeek 官方 3 步快速配置
                </button>
              )}

              <button
                type="button"
                disabled={isSkipping}
                onClick={() => void handleSkipNow()}
                className="text-[rgba(28,31,35,0.52)] hover:text-[#1c1f23] bg-transparent border-0 cursor-pointer p-0"
              >
                {isSkipping ? '正在进入...' : '暂不配置，先用 0-Token 本地插件体验'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
