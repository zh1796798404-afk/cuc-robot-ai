import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Tooltip } from '@douyinfe/semi-ui-19';
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconArrowRight,
  IconBolt,
  IconClose,
  IconGlobeStroke,
  IconLock,
  IconPlus,
  IconRefresh,
} from '@douyinfe/semi-icons';
import type {
  BrowserBounds,
  BrowserState,
  BrowserTabAgentStatus,
  BrowserTabInfo,
  BrowserTabsState,
  WebHarvesterPlugin,
} from '@shared/types';
import { findMatchingPlugins } from '@shared/pluginSchema';
import { isImeComposingKeyEvent, normalizeUrlInput, type AiVeilStage } from './types';

interface BrowserStagePaneProps {
  browserState: BrowserState;
  browserTabsState?: BrowserTabsState;
  browserVisible: boolean;
  plugins: WebHarvesterPlugin[];
  regionCaptureActive: boolean;
  isBusy: boolean;
  aiVeilStage?: AiVeilStage;
  onSyncBounds: (bounds: BrowserBounds) => void;
  onNavigate: (url: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onSetZoom: (factor: number) => void;
  onCancelRegionCapture: () => void;
  onRunPlugin: (plugin: WebHarvesterPlugin, url?: string) => void;
  onCreateTab?: (url?: string) => void;
  onSwitchTab?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  onResumeTabHuman?: (tabId: string) => void;
  onStopTab?: (tabId: string) => void;
}

function getTabDisplayTitle(tab: BrowserTabInfo): string {
  if (tab.agentLabel?.trim()) return tab.agentLabel.trim();
  if (tab.title?.trim() && tab.title.trim() !== 'about:blank') return tab.title.trim();
  const rawUrl = (tab.url || '').trim();
  if (rawUrl && rawUrl !== 'about:blank') {
    try {
      return new URL(rawUrl).hostname.replace(/^www\./i, '');
    } catch {
      return rawUrl;
    }
  }
  return '新标签页';
}

function renderTabStatusDot(status: BrowserTabAgentStatus): React.ReactNode {
  switch (status) {
    case 'running':
      return (
        <span className="h-1.5 w-1.5 rounded-full bg-[#2563eb] animate-pulse shrink-0" />
      );
    case 'paused_human':
      return (
        <span className="h-2 w-2 rounded-full bg-[#d97706] animate-pulse shrink-0" />
      );
    case 'completed':
      return <span className="h-1.5 w-1.5 rounded-full bg-[#059669] shrink-0" />;
    case 'failed':
      return <span className="h-1.5 w-1.5 rounded-full bg-[#f93920] shrink-0" />;
    default:
      return (
        <span className="h-1.5 w-1.5 rounded-full bg-[rgba(28,31,35,0.24)] shrink-0" />
      );
  }
}

const QUICK_SITES = [
  { label: '澎湃新闻', url: 'https://www.thepaper.cn/' },
  { label: '联合早报', url: 'https://www.zaobao.com/realtime' },
  { label: 'BBC News', url: 'https://www.bbc.com/news' },
  { label: '小红书', url: 'https://www.xiaohongshu.com/explore' },
  { label: '微博热搜', url: 'https://s.weibo.com/top/summary' },
] as const;

export const BrowserStagePane: React.FC<BrowserStagePaneProps> = ({
  browserState,
  browserTabsState,
  browserVisible,
  plugins,
  regionCaptureActive,
  isBusy,
  aiVeilStage = 'idle',
  onSyncBounds,
  onNavigate,
  onBack,
  onForward,
  onReload,
  onSetZoom,
  onCancelRegionCapture,
  onRunPlugin,
  onCreateTab,
  onSwitchTab,
  onCloseTab,
  onResumeTabHuman,
  onStopTab,
}) => {
  const stageRootRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lastBoundsRef = useRef<string>('');

  const tabs = browserTabsState?.tabs ?? [];
  const activeTab = useMemo(
    () =>
      tabs.find((t) => t.id === browserTabsState?.activeTabId) ||
      tabs.find((t) => t.isActive) ||
      null,
    [tabs, browserTabsState?.activeTabId]
  );

  const showTabStrip =
    tabs.length > 1 || tabs.some((t) => t.agentStatus !== 'idle');

  const activeTabPaused = activeTab?.agentStatus === 'paused_human';
  const otherPausedTabs = useMemo(
    () => tabs.filter((t) => t.id !== activeTab?.id && t.agentStatus === 'paused_human'),
    [tabs, activeTab?.id]
  );

  const effectiveUrl = activeTab ? activeTab.url || '' : browserState.url || '';
  const hasRealUrl = Boolean(
    effectiveUrl &&
      effectiveUrl !== 'about:blank' &&
      !effectiveUrl.startsWith('chrome://')
  );
  const activeTabHasActiveAgent = Boolean(
    activeTab &&
      (activeTab.agentStatus === 'running' || activeTab.agentStatus === 'paused_human')
  );
  const hasRealPage = hasRealUrl || activeTabHasActiveAgent;

  const [addressInput, setAddressInput] = useState(hasRealUrl ? effectiveUrl : '');
  const [addressFocused, setAddressFocused] = useState(false);
  const [launchUrl, setLaunchUrl] = useState('');

  useEffect(() => {
    if (!addressFocused) {
      setAddressInput(hasRealUrl ? effectiveUrl : '');
    }
  }, [effectiveUrl, hasRealUrl, addressFocused, activeTab?.id]);

  const matchedPlugin = useMemo(() => {
    if (!hasRealUrl) return null;
    const matches = findMatchingPlugins(effectiveUrl, plugins);
    return matches[0] ?? null;
  }, [effectiveUrl, hasRealUrl, plugins]);

  // Synchronize native embedded browser view bounds precisely whenever layout, tab strip, or banners change
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !browserVisible || !hasRealPage) return;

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
    const timerFast = window.setTimeout(pushBounds, 50);
    const timerLate = window.setTimeout(pushBounds, 140);

