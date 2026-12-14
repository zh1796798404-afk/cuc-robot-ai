import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Tag, Tooltip } from '@douyinfe/semi-ui-19';
import {
  IconArrowLeft,
  IconArrowRight,
  IconBolt,
  IconCamera,
  IconCopy,
  IconCrop,
  IconExternalOpen,
  IconFile,
  IconGlobeStroke,
  IconLink,
  IconLock,
  IconMinus,
  IconPlus,
  IconRefresh,
} from '@douyinfe/semi-icons';
import type {
  BrowserBounds,
  BrowserEngineMode,
  BrowserState,
  ChromeBridgeStatus,
  WebHarvesterPlugin,
} from '@shared/types';
import { findMatchingPlugins } from '@shared/pluginSchema';
import { normalizeUrlInput } from './types';

interface BrowserStagePaneProps {
  browserState: BrowserState;
  browserVisible: boolean;
  engineStatus: ChromeBridgeStatus;
  chromePreviewUrl: string | null;
  isRefreshingPreview: boolean;
  plugins: WebHarvesterPlugin[];
  regionCaptureActive: boolean;
  isCapturingViewport: boolean;
  isBusy: boolean;
  onSyncBounds: (bounds: BrowserBounds) => void;
  onNavigate: (url: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onSetZoom: (factor: number) => void;
  onStartRegionCapture: () => void;
  onCancelRegionCapture: () => void;
  onCaptureViewport: () => void;
  onRunPlugin: (plugin: WebHarvesterPlugin, url?: string) => void;
  onSwitchEngineMode: (mode: BrowserEngineMode) => void;
  onOpenChromeExtensionDir: () => void;
  onActivateChromeApp: () => void;
  onRefreshChromePreview: () => void;
  onCopyText: (text: string, label?: string) => void;
}

const QUICK_SITES = [
  { label: '联合早报', url: 'https://www.zaobao.com/realtime' },
  { label: '小红书', url: 'https://www.xiaohongshu.com/explore' },
  { label: '微博热搜', url: 'https://s.weibo.com/top/summary' },
] as const;

export const BrowserStagePane: React.FC<BrowserStagePaneProps> = ({
  browserState,
  browserVisible,
  engineStatus,
  chromePreviewUrl,
  isRefreshingPreview,
  plugins,
  regionCaptureActive,
  isCapturingViewport,
  isBusy,
  onSyncBounds,
  onNavigate,
  onBack,
  onForward,
  onReload,
  onSetZoom,
  onStartRegionCapture,
  onCancelRegionCapture,
  onCaptureViewport,
  onRunPlugin,
  onSwitchEngineMode,
  onOpenChromeExtensionDir,
  onActivateChromeApp,
  onRefreshChromePreview,
  onCopyText,
}) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lastBoundsRef = useRef<string>('');

  const isChromeMode = engineStatus.mode === 'chrome_extension';
  const isChromeConnected = engineStatus.connected;

  const effectiveUrl = isChromeMode
    ? engineStatus.activeTabUrl || browserState.url || ''
    : browserState.url;
  const effectiveTitle = isChromeMode
    ? engineStatus.activeTabTitle || browserState.title || ''
    : browserState.title;

  const hasRealPage = Boolean(
    effectiveUrl &&
      effectiveUrl !== 'about:blank' &&
      !effectiveUrl.startsWith('chrome://')
  );

  const [addressInput, setAddressInput] = useState(hasRealPage ? effectiveUrl : '');
  const [addressFocused, setAddressFocused] = useState(false);
  const [launchUrl, setLaunchUrl] = useState('');

  useEffect(() => {
    if (!addressFocused) {
      setAddressInput(hasRealPage ? effectiveUrl : '');
    }
  }, [effectiveUrl, hasRealPage, addressFocused]);

  const matchedPlugin = useMemo(() => {
    if (!hasRealPage) return null;
    if (isChromeMode && !isChromeConnected) return null;
    const matches = findMatchingPlugins(effectiveUrl, plugins);
    return matches[0] ?? null;
  }, [effectiveUrl, hasRealPage, isChromeMode, isChromeConnected, plugins]);

