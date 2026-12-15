import React from 'react';
import { Button, Radio, RadioGroup, Tooltip } from '@douyinfe/semi-ui-19';
import { IconSetting } from '@douyinfe/semi-icons';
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
  disableDrag = false,
}) => {
  return (
    <header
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

      {/* Right: Dual Browser Engine Switcher + Restrained History & Settings Icons */}
      <div className="flex items-center gap-2 app-no-drag shrink-0">
        <RadioGroup
          type="button"
          buttonSize="small"
          value={engineMode}
          onChange={(e) => onChangeEngineMode(e.target.value as BrowserEngineMode)}
        >
          <Radio value="embedded">
            <span>内置浏览器</span>
          </Radio>
          <Radio value="chrome_extension">
            <span className="inline-flex items-center gap-1.5">
              <span>本机 Chrome</span>
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor: chromeConnected
                    ? '#3bb346'
                    : 'rgba(28, 31, 35, 0.26)',
                }}
              />
            </span>
          </Radio>
        </RadioGroup>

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