    const observer = new ResizeObserver(schedulePush);
    observer.observe(el);
    if (stageRootRef.current) {
      observer.observe(stageRootRef.current);
    }
    window.addEventListener('resize', schedulePush);

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(timerFast);
      window.clearTimeout(timerLate);
      observer.disconnect();
      window.removeEventListener('resize', schedulePush);
    };
  }, [
    browserVisible,
    hasRealPage,
    showTabStrip,
    activeTab?.id,
    activeTabPaused,
    otherPausedTabs.length,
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

  const isHttps = hasRealUrl && /^https:\/\//i.test(effectiveUrl);
  const zoomPercent = Math.round((browserState.zoomFactor || 1) * 100);
  const showVeilChrome = aiVeilStage !== 'idle';

  return (
    <div
      ref={stageRootRef}
      className="relative flex-1 min-w-0 min-h-0 flex flex-col bg-white overflow-hidden"
    >
      {/* Sleek 34px In-App Multi-Tab Strip (shown when tabs.length > 1 OR any tab has active/completed/paused agent state) */}
      {showTabStrip && (
        <div
          role="tablist"
          aria-label="浏览器标签页"
          className="h-[34px] shrink-0 bg-[#f5f6f8] px-2 flex items-center gap-1 overflow-x-auto no-scrollbar app-no-drag"
          style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
        >
          {tabs.map((tab) => {
            const isTabActive = activeTab ? tab.id === activeTab.id : tab.isActive;
            const isPaused = tab.agentStatus === 'paused_human';
            const tabTitle = getTabDisplayTitle(tab);
            const tooltipParts = [tabTitle];
            if (tab.agentStage) tooltipParts.push(tab.agentStage);
            if (tab.url && tab.url !== 'about:blank') tooltipParts.push(tab.url);

            return (
              <div
                key={tab.id}
                role="tab"
                tabIndex={0}
                aria-selected={isTabActive}
                title={tooltipParts.join(' · ')}
                onClick={() => onSwitchTab?.(tab.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSwitchTab?.(tab.id);
                  }
                }}
                className={`group h-[26px] max-w-[210px] min-w-[96px] shrink-0 rounded-[6px] px-2 flex items-center gap-1.5 cursor-pointer select-none transition-colors ${
                  isTabActive
                    ? isPaused
                      ? 'bg-[#fffbf2] text-[#92400e] font-medium'
                      : 'bg-white text-[#1c1f23] font-medium'
                    : isPaused
                      ? 'bg-[#fff8eb] text-[#b45309] hover:bg-[#fef3c7]'
                      : 'bg-transparent text-[rgba(28,31,35,0.64)] hover:bg-[rgba(255,255,255,0.72)] hover:text-[#1c1f23]'
                }`}
                style={{
                  border: isPaused
                    ? isTabActive
                      ? '1px solid rgba(217, 119, 6, 0.48)'
                      : '1px solid rgba(217, 119, 6, 0.28)'
                    : isTabActive
                      ? '1px solid rgba(28, 31, 35, 0.1)'
                      : '1px solid transparent',
                  boxShadow: isTabActive
                    ? '0 1px 2px rgba(15, 23, 42, 0.05)'
                    : undefined,
                }}
              >
                {renderTabStatusDot(tab.agentStatus)}

                <span className="truncate text-[12px] leading-none flex-1 min-w-0">
                  {tabTitle}
                </span>

                {isPaused && (
                  <span className="shrink-0 rounded-[4px] bg-[#fef3c7] px-1 py-[1px] text-[10px] font-medium leading-tight text-[#b45309]">
                    需验证
                  </span>
                )}
                {!isPaused &&
                  tab.agentStatus === 'completed' &&
                  typeof tab.rowCount === 'number' && (
                    <span className="shrink-0 rounded-[4px] bg-[#ecfdf5] px-1 py-[1px] text-[10px] font-mono-code leading-tight text-[#047857]">
                      {tab.rowCount}条
                    </span>
                  )}
                {!isPaused &&
                  tab.agentStatus === 'running' &&
                  typeof tab.rowCount === 'number' &&
                  tab.rowCount > 0 && (
                    <span className="shrink-0 rounded-[4px] bg-[#eff6ff] px-1 py-[1px] text-[10px] font-mono-code leading-tight text-[#2563eb]">
                      {tab.rowCount}条
                    </span>
                  )}
                {!isPaused && tab.agentStatus === 'failed' && (
                  <span className="shrink-0 rounded-[4px] bg-[#fef2f2] px-1 py-[1px] text-[10px] leading-tight text-[#dc2626]">
                    失败
                  </span>
                )}

                {onCloseTab && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                    aria-label={`关闭标签页 ${tabTitle}`}
                    title="关闭标签页"
                    className={`h-4 w-4 shrink-0 inline-flex items-center justify-center rounded-[3px] bg-transparent border-0 p-0 cursor-pointer transition-opacity ${
                      isTabActive
                        ? 'text-[rgba(28,31,35,0.48)] hover:bg-[rgba(28,31,35,0.08)] hover:text-[#1c1f23]'
                        : 'text-[rgba(28,31,35,0.4)] opacity-60 group-hover:opacity-100 hover:bg-[rgba(28,31,35,0.08)] hover:text-[#1c1f23]'
                    }`}
                  >
                    <IconClose size="extra-small" />
                  </button>
                )}
              </div>
            );
          })}

          {onCreateTab && (
            <Tooltip content="新建标签页" position="top">
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                icon={<IconPlus size="small" />}
                onClick={() => onCreateTab()}
                aria-label="新建标签页"
                style={{ flexShrink: 0 }}
              />
            </Tooltip>
          )}
        </div>
      )}

      {/* Minimal 42px Browser Address Bar (hidden on blank home to avoid duplicate URL inputs) */}
      {hasRealPage && (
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
              disabled={!browserState.canGoBack}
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
              disabled={!browserState.canGoForward}
              onClick={onForward}
              aria-label="前进"
            />
          </Tooltip>
          <Tooltip
            content={`刷新网页 (${
              typeof window !== 'undefined' &&
              (window.__CUC_ENGINE_BOOTSTRAP__?.platform
                ? window.__CUC_ENGINE_BOOTSTRAP__.platform === 'macos'
                : /Mac/i.test(navigator.platform || ''))
                ? 'Cmd'
                : 'Ctrl'
            }+R)`}
            position="top"
          >
            <Button
              theme="borderless"
              type="tertiary"
              size="small"
              icon={
                <IconRefresh
                  className={browserState.isLoading ? 'animate-spin' : ''}
                />
              }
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
              onKeyDown={(e) => {
                if (e.key === 'Enter' && isImeComposingKeyEvent(e)) {
                  e.preventDefault();
                }
              }}
              placeholder="输入任意网址并回车访问"
              style={{ width: '100%' }}
            />
          </form>

          {/* Compact Stepless Browser Zoom Control */}
          <div
            className="shrink-0 inline-flex items-center gap-1.5 rounded-[5px] bg-[#f4f5f5] px-2 h-[26px]"
            style={{ border: '1px solid rgba(28, 31, 35, 0.06)' }}
          >
            <input
              type="range"
              min={50}
              max={200}
              step={1}
              value={zoomPercent}
              onChange={(e) => onSetZoom(Number(e.target.value) / 100)}
              aria-label="网页缩放比例"
              title={`无极缩放网页（支持 ${
                typeof window !== 'undefined' &&
                (window.__CUC_ENGINE_BOOTSTRAP__?.platform
                  ? window.__CUC_ENGINE_BOOTSTRAP__.platform === 'macos'
                  : /Mac/i.test(navigator.platform || ''))
                  ? 'Cmd'
                  : 'Ctrl'
              } +/-）`}
              className="w-[58px] h-[3px] accent-[#0064fa] cursor-pointer"
            />
            <Tooltip
              content={`点击重置 100%（${
                typeof window !== 'undefined' &&
                (window.__CUC_ENGINE_BOOTSTRAP__?.platform
                  ? window.__CUC_ENGINE_BOOTSTRAP__.platform === 'macos'
                  : /Mac/i.test(navigator.platform || ''))
                  ? 'Cmd'
                  : 'Ctrl'
              } 0 / ±）`}
              position="top"
            >
              <button
                type="button"
                onClick={() => onSetZoom(1.0)}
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

          {!showTabStrip && onCreateTab && (
            <Tooltip content="新建标签页" position="top">
              <Button
                theme="borderless"
                type="tertiary"
                size="small"
                icon={<IconPlus size="small" />}
                onClick={() => onCreateTab()}
                aria-label="新建标签页"
              />
            </Tooltip>
          )}
        </div>
      )}

      {/* Per-Tab Inline Human-Assist Banner (above native WebView — zero occlusion!) */}
      {activeTabPaused && activeTab && (
        <div
          className="shrink-0 px-3 py-2 bg-[#fff9eb] flex flex-col gap-1.5 animate-subtle-in"
          style={{ borderBottom: '1px solid rgba(217, 119, 6, 0.34)' }}
        >
          <div className="flex items-center justify-between gap-2.5">
            <div className="min-w-0 flex items-center gap-2">
              <IconAlertTriangle
                size="small"
                style={{ color: '#d97706', flexShrink: 0 }}
              />
              <span
                className="text-[12.5px] font-medium text-[#92400e] truncate"
                title={
                  activeTab.humanReason ||
                  '当前标签页需要登录或完成人机验证，请操作下方网页后点击继续'
                }
              >
                {activeTab.humanReason ||
                  '当前标签页需要登录或完成人机验证，请操作下方网页后点击继续'}
              </span>
            </div>
            <div className="shrink-0 flex items-center gap-1.5">
              {onStopTab && (
                <Button
                  size="small"
                  theme="borderless"
                  type="tertiary"
                  onClick={() => onStopTab(activeTab.id)}
                >
                  停止本页
                </Button>
              )}
              {onResumeTabHuman && (
                <Button
                  size="small"
                  theme="solid"
                  type="warning"
                  onClick={() => onResumeTabHuman(activeTab.id)}
                >
                  我已完成，继续本页
                </Button>
              )}
            </div>
          </div>

          {otherPausedTabs.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[#92400e]">
              <span>还有 {otherPausedTabs.length} 个标签页等待验证：</span>
              {otherPausedTabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSwitchTab?.(t.id)}
                  className="inline-flex items-center gap-1 rounded-[4px] bg-[#fef3c7] hover:bg-[#fde68a] px-2 py-0.5 text-[11.5px] font-medium text-[#92400e] transition-colors cursor-pointer border-0"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-[#d97706] animate-pulse" />
                  <span>{getTabDisplayTitle(t)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Compact Jump Strip when user switched away from other tabs still awaiting human verification */}
      {!activeTabPaused && otherPausedTabs.length > 0 && (
        <div
          className="shrink-0 px-3 py-1.5 bg-[#fffbf2] flex flex-wrap items-center gap-1.5 text-[12px] text-[#92400e]"
          style={{ borderBottom: '1px solid rgba(217, 119, 6, 0.24)' }}
        >
          <IconAlertTriangle size="extra-small" style={{ color: '#d97706', flexShrink: 0 }} />
          <span>还有 {otherPausedTabs.length} 个标签页等待验证：</span>
          {otherPausedTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onSwitchTab?.(t.id)}
              className="inline-flex items-center gap-1 rounded-[4px] bg-[#fef3c7] hover:bg-[#fde68a] px-2 py-0.5 text-[11.5px] font-medium text-[#92400e] transition-colors cursor-pointer border-0"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-[#d97706] animate-pulse" />
              <span>{getTabDisplayTitle(t)}</span>
            </button>
          ))}
        </div>
      )}

      {/* Region Capture Active Instruction Bar */}
      {hasRealPage && regionCaptureActive && (
        <div
          className="h-[34px] shrink-0 px-3 bg-[#ebf3ff] flex items-center justify-between gap-2 text-[12.5px] text-[#0064fa]"
          style={{ borderBottom: '1px solid rgba(0, 100, 250, 0.18)' }}
        >
          <span className="truncate">
            拖拽网页框选目标区域，松手即发送至右侧对话（Esc 取消）
          </span>
          <Button
            size="small"
            theme="borderless"
            type="primary"
            onClick={onCancelRegionCapture}
          >
            取消
          </Button>
        </div>
      )}

      {/* Matched Zero-Token Plugin Compact Green Bar (34px) */}
      {hasRealPage && matchedPlugin && (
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

      {/* Stage Body: Clean Launch Home OR Embedded Native Browser Viewport */}
      {!hasRealPage ? (
        <div className="relative flex-1 min-h-0 flex flex-col items-center justify-center px-8 bg-[#fafafa]">
          {!showTabStrip && onCreateTab && (
            <div className="absolute top-2.5 right-3 z-10">
              <Tooltip content="新建标签页" position="left">
                <Button
                  theme="borderless"
                  type="tertiary"
                  size="small"
                  icon={<IconPlus size="small" />}
                  onClick={() => onCreateTab()}
                  aria-label="新建标签页"
                />
              </Tooltip>
            </div>
          )}
          {/* Seamless 4-edge Scheme D Editorial Indigo Veil strictly inside blank stage before webpage renders */}
          {showVeilChrome && (
            <div
              aria-hidden="true"
              className={`ai-veil-stage-mist ai-veil-stage-mist--${aiVeilStage}`}
            />
          )}
          <div className="w-full max-w-[540px] space-y-6 animate-subtle-in">
            <div className="text-center space-y-2">
              <div className="text-[19px] font-semibold tracking-[-0.015em] text-[#1c1f23]">
                粘贴网址，或在右侧直接告诉 AI 采什么
              </div>
              <div className="text-[13px] text-[rgba(28,31,35,0.54)]">
                支持中英文任意网页、自动登录协助与 0-Token 插件一键复用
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
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && isImeComposingKeyEvent(e)) {
                    e.preventDefault();
                  }
                }}
                placeholder="输入任意网址，例如 https://www.thepaper.cn/"
                style={{ flex: 1, backgroundColor: '#ffffff' }}
              />
              <Button
                htmlType="submit"
                size="large"
                theme="solid"
                type="primary"
                disabled={!launchUrl.trim()}
              >
                打开网页
              </Button>
            </form>

            <div className="flex flex-wrap items-center justify-center gap-1.5 text-[12.5px] text-[rgba(28,31,35,0.52)]">
              <span className="mr-1">快捷体验</span>
              {QUICK_SITES.map((site) => (
                <button
                  key={site.url}
                  type="button"
                  onClick={() => onNavigate(site.url)}
                  className="rounded-full px-3 py-1 text-[12px] text-[#1c1f23] bg-white hover:bg-[#ebf3ff] hover:text-[#0064fa] transition-colors cursor-pointer"
                  style={{ border: '1px solid rgba(28, 31, 35, 0.08)' }}
                >
                  {site.label}
                </button>
              ))}
            </div>

            {/* Minimal 3-step novice guide strip */}
            <div
              className="pt-4 grid grid-cols-3 gap-3 text-center"
              style={{ borderTop: '1px solid rgba(28, 31, 35, 0.07)' }}
            >
              <div className="space-y-1">
                <div className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#ebf3ff] text-[11px] font-semibold text-[#0064fa]">
                  1
                </div>
                <div className="text-[12px] font-medium text-[#1c1f23]">打开或发指令</div>
                <div className="text-[11px] text-[rgba(28,31,35,0.48)]">
                  贴网址，或直接跟 AI 说需求
                </div>
              </div>
              <div className="space-y-1">
                <div className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#ebf3ff] text-[11px] font-semibold text-[#0064fa]">
                  2
                </div>
                <div className="text-[12px] font-medium text-[#1c1f23]">自动抓表与正文</div>
                <div className="text-[11px] text-[rgba(28,31,35,0.48)]">
                  遇扫码/验证强提醒等你，时间自动统一
                </div>
              </div>
              <div className="space-y-1">
                <div className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#effaf0] text-[11px] font-semibold text-[#2b8a3e]">
                  3
                </div>
                <div className="text-[12px] font-medium text-[#1c1f23]">沉淀 0-Token 插件</div>
                <div className="text-[11px] text-[rgba(28,31,35,0.48)]">
                  分享给别人或加入定时并行跑
                </div>
              </div>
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
