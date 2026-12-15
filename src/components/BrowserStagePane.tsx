import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Tooltip } from '@douyinfe/semi-ui-19';
import {
  IconArrowLeft,
  IconArrowRight,
  IconBolt,
  IconGlobeStroke,
  IconLock,
  IconRefresh,
} from '@douyinfe/semi-icons';
import type {
  BrowserBounds,
  BrowserState,
  WebHarvesterPlugin,
} from '@shared/types';
import { findMatchingPlugins } from '@shared/pluginSchema';
import { isImeComposingKeyEvent, normalizeUrlInput, type AiVeilStage } from './types';

interface BrowserStagePaneProps {
  browserState: BrowserState;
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
}) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lastBoundsRef = useRef<string>('');

  const effectiveUrl = browserState.url || '';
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
    const matches = findMatchingPlugins(effectiveUrl, plugins);
    return matches[0] ?? null;
  }, [effectiveUrl, hasRealPage, plugins]);

  // Synchronize native embedded browser view bounds precisely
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
  }, [browserVisible, hasRealPage, regionCaptureActive, matchedPlugin?.id, onSyncBounds]);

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
  const showVeilChrome = aiVeilStage !== 'idle';

  return (
    <div className="relative flex-1 min-w-0 min-h-0 flex flex-col bg-white overflow-hidden">
      {/* Right-Edge Luminous 2px Silk Bridge (connects browser pane smoothly into AgentChatPane) */}
      {showVeilChrome && (
        <div
          aria-hidden="true"
          className={`ai-veil-bridge-y ai-veil-bridge-y--right ai-veil-bridge-y--${aiVeilStage}`}
        />
      )}

      {/* Minimal 42px Browser Address Bar (hidden on blank home to avoid duplicate URL inputs) */}
      {hasRealPage && (
        <div
          className="relative h-[42px] shrink-0 bg-white px-2.5 flex items-center gap-1"
          style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
        >
          {/* Razor-thin 1.5px Scheme D Editorial Indigo silk hairline along bottom of address bar */}
          {showVeilChrome && (
            <div
              aria-hidden="true"
              className={`ai-veil-hairline-x ai-veil-hairline-x--${aiVeilStage}`}
            />
          )}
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
          {/* Seamless Scheme D Editorial Indigo Veil during brief blank-page navigation transition */}
          {showVeilChrome && (
            <>
              <div
                aria-hidden="true"
                className={`ai-veil-hairline-x ai-veil-hairline-x--top ai-veil-hairline-x--${aiVeilStage}`}
              />
              <div
                aria-hidden="true"
                className={`ai-veil-stage-mist ai-veil-stage-mist--${aiVeilStage}`}
              />
            </>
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
