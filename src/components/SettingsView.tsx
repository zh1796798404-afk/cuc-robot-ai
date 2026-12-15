import React, { useEffect, useState } from 'react';
import {
  Button,
  Card,
  Input,
  InputNumber,
  Modal,
  Radio,
  RadioGroup,
  Select,
  Slider,
  Switch,
  Tag,
} from '@douyinfe/semi-ui-19';
import { IconExternalOpen, IconBolt } from '@douyinfe/semi-icons';
import type { ApiProtocol, AppSettings } from '@shared/types';
import {
  CONTEXT_WINDOW_OPTIONS,
  DEEPSEEK_OFFICIAL_URL,
  DEFAULT_APP_SETTINGS,
  MODEL_PRESETS,
  type ModelPreset,
} from './modelPresets';

interface SettingsViewProps {
  settings: AppSettings | null;
  embedded?: boolean;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onTestAiConnection: (
    settings: AppSettings
  ) => Promise<{ ok: boolean; message: string; latencyMs: number }>;
  onClearBrowserSession: () => Promise<void>;
  onOpenOnboarding?: () => void;
  onOpenExternalUrl?: (url: string) => Promise<void>;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  embedded = false,
  onSaveSettings,
  onTestAiConnection,
  onClearBrowserSession,
  onOpenOnboarding,
  onOpenExternalUrl,
}) => {
  const [form, setForm] = useState<AppSettings>(settings ?? DEFAULT_APP_SETTINGS);
  const [customCtxMode, setCustomCtxMode] = useState<boolean>(
    !CONTEXT_WINDOW_OPTIONS.some((o) => o.value === (settings?.contextWindowTokens || 131072))
  );
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs: number;
  } | null>(null);
  const [isClearingSession, setIsClearingSession] = useState(false);
  const [confirmClearSessionOpen, setConfirmClearSessionOpen] = useState(false);

  useEffect(() => {
    if (settings) {
      setForm(settings);
      setCustomCtxMode(
        !CONTEXT_WINDOW_OPTIONS.some((o) => o.value === (settings.contextWindowTokens || 131072))
      );
      setIsDirty(false);
    }
  }, [settings]);

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setIsDirty(true);
  };

  const applyPreset = (preset: ModelPreset) => {
    setForm((prev) => ({
      ...prev,
      apiProtocol: preset.apiProtocol,
      apiBaseUrl: preset.apiBaseUrl,
      model: preset.model,
      contextWindowTokens: preset.contextWindowTokens,
      useVision: preset.useVision,
    }));
    setCustomCtxMode(!CONTEXT_WINDOW_OPTIONS.some((o) => o.value === preset.contextWindowTokens));
    setIsDirty(true);
    setTestResult(null);
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const normalizedMin = Math.max(300, Number(form.delayMsMin) || 1000);
      const normalizedMax = Math.max(normalizedMin + 200, Number(form.delayMsMax) || 2200);
      const normalizedCtx = Math.max(
        16384,
        Math.min(2_097_152, Number(form.contextWindowTokens) || 131072)
      );
      await onSaveSettings({
        ...form,
        apiProtocol: form.apiProtocol === 'anthropic' ? 'anthropic' : 'openai',
        apiBaseUrl: form.apiBaseUrl.trim(),
        apiKey: form.apiKey.trim(),
        model: form.model.trim(),
        contextWindowTokens: normalizedCtx,
        authorName: form.authorName.trim() || '本地用户',
        delayMsMin: normalizedMin,
        delayMsMax: normalizedMax,
      });
      setIsDirty(false);
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    if (isTesting) return;
    setIsTesting(true);
    setTestResult(null);
    try {
      const res = await onTestAiConnection(form);
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : '测试连接失败，请检查配置后重试',
        latencyMs: 0,
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleClearSession = async () => {
    if (isClearingSession) return;
    setIsClearingSession(true);
    try {
      await onClearBrowserSession();
      setConfirmClearSessionOpen(false);
    } finally {
      setIsClearingSession(false);
    }
  };

  const clearSessionModal = (
    <Modal
      visible={confirmClearSessionOpen}
      motion={false}
      title="确认清理内置浏览器登录态？"
      width={420}
      centered
      maskClosable={!isClearingSession}
      closable={!isClearingSession}
      onCancel={() => {
        if (!isClearingSession) setConfirmClearSessionOpen(false);
      }}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            theme="light"
            type="tertiary"
            disabled={isClearingSession}
            onClick={() => setConfirmClearSessionOpen(false)}
          >
            取消
          </Button>
          <Button
            theme="solid"
            type="danger"
            loading={isClearingSession}
            onClick={() => void handleClearSession()}
          >
            确认清理
          </Button>
        </div>
      }
    >
      <div className="text-[13px] leading-[1.6] text-[rgba(28,31,35,0.72)]">
        清理后已登录的网站 Cookie 与缓存将被清空，下次访问需重新登录。
      </div>
    </Modal>
  );

  const cardsContent = (
    <div className="space-y-4">
      {/* Card 1: Model Config */}
      <Card
        title="模型与协议配置"
        headerExtraContent={
          <div className="flex items-center gap-1.5">
            {onOpenOnboarding && (
              <Button
                size="small"
                theme="light"
                type="primary"
                icon={<IconBolt />}
                onClick={onOpenOnboarding}
              >
                新手引导
              </Button>
            )}
            <Button
              size="small"
              theme="light"
              type="tertiary"
              loading={isTesting}
              onClick={handleTest}
            >
              测试连接
            </Button>
          </div>
        }
        style={{ borderRadius: 6 }}
      >
        <div className="space-y-4">
          {testResult && (
            <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
              <Tag
                size="small"
                type="light"
                color={testResult.ok ? 'green' : 'red'}
              >
                {testResult.ok ? '连接正常' : '连接失败'}
              </Tag>
              <span className="text-[rgba(28,31,35,0.72)] break-all">{testResult.message}</span>
              {testResult.latencyMs > 0 && (
                <span className="font-mono-code text-[12px] text-[rgba(28,31,35,0.45)]">
                  {testResult.latencyMs} ms
                </span>
              )}
            </div>
          )}

          {/* Quick Provider Presets + DeepSeek Key shortcut */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="text-[12px] font-medium text-[rgba(28,31,35,0.58)]">
                常用服务商一键填充
              </span>
              {onOpenExternalUrl && (
                <button
                  type="button"
                  onClick={() => void onOpenExternalUrl(DEEPSEEK_OFFICIAL_URL)}
                  className="inline-flex items-center gap-1 text-[12px] text-[#0064fa] hover:underline bg-transparent border-0 cursor-pointer p-0"
                >
                  <span>申请 DeepSeek Key</span>
                  <IconExternalOpen size="small" />
                </button>
              )}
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

          {/* Protocol */}
          <div>
            <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
              接口协议
            </label>
            <RadioGroup
              type="button"
              buttonSize="small"
              value={form.apiProtocol || 'openai'}
              onChange={(e) => updateField('apiProtocol', e.target.value as ApiProtocol)}
            >
              <Radio value="openai">OpenAI 兼容 (Chat Completions)</Radio>
              <Radio value="anthropic">Anthropic 兼容 (Messages API)</Radio>
            </RadioGroup>
          </div>

          <div>
            <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
              API Base URL
            </label>
            <Input
              value={form.apiBaseUrl}
              onChange={(val) => updateField('apiBaseUrl', val)}
              placeholder={
                form.apiProtocol === 'anthropic'
                  ? 'https://api.deepseek.com/anthropic'
                  : 'https://api.deepseek.com'
              }
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                API Key
              </label>
              <Input
                mode="password"
                value={form.apiKey}
                onChange={(val) => updateField('apiKey', val)}
                placeholder="sk-..."
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                模型名称
              </label>
              <Input
                value={form.model}
                onChange={(val) => updateField('model', val)}
                placeholder="deepseek-flash"
              />
            </div>
          </div>

          {/* Context Window */}
          <div>
            <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
              模型上下文窗口 (Tokens)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
              <Select
                style={{ width: '100%' }}
                value={customCtxMode ? 'custom' : String(form.contextWindowTokens || 131072)}
                onChange={(val) => {
                  if (val === 'custom') {
                    setCustomCtxMode(true);
                  } else {
                    setCustomCtxMode(false);
                    updateField('contextWindowTokens', Number(val) || 131072);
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
              {customCtxMode ? (
                <InputNumber
                  min={16384}
                  max={2097152}
                  step={8192}
                  value={form.contextWindowTokens || 131072}
                  onChange={(v) => updateField('contextWindowTokens', Number(v) || 131072)}
                  style={{ width: '100%' }}
                />
              ) : (
                <div className="text-[12px] text-[rgba(28,31,35,0.52)]">
                  自动匹配长程任务的快照与视觉截图保留预算
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 pt-1">
            <div>
              <div className="text-[13px] font-medium text-[#1c1f23]">
                自动附带网页实时截图（视觉辅助采集）
              </div>
              <div className="text-[12px] text-[rgba(28,31,35,0.52)] mt-0.5">
                AI 观察网页时自动截屏以提升版面与翻页识别率（纯文本模型可关闭）；你在对话中手动粘贴或上传的图片会始终自动识别。
              </div>
            </div>
            <Switch
              checked={form.useVision}
              onChange={(checked) => updateField('useVision', checked)}
            />
          </div>
        </div>
      </Card>

      {/* Card 2: Harvest Preferences */}
      <Card title="采集偏好" style={{ borderRadius: 6 }}>
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div>
              <div className="flex items-center justify-between text-[13px] mb-1.5">
                <span className="font-medium text-[#1c1f23]">默认最大翻页数</span>
                <span className="font-mono-code text-[#1c1f23]">
                  {form.defaultMaxPages} 页
                </span>
              </div>
              <Slider
                min={1}
                max={15}
                value={form.defaultMaxPages}
                onChange={(v) =>
                  typeof v === 'number' && updateField('defaultMaxPages', v)
                }
              />
            </div>

            <div>
              <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                插件默认作者署名
              </label>
              <Input
                value={form.authorName}
                onChange={(val) => updateField('authorName', val)}
                placeholder="本地用户"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                翻页延迟下限 (ms)
              </label>
              <InputNumber
                min={300}
                max={15000}
                step={100}
                value={form.delayMsMin}
                onChange={(v) => updateField('delayMsMin', Number(v) || 1000)}
                style={{ width: '100%' }}
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                翻页延迟上限 (ms)
              </label>
              <InputNumber
                min={500}
                max={20000}
                step={100}
                value={form.delayMsMax}
                onChange={(v) => updateField('delayMsMax', Number(v) || 2200)}
                style={{ width: '100%' }}
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 pt-1">
            <div>
              <div className="text-[13px] font-medium text-[#1c1f23]">
                温和限速与站点提示
              </div>
              <div className="text-[12px] text-[rgba(28,31,35,0.52)] mt-0.5">
                翻页期间自动随机延时，并尊重站点 robots 建议。
              </div>
            </div>
            <Switch
              checked={form.respectRobotsAdvisory}
              onChange={(checked) => updateField('respectRobotsAdvisory', checked)}
            />
          </div>
        </div>
      </Card>

      {/* Card 3: Browser Session & Local Data */}
      <Card title="浏览器登录态与本机数据" style={{ borderRadius: 6 }}>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="text-[12.5px] text-[rgba(28,31,35,0.62)] leading-relaxed max-w-[460px]">
            API Key、已安装插件、采集历史与浏览器 Cookie 均仅存储于本机。切换网站账号时可清理内置浏览器登录态。
          </div>
          <Button
            type="danger"
            theme="light"
            loading={isClearingSession}
            onClick={() => setConfirmClearSessionOpen(true)}
          >
            清理浏览器登录态
          </Button>
        </div>
      </Card>

      {/* Compact About Strip */}
      <div className="flex items-center justify-between px-1 pt-1 text-[12px] text-[rgba(28,31,35,0.52)]">
        <div className="flex items-center gap-2">
          <img
            src="./app-icon.png"
            alt="cuc robot AI版"
            className="h-5 w-5 rounded-[5px] object-cover"
          />
          <span className="font-medium text-[#1c1f23]">cuc robot AI版</span>
          <span className="font-mono-code">v1.0beta</span>
        </div>
        <span>Mac (WKWebView) / Windows (Edge WebView2)</span>
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div className="space-y-4">
        <div
          className="flex items-center justify-between gap-2 pb-3"
          style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
        >
          <span className="text-[12.5px] text-[rgba(28,31,35,0.58)]">
            所有配置与登录态仅存于本机
          </span>
          <Button
            size="small"
            theme="solid"
            type="primary"
            loading={isSaving}
            disabled={!isDirty}
            onClick={handleSave}
          >
            {isDirty ? '保存设置' : '已保存'}
          </Button>
        </div>
        {cardsContent}
        {clearSessionModal}
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-[#f9f9f9] overflow-hidden">
      <header
        className="shrink-0 bg-white px-6 pt-6 pb-4"
        style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
      >
        <div className="max-w-[720px] mx-auto flex items-center justify-between gap-3 app-no-drag">
          <h1 className="text-[20px] font-semibold text-[#1c1f23] m-0">设置</h1>
          <Button
            theme="solid"
            type="primary"
            loading={isSaving}
            disabled={!isDirty}
            onClick={handleSave}
          >
            {isDirty ? '保存设置' : '已保存'}
          </Button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="max-w-[720px] mx-auto">{cardsContent}</div>
      </div>
      {clearSessionModal}
    </div>
  );
};
