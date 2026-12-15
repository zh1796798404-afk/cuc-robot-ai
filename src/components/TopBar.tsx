import React, { useEffect, useState } from 'react';
import { Button, Dropdown, Radio, RadioGroup, Tooltip } from '@douyinfe/semi-ui-19';
import { IconChevronDown, IconSetting, IconTick } from '@douyinfe/semi-icons';
import type { BrowserEngineMode, HarvestStatus } from '@shared/types';
import type { MainView } from './types';

interface TopBarProps {
  activeView: MainView;
  onChangeView: (view: MainView) => void;
  harvestStatus: HarvestStatus;
  resultCount: number;
  pluginCount: number;
  scheduleCount?: number;
  scheduleRunning?: boolean;
  scheduleNeedsHuman?: boolean;
  hasApiKey: boolean;
  engineMode: BrowserEngineMode;
  chromeConnected: boolean;
  onChangeEngineMode: (mode: BrowserEngineMode) => void;
  onOpenSettings: () => void;
  onEngineMenuOpenChange?: (open: boolean) => void;
  disableDrag?: boolean;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeView,
  onChangeView,
  harvestStatus,
  resultCount,
  pluginCount,
  scheduleCount = 0,
  scheduleRunning = false,
  scheduleNeedsHuman = false,
  hasApiKey,
  engineMode,
  chromeConnected,
  onChangeEngineMode,
  onOpenSettings,
  onEngineMenuOpenChange,
  disableDrag = false,
}) => {
  const [engineMenuOpen, setEngineMenuOpen] = useState(false);

  useEffect(() => {
    onEngineMenuOpenChange?.(engineMenuOpen);
  }, [engineMenuOpen, onEngineMenuOpenChange]);
  const nativeEngineName =
    typeof window !== 'undefined' ? window.__CUC_NATIVE_ENGINE__ : undefined;
  const embeddedTitle =
    nativeEngineName === 'WKWebView'
      ? '原生内置浏览器（Safari 内核 · 推荐）'
      : nativeEngineName === 'Edge WebView2'
        ? '原生内置浏览器（Edge 内核 · 推荐）'
        : '内置浏览器（推荐）';
  const embeddedLabel = nativeEngineName ? '原生浏览器' : '内置浏览器';

  useEffect(() => {
    setEngineMenuOpen(false);
  }, [activeView]);

  return (
    <header
      data-tauri-drag-region={disableDrag ? undefined : ''}
      className={`h-[46px] shrink-0 bg-white pl-[80px] pr-3.5 flex items-center justify-between gap-3 select-none ${
        disableDrag ? 'app-no-drag' : 'app-drag'
      }`}
      style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
    >
      {/* Left: Brand + 3-Segment View Switcher */}
      <div className="flex items-center gap-3.5 app-no-drag min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <img
            src="./app-icon.png"
            alt="cuc robot AI版"
            className="h-6 w-6 shrink-0 rounded-[6px] object-cover"
          />
          <span className="text-[13.5px] font-semibold tracking-[-0.01em] text-[#1c1f23] whitespace-nowrap">
            cuc robot AI版
          </span>
          <span className="text-[11px] font-mono-code leading-none px-1.5 py-[3px] rounded-[4px] bg-[rgba(28,31,35,0.06)] text-[rgba(28,31,35,0.62)] whitespace-nowrap">
            v1.0beta
          </span>
        </div>

        <div className="h-4 w-[1px] bg-[rgba(28,31,35,0.1)] shrink-0" />

        <RadioGroup
          type="button"
          buttonSize="small"
          value={activeView}
          onChange={(e) => onChangeView(e.target.value as MainView)}
        >
          <Radio value="browser">
            <span className="inline-flex items-center gap-1.5">
              {harvestStatus === 'running' && (
                <span className="h-1.5 w-1.5 rounded-full bg-[#3bb346]" />
              )}
              {harvestStatus === 'paused_human' && (
                <span className="h-1.5 w-1.5 rounded-full bg-[#fc8800]" />
              )}
              <span>浏览器</span>
            </span>
          </Radio>
          <Radio value="result">
            <span>结果{resultCount > 0 ? ` (${resultCount})` : ''}</span>
          </Radio>
          <Radio value="plugins">
            <span>插件{pluginCount > 0 ? ` (${pluginCount})` : ''}</span>
          </Radio>
          <Radio value="schedules">
            <span className="inline-flex items-center gap-1.5">
              {scheduleNeedsHuman ? (
                <span className="h-1.5 w-1.5 rounded-full bg-[#fc8800] animate-pulse" />
              ) : scheduleRunning ? (
                <span className="h-1.5 w-1.5 rounded-full bg-[#3bb346] animate-pulse" />
              ) : null}
              <span>定时{scheduleCount > 0 ? ` (${scheduleCount})` : ''}</span>
            </span>
          </Radio>
        </RadioGroup>
      </div>

      {/* Right: Single Serene Browser Engine Status Menu + Settings Icon */}
      <div className="flex items-center gap-2 app-no-drag shrink-0">
        <Dropdown
          trigger="custom"
          visible={engineMenuOpen}
          onClickOutSide={() => setEngineMenuOpen(false)}
          position="bottomRight"
          render={
            <Dropdown.Menu style={{ minWidth: 236 }}>
              <Dropdown.Item
                onClick={() => {
                  setEngineMenuOpen(false);
                  onChangeEngineMode('embedded');
                }}
              >
                <div className="flex items-start justify-between gap-3 py-0.5 w-full">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[#1c1f23]">
                      {embeddedTitle}
                    </div>
                    <div className="text-[11px] text-[rgba(28,31,35,0.5)]">
                      {nativeEngineName
                        ? '系统原厂正版内核，单浏览器即可直连全网'
                        : '开箱即用，遇强风控自动切本机浏览器'}
                    </div>
                  </div>
                  {engineMode === 'embedded' && (
                    <IconTick size="small" style={{ color: '#0064fa', marginTop: 2, flexShrink: 0 }} />
                  )}
                </div>
              </Dropdown.Item>
              <Dropdown.Item
                onClick={() => {
                  setEngineMenuOpen(false);
                  onChangeEngineMode('chrome_extension');
                }}
              >
                <div className="flex items-start justify-between gap-3 py-0.5 w-full">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[#1c1f23]">
                      <span>本机 Chrome / Edge</span>
                      <span
                        className="h-1.5 w-1.5 rounded-full shrink-0"
                        style={{
                          backgroundColor: chromeConnected
                            ? '#3bb346'
                            : 'rgba(28, 31, 35, 0.26)',
                        }}
                      />
                    </div>
                    <div className="text-[11px] text-[rgba(28,31,35,0.5)]">
                      {chromeConnected
                        ? '已连接扩展，直接复用本机登录态'
                        : '点击查看连接引导（支持 Chrome 与 Edge）'}
                    </div>
                  </div>
                  {engineMode === 'chrome_extension' && (
                    <IconTick size="small" style={{ color: '#0064fa', marginTop: 2, flexShrink: 0 }} />
                  )}
                </div>
              </Dropdown.Item>
            </Dropdown.Menu>
          }
        >
          <Button
            size="small"
            theme="light"
            type="tertiary"
            onClick={() => setEngineMenuOpen((prev) => !prev)}
            style={{
              height: 28,
              padding: '0 10px',
              backgroundColor: 'rgba(28, 31, 35, 0.04)',
              color: '#1c1f23',
            }}
          >
            <span className="inline-flex items-center gap-1.5 text-[12px] font-medium">
              <span
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{
                  backgroundColor:
                    engineMode === 'chrome_extension'
                      ? chromeConnected
                        ? '#3bb346'
                        : '#fc8800'
                      : chromeConnected
                        ? '#3bb346'
                        : '#0064fa',
                }}
              />
              <span>{engineMode === 'chrome_extension' ? '本机浏览器' : embeddedLabel}</span>
              <IconChevronDown size="extra-small" style={{ color: 'rgba(28, 31, 35, 0.45)' }} />
            </span>
          </Button>
        </Dropdown>

        <div className="h-4 w-[1px] bg-[rgba(28,31,35,0.1)]" />

        <div className="flex items-center gap-1">
          <Tooltip
            content={hasApiKey ? '设置' : '设置（未配置 API Key）'}
            position="bottomRight"
          >
            <span className="relative inline-flex">
              <Button
                theme="borderless"
                type="tertiary"
                size="small"
                icon={<IconSetting />}
                onClick={onOpenSettings}
                aria-label="设置"
              />
              {!hasApiKey && (
                <span className="pointer-events-none absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[#fc8800]" />
              )}
            </span>
          </Tooltip>
        </div>
      </div>
    </header>
  );
};
