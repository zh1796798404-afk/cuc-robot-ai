import React, { useEffect, useState } from 'react';
import {
  Button,
  Card,
  Input,
  InputNumber,
  Popconfirm,
  Slider,
  Switch,
  Tag,
} from '@douyinfe/semi-ui-19';
import type { AppSettings } from '@shared/types';

interface SettingsViewProps {
  settings: AppSettings | null;
  embedded?: boolean;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onTestAiConnection: (
    settings: AppSettings
  ) => Promise<{ ok: boolean; message: string; latencyMs: number }>;
  onClearBrowserSession: () => Promise<void>;
}

const DEFAULT_FORM: AppSettings = {
  apiBaseUrl: '',
  apiKey: '',
  model: 'Deepseek-v4.1-Flash-1017',
  useVision: true,
  defaultMaxPages: 3,
  delayMsMin: 1200,
  delayMsMax: 2400,
  respectRobotsAdvisory: true,
  authorName: '本地用户',
};

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  embedded = false,
  onSaveSettings,
  onTestAiConnection,
  onClearBrowserSession,
}) => {
  const [form, setForm] = useState<AppSettings>(settings ?? DEFAULT_FORM);
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs: number;
  } | null>(null);
  const [isClearingSession, setIsClearingSession] = useState(false);

  useEffect(() => {
    if (settings) {
      setForm(settings);
      setIsDirty(false);
    }
  }, [settings]);

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setIsDirty(true);
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const normalizedMin = Math.max(300, Number(form.delayMsMin) || 1000);
      const normalizedMax = Math.max(normalizedMin + 200, Number(form.delayMsMax) || 2200);
      await onSaveSettings({
        ...form,
        apiBaseUrl: form.apiBaseUrl.trim(),
        apiKey: form.apiKey.trim(),
        model: form.model.trim(),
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
    setIsTesting(true);
    setTestResult(null);
    try {
      const res = await onTestAiConnection(form);
      setTestResult(res);
    } finally {
      setIsTesting(false);
    }
  };

  const handleClearSession = async () => {
    setIsClearingSession(true);
    try {
      await onClearBrowserSession();
    } finally {
      setIsClearingSession(false);
    }
  };

  const cardsContent = (
    <div className="space-y-4">
      {/* Card 1: Model Config */}
          <Card
            title="模型配置"
            headerExtraContent={
              <Button
                size="small"
                theme="light"
                type="tertiary"
                loading={isTesting}
                onClick={handleTest}
              >
                测试连接
              </Button>
            }
            style={{ borderRadius: 6 }}
          >
            <div className="space-y-4">
              {testResult && (
                <div className="flex items-center gap-2 text-[12.5px]">
                  <Tag
                    size="small"
                    type="light"
                    color={testResult.ok ? 'green' : 'red'}
                  >
                    {testResult.ok ? '连接正常' : '连接失败'}
                  </Tag>
                  <span className="text-[rgba(28,31,35,0.72)]">{testResult.message}</span>
                  {testResult.latencyMs > 0 && (
                    <span className="font-mono-code text-[12px] text-[rgba(28,31,35,0.45)]">
                      {testResult.latencyMs} ms
                    </span>
                  )}
                </div>
              )}

              <div>
                <label className="block text-[13px] font-medium text-[#1c1f23] mb-1.5">
                  API Base URL
                </label>
                <Input
                  value={form.apiBaseUrl}
                  onChange={(val) => updateField('apiBaseUrl', val)}
                  placeholder="https://api.example.com/v1"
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
                    placeholder="Deepseek-v4.1-Flash-1017"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-4 pt-1">
                <div>
                  <div className="text-[13px] font-medium text-[#1c1f23]">
                    多模态视觉截图分析
                  </div>
                  <div className="text-[12px] text-[rgba(28,31,35,0.52)] mt-0.5">
                    首次分析网页时附带首屏截图以提升字段与翻页识别率；纯文本模型可关闭。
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
          <Card title="浏览器登录态与自动切 Chrome 策略" style={{ borderRadius: 6 }}>
            <div className="space-y-4">
              {/* Approval Policy Memory: Auto-Chrome Domains */}
              <div className="space-y-2">
                <div className="text-[13px] font-medium text-[#1c1f23]">
                  已记住自动切换本机 Chrome 的网站
                </div>
                <div className="text-[12px] text-[rgba(28,31,35,0.52)]">
                  当本机 Chrome 扩展已连接时，以下网站遇风控或跑 Chrome 插件将免弹窗直接自动切换；点击标签上的 × 可随时取消记忆。
                </div>
                {(form.autoChromeDomains || []).length > 0 ? (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {(form.autoChromeDomains || []).map((domain) => (
                      <Tag
                        key={domain}
                        color="blue"
                        type="light"
                        closable
                        onClose={() => {
                          const nextDomains = (form.autoChromeDomains || []).filter(
                            (d) => d !== domain
                          );
                          setForm((prev) => ({ ...prev, autoChromeDomains: nextDomains }));
                          if (!isDirty) {
                            void onSaveSettings({ autoChromeDomains: nextDomains });
                          } else {
                            setIsDirty(true);
                          }
                        }}
                      >
                        <span className="font-mono-code text-[12px]">{domain}</span>
                      </Tag>
                    ))}
                  </div>
                ) : (
                  <div className="text-[12px] text-[rgba(28,31,35,0.4)]">
                    暂无已记住的网站（首次弹窗切换本机 Chrome 时勾选「记住该网站」即可添加）
                  </div>
                )}
              </div>

              <div
                className="flex flex-wrap items-center justify-between gap-4 pt-3"
                style={{ borderTop: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
              >
                <div className="text-[12.5px] text-[rgba(28,31,35,0.62)] leading-relaxed max-w-[460px]">
                  API Key、已安装插件、采集历史与浏览器 Cookie 均仅存储于本机。切换网站账号时可清理内置浏览器登录态。
                </div>
                <Popconfirm
                  title="确认清理内置浏览器登录态？"
                  content="清理后已登录的网站需要重新登录。"
                  okText="确认清理"
                  cancelText="取消"
                  okType="danger"
                  onConfirm={handleClearSession}
                >
                  <Button
                    type="danger"
                    theme="light"
                    loading={isClearingSession}
                  >
                    清理浏览器登录态
                  </Button>
                </Popconfirm>
              </div>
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
            <span>Mac / Windows 跨平台桌面端</span>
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
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-[#f9f9f9] overflow-hidden">
      {/* Top Standard Header Bar */}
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

      {/* Grouped Semi Settings Cards */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="max-w-[720px] mx-auto">{cardsContent}</div>
      </div>
    </div>
  );
};