  // Synchronize native Electron WebContentsView bounds precisely in embedded mode
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !browserVisible || !hasRealPage || isChromeMode) return;

    let rafId = 0;

    const pushBounds = () => {
      if (!viewportRef.current) return;
      const rect = viewportRef.current.getBoundingClientRect();
      const bounds: BrowserBounds = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.max(0, Math.round(rect.width)),
        height: Math.max(0, Math.round(rect.height)),
      };
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const sig = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (sig === lastBoundsRef.current) return;
      lastBoundsRef.current = sig;
      onSyncBounds(bounds);
    };

    const schedulePush = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(pushBounds);
    };

    lastBoundsRef.current = '';
    pushBounds();
    schedulePush();
    const timer = window.setTimeout(pushBounds, 120);

    const observer = new ResizeObserver(schedulePush);
    observer.observe(el);
    window.addEventListener('resize', schedulePush);

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('resize', schedulePush);
    };
  }, [
    browserVisible,
    hasRealPage,
    isChromeMode,
    regionCaptureActive,
    matchedPlugin?.id,
    onSyncBounds,
  ]);

  const triggerAddressNavigate = () => {
    const normalized = normalizeUrlInput(addressInput);
    if (!normalized) return;
    setAddressInput(normalized);
    onNavigate(normalized);
  };

  const triggerLaunchNavigate = () => {
    const normalized = normalizeUrlInput(launchUrl);
    if (!normalized) return;
    setLaunchUrl('');
    onNavigate(normalized);
  };

  const isHttps = hasRealPage && /^https:\/\//i.test(effectiveUrl);
  const zoomPercent = Math.round((browserState.zoomFactor || 1) * 100);
  const canOperatePage = isChromeMode ? isChromeConnected && hasRealPage : hasRealPage;

  const adjustZoomStep = (deltaPercent: number) => {
    const next = Math.min(200, Math.max(50, zoomPercent + deltaPercent));
    onSetZoom(next / 100);
  };

  // Chrome Extension Mode - Disconnected: Clean 3-Step Onboarding Card
  if (isChromeMode && !isChromeConnected) {
    return (
      <div className="flex-1 min-w-0 min-h-0 flex flex-col items-center justify-center bg-[#fafafa] px-8 py-6 overflow-y-auto">
        <div
          className="w-full max-w-[560px] rounded-[10px] bg-white p-6 space-y-5 animate-subtle-in"
          style={{
            border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.09))',
            boxShadow: '0 2px 10px rgba(0, 0, 0, 0.03)',
          }}
        >
          {/* Card Header */}
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[8px] bg-[#ebf3ff] text-[#0064fa]">
              <IconLink />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-[16px] font-semibold tracking-[-0.01em] text-[#1c1f23]">
                连接本机真实 Chrome 浏览器
              </div>
              <div className="text-[12.5px] leading-[1.55] text-[rgba(28,31,35,0.58)]">
                直接复用你日常 Chrome 的登录态与浏览环境，适用于强风控站点与个人已登录页面
              </div>
            </div>
          </div>

          {/* 3 Clean Setup Steps */}
          <div className="space-y-3">
            {/* Step 1 */}
            <div
              className="rounded-[8px] bg-[#fafafa] p-3.5 flex items-start gap-3"
              style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
            >
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#ebf3ff] text-[11.5px] font-semibold text-[#0064fa]">
                1
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="text-[13px] font-medium text-[#1c1f23]">
                  打开配套 Chrome 扩展目录
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="small"
                    theme="solid"
                    type="primary"
                    icon={<IconFile size="small" />}
                    onClick={onOpenChromeExtensionDir}
                  >
                    打开扩展文件夹
                  </Button>
                  {engineStatus.extensionDirPath && (
                    <span
                      className="font-mono-code text-[11.5px] text-[rgba(28,31,35,0.5)] truncate max-w-[310px]"
                      title={engineStatus.extensionDirPath}
                    >
                      {engineStatus.extensionDirPath}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Step 2 */}
            <div
              className="rounded-[8px] bg-[#fafafa] p-3.5 flex items-start gap-3"
              style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
            >
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#ebf3ff] text-[11.5px] font-semibold text-[#0064fa]">
                2
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="text-[13px] font-medium text-[#1c1f23]">
                  在 Chrome 中加载该扩展文件夹
                </div>
                <div className="text-[12.5px] leading-[1.6] text-[rgba(28,31,35,0.68)]">
                  在 Chrome 地址栏打开{' '}
                  <code className="font-mono-code rounded bg-white px-1.5 py-0.5 text-[12px] text-[#0064fa] border border-[rgba(28,31,35,0.08)]">
                    chrome://extensions
                  </code>
                  ，开启右上角「开发者模式」，将{' '}
                  <code className="font-mono-code text-[#1c1f23]">chrome-extension</code>{' '}
                  文件夹直接拖入页面即可。
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="small"
                    theme="light"
                    type="tertiary"
                    icon={<IconCopy size="small" />}
                    onClick={() =>
                      onCopyText('chrome://extensions', 'chrome://extensions')
                    }
                  >
                    复制 chrome://extensions
                  </Button>
                  <Button
                    size="small"
                    theme="borderless"
                    type="primary"
                    icon={<IconExternalOpen size="small" />}
                    onClick={onActivateChromeApp}
                  >
                    切到 Chrome 窗口
                  </Button>
                </div>
              </div>
            </div>

            {/* Step 3 */}
            <div
              className="rounded-[8px] bg-[#fafafa] p-3.5 flex items-start gap-3"
              style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
            >
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#ebf3ff] text-[11.5px] font-semibold text-[#0064fa]">
                3
              </span>
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="text-[13px] font-medium text-[#1c1f23]">
                  加载完成即自动秒连
                </div>
                <div className="inline-flex items-center gap-2 text-[12px] text-[#0064fa]">
                  <span className="h-2 w-2 rounded-full bg-[#0064fa] animate-pulse" />
                  <span className="font-mono-code">
                    正在监听本机端口 127.0.0.1:{engineStatus.port || 17892}...
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Footer Fallback */}
          <div
            className="pt-3 flex items-center justify-between gap-2"
            style={{ borderTop: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
          >
            <span className="text-[12px] text-[rgba(28,31,35,0.48)]">
              仅绑定本机回环地址，随时可在扩展弹窗暂停桥接
            </span>
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              onClick={() => onSwitchEngineMode('embedded')}
            >
              暂不连接，切回内置浏览器
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-white overflow-hidden">
      {/* Minimal 42px Browser Address Bar (tooltips open upward to avoid native view occlusion) */}
      <div
        className="h-[42px] shrink-0 bg-white px-2.5 flex items-center gap-1"
        style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
      >
        <Tooltip content="后退" position="top">
          <Button
            theme="borderless"
            type="tertiary"
            size="small"
            icon={<IconArrowLeft />}
            disabled={isChromeMode ? !isChromeConnected : !browserState.canGoBack}
            onClick={onBack}
            aria-label="后退"
          />
        </Tooltip>
        <Tooltip content="前进" position="top">
          <Button
            theme="borderless"
            type="tertiary"
            size="small"
            icon={<IconArrowRight />}
            disabled={isChromeMode ? !isChromeConnected : !browserState.canGoForward}
            onClick={onForward}
            aria-label="前进"
          />
        </Tooltip>
        <Tooltip content="刷新网页 (Cmd+R)" position="top">
          <Button
            theme="borderless"
            type="tertiary"
            size="small"
            icon={
              <IconRefresh
                className={browserState.isLoading ? 'animate-spin' : ''}
              />
            }
            disabled={!canOperatePage}
            onClick={onReload}
            aria-label="刷新"
          />
        </Tooltip>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            triggerAddressNavigate();
          }}
          className="flex-1 min-w-0 mx-1"
        >
          <Input
            size="small"
            prefix={
              isHttps ? (
                <IconLock size="small" style={{ color: 'rgba(28, 31, 35, 0.45)' }} />
              ) : (
                <IconGlobeStroke size="small" style={{ color: 'rgba(28, 31, 35, 0.45)' }} />
              )
            }
            value={addressInput}
            onFocus={() => setAddressFocused(true)}
            onBlur={() => setAddressFocused(false)}
            onChange={(val) => setAddressInput(val)}
            onEnterPress={triggerAddressNavigate}
            placeholder={
              isChromeMode
                ? '输入网址并回车，远程操控 Chrome 标签页打开'
                : '输入任意网址并回车访问'
            }
            style={{ width: '100%' }}
          />
        </form>

        {/* Stepless Browser Zoom Control (50% - 200%, zero dropdown occlusion) */}
        <div
          className={`shrink-0 inline-flex items-center gap-1 rounded-[5px] bg-[#f4f5f5] px-1 h-[26px] ${
            canOperatePage ? '' : 'opacity-45 pointer-events-none'
          }`}
          style={{ border: '1px solid rgba(28, 31, 35, 0.06)' }}
        >
          <Tooltip content="缩小 10% (Cmd -)" position="top">
            <button
              type="button"
              onClick={() => adjustZoomStep(-10)}
              disabled={!canOperatePage || zoomPercent <= 50}
              aria-label="缩小网页"
              className="h-5 w-5 inline-flex items-center justify-center rounded-[3px] text-[rgba(28,31,35,0.68)] hover:bg-[rgba(28,31,35,0.08)] disabled:opacity-35 cursor-pointer bg-transparent border-0 p-0"
            >
              <IconMinus size="extra-small" />
            </button>
          </Tooltip>

          <input
            type="range"
            min={50}
            max={200}
            step={1}
            value={zoomPercent}
            disabled={!canOperatePage}
            onChange={(e) => onSetZoom(Number(e.target.value) / 100)}
            aria-label="网页缩放比例"
            className="w-[54px] h-[3px] accent-[#0064fa] cursor-pointer"
          />

          <Tooltip content="放大 10% (Cmd +)" position="top">
            <button
              type="button"
              onClick={() => adjustZoomStep(10)}
              disabled={!canOperatePage || zoomPercent >= 200}
              aria-label="放大网页"
              className="h-5 w-5 inline-flex items-center justify-center rounded-[3px] text-[rgba(28,31,35,0.68)] hover:bg-[rgba(28,31,35,0.08)] disabled:opacity-35 cursor-pointer bg-transparent border-0 p-0"
            >
              <IconPlus size="extra-small" />
            </button>
          </Tooltip>

          <Tooltip content="点击重置为 100% (Cmd 0)" position="top">
            <button
              type="button"
              onClick={() => onSetZoom(1.0)}
              disabled={!canOperatePage}
              className={`min-w-[36px] h-5 px-1 rounded-[3px] text-[11px] font-mono-code tabular-nums cursor-pointer bg-transparent border-0 ${
                zoomPercent === 100
                  ? 'text-[rgba(28,31,35,0.62)] hover:bg-[rgba(28,31,35,0.06)]'
                  : 'text-[#0064fa] font-semibold bg-[rgba(0,100,250,0.08)] hover:bg-[rgba(0,100,250,0.14)]'
              }`}
            >
              {zoomPercent}%
            </button>
          </Tooltip>
        </div>

        <Button
          size="small"
          theme={regionCaptureActive ? 'solid' : 'light'}
          type="primary"
          icon={<IconCrop size="small" />}
          disabled={!canOperatePage}
          style={{ flexShrink: 0 }}
          onClick={regionCaptureActive ? onCancelRegionCapture : onStartRegionCapture}
        >
          {regionCaptureActive
            ? '框选中'
            : isChromeMode
              ? '框选 Chrome 区域'
              : '框选截图'}
        </Button>

        <Tooltip
          content={
            isChromeMode
              ? '截取 Chrome 画面到右侧对话'
              : '截取当前画面到右侧对话'
          }
          position="top"
        >
          <Button
            size="small"
            theme="borderless"
            type="tertiary"
            icon={<IconCamera />}
            loading={isCapturingViewport}
            disabled={!canOperatePage}
            style={{ flexShrink: 0 }}
            onClick={onCaptureViewport}
            aria-label={isChromeMode ? '截取 Chrome 画面' : '截屏'}
          />
        </Tooltip>

        {isChromeMode && (
          <Button
            size="small"
            theme="light"
            type="primary"
            icon={<IconExternalOpen size="small" />}
            style={{ flexShrink: 0 }}
            onClick={onActivateChromeApp}
          >
            切到 Chrome 窗口
          </Button>
        )}
      </div>

      {/* Region Capture Active Instruction Bar */}
      {canOperatePage && regionCaptureActive && (
        <div
          className="h-[34px] shrink-0 px-3 bg-[#ebf3ff] flex items-center justify-between gap-2 text-[12.5px] text-[#0064fa]"
          style={{ borderBottom: '1px solid rgba(0, 100, 250, 0.18)' }}
        >
          <span className="truncate">
            {isChromeMode
              ? '已在 Chrome 激活框选，请前往 Chrome 拖拽框选目标区域，松手即发送至右侧对话（Esc 取消）'
              : '拖拽网页框选目标区域，松手即发送至右侧对话（Esc 取消）'}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            {isChromeMode && (
              <Button
                size="small"
                theme="light"
                type="primary"
                onClick={onActivateChromeApp}
              >
                切到 Chrome
              </Button>
            )}
            <Button
              size="small"
              theme="borderless"
              type="primary"
              onClick={onCancelRegionCapture}
            >
              取消
            </Button>
          </div>
        </div>
      )}

      {/* Matched Zero-Token Plugin Compact Green Bar (34px) */}
      {canOperatePage && matchedPlugin && (
        <div
          className="h-[34px] shrink-0 px-3 bg-[#effaf0] flex items-center justify-between gap-2 text-[12.5px] text-[#1c1f23]"
          style={{ borderBottom: '1px solid rgba(59, 179, 70, 0.24)' }}
        >
          <div className="min-w-0 flex items-center gap-1.5">
            <IconBolt size="small" style={{ color: '#3bb346', flexShrink: 0 }} />
            <span className="truncate">
              已安装零 Token 插件「{matchedPlugin.name}」
            </span>
          </div>
          <Button
            size="small"
            theme="solid"
            disabled={isBusy}
            style={{
              backgroundColor: '#3bb346',
              color: '#ffffff',
              height: 24,
              padding: '0 10px',
              fontSize: 12,
            }}
            onClick={() => onRunPlugin(matchedPlugin, effectiveUrl)}
          >
            0 Token 运行
          </Button>
        </div>
      )}

      {/* Stage Body: Chrome Connected Sync Panel OR Embedded Launch / WebContentsView */}
      {isChromeMode ? (
        <div className="flex-1 min-h-0 overflow-y-auto bg-[#fafafa] px-6 py-5 flex flex-col items-center">
          <div
            className="w-full max-w-[700px] rounded-[10px] bg-white overflow-hidden animate-subtle-in"
            style={{
              border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.09))',
              boxShadow: '0 2px 10px rgba(0, 0, 0, 0.03)',
            }}
          >
            {/* Status Header */}
            <div
              className="px-4 py-3 flex flex-wrap items-center justify-between gap-2"
              style={{
                borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Tag size="small" color="green" type="light">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 rounded-full bg-[#3bb346]" />
                    <span>已连接本机 Chrome</span>
                  </span>
                </Tag>
                {engineStatus.extensionVersion && (
                  <span className="font-mono-code text-[11.5px] text-[rgba(28,31,35,0.45)]">
                    v{engineStatus.extensionVersion}
                  </span>
                )}
                <span className="font-mono-code text-[11.5px] text-[rgba(28,31,35,0.42)]">
                  127.0.0.1:{engineStatus.port}
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  size="small"
                  theme="borderless"
                  type="tertiary"
                  icon={<IconRefresh size="small" />}
                  loading={isRefreshingPreview}
                  disabled={!hasRealPage}
                  onClick={onRefreshChromePreview}
                >
                  刷新预览
                </Button>
                <Button
                  size="small"
                  theme="light"
                  type="tertiary"
                  icon={<IconCamera size="small" />}
                  loading={isCapturingViewport}
                  disabled={!hasRealPage}
                  onClick={onCaptureViewport}
                >
                  截取 Chrome 画面
                </Button>
              </div>
            </div>

            {/* Active Synced Chrome Tab Details */}
            <div
              className="px-4 py-3 bg-[#fcfcfd] space-y-1"
              style={{
                borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
              }}
            >
              <div
                className="text-[14px] font-semibold text-[#1c1f23] truncate"
                title={effectiveTitle || '当前 Chrome 标签页'}
              >
                {effectiveTitle || '当前 Chrome 标签页'}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span
                  className="font-mono-code text-[12px] text-[rgba(28,31,35,0.56)] truncate"
                  title={effectiveUrl}
                >
                  {hasRealPage
                    ? effectiveUrl
                    : '请在 Chrome 中切换到任意网页标签页，或在上方地址栏输入网址直达'}
                </span>
                {hasRealPage && (
                  <button
                    type="button"
                    onClick={() => onCopyText(effectiveUrl, '当前网页地址')}
                    className="shrink-0 text-[11.5px] text-[#0064fa] hover:underline cursor-pointer bg-transparent border-0 p-0"
                  >
                    复制网址
                  </button>
                )}
              </div>
            </div>

            {/* Refreshable Thumbnail Preview Area */}
            <div className="p-4 bg-[#f7f8fa]">
              {chromePreviewUrl ? (
                <div
                  className="rounded-[6px] overflow-hidden bg-white"
                  style={{
                    border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
                  }}
                >
                  <img
                    src={chromePreviewUrl}
                    alt={effectiveTitle || 'Chrome 标签页预览'}
                    className="w-full max-h-[360px] object-contain block bg-white"
                  />
                </div>
              ) : (
                <div
                  className="h-[220px] rounded-[6px] bg-white flex flex-col items-center justify-center gap-3 px-4 text-center"
                  style={{
                    border: '1px dashed rgba(28, 31, 35, 0.14)',
                  }}
                >
                  <div className="text-[13px] text-[rgba(28,31,35,0.62)]">
                    {hasRealPage
                      ? '已同步本机 Chrome 活跃标签页，点击下方按钮可查看实时画面缩略图'
                      : '当前 Chrome 处于空白页或系统页，请打开目标网站或使用上方快捷入口'}
                  </div>
                  {hasRealPage ? (
                    <div className="flex items-center gap-2">
                      <Button
                        size="small"
                        theme="light"
                        type="primary"
                        icon={<IconRefresh size="small" />}
                        loading={isRefreshingPreview}
                        onClick={onRefreshChromePreview}
                      >
                        刷新画面预览
                      </Button>
                      <Button
                        size="small"
                        theme="borderless"
                        type="tertiary"
                        icon={<IconExternalOpen size="small" />}
                        onClick={onActivateChromeApp}
                      >
                        切到 Chrome 窗口
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      {QUICK_SITES.map((site) => (
                        <button
                          key={site.url}
                          type="button"
                          onClick={() => onNavigate(site.url)}
                          className="rounded-[5px] px-2.5 py-1 text-[12px] text-[#1c1f23] bg-[#f4f5f5] hover:bg-[#ebf3ff] hover:text-[#0064fa] transition-colors cursor-pointer"
                        >
                          {site.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Concise Usage Guidance */}
            <div
              className="px-4 py-2.5 bg-white text-[12px] text-[rgba(28,31,35,0.58)] flex items-center justify-between gap-2"
              style={{
                borderTop: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
              }}
            >
              <span>
                在右侧对话框直接描述需求，AI 将操控你正在浏览的真实 Chrome 标签页采集并沉淀 0-Token 插件。
              </span>
            </div>
          </div>
        </div>
      ) : !hasRealPage ? (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center px-8 bg-[#fafafa]">
          <div className="w-full max-w-[500px] space-y-5">
            <div className="text-center space-y-1.5">
              <div className="text-[17px] font-semibold tracking-[-0.01em] text-[#1c1f23]">
                打开目标网页，或在右侧直接告诉 AI 采集需求
              </div>
              <div className="text-[13px] text-[rgba(28,31,35,0.55)]">
                内置真实浏览器保留登录态，支持网页框选与零 Token 插件复用
              </div>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                triggerLaunchNavigate();
              }}
              className="flex items-center gap-2"
            >
              <Input
                size="large"
                prefix={<IconGlobeStroke style={{ color: 'rgba(28, 31, 35, 0.4)' }} />}
                value={launchUrl}
                onChange={(val) => setLaunchUrl(val)}
                onEnterPress={triggerLaunchNavigate}
                placeholder="输入网址，例如 https://www.zaobao.com/realtime"
                style={{ flex: 1, backgroundColor: '#ffffff' }}
              />
              <Button
                htmlType="submit"
                size="large"
                theme="solid"
                type="primary"
                disabled={!launchUrl.trim()}
              >
                打开
              </Button>
            </form>

            <div className="flex items-center justify-center gap-2 text-[12.5px] text-[rgba(28,31,35,0.55)]">
              <span>快速进入</span>
              <span className="text-[rgba(28,31,35,0.2)]">|</span>
              {QUICK_SITES.map((site) => (
                <button
                  key={site.url}
                  type="button"
                  onClick={() => onNavigate(site.url)}
                  className="rounded-[5px] px-2.5 py-1 text-[12.5px] text-[#1c1f23] hover:bg-[#ebf3ff] hover:text-[#0064fa] transition-colors cursor-pointer"
                >
                  {site.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div
          ref={viewportRef}
          className="flex-1 min-h-0 w-full relative bg-white flex items-center justify-center text-[13px] text-[rgba(28,31,35,0.42)]"
        >
          {browserVisible ? '正在显示内置浏览器视图...' : '弹窗打开时已暂隐网页视图'}
        </div>
      )}
    </div>
  );
};
