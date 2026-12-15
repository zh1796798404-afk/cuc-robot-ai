import React from 'react';
import {
  IconTickCircle,
  IconInfoCircle,
  IconAlertTriangle,
  IconCrossCircleStroked,
  IconClose,
} from '@douyinfe/semi-icons';
import type { ToastItem } from './types';

interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  maxWidth?: number;
}

const LEVEL_MAP = {
  success: {
    color: 'var(--semi-color-success, #3bb346)',
    Icon: IconTickCircle,
  },
  info: {
    color: 'var(--semi-color-primary, #0064fa)',
    Icon: IconInfoCircle,
  },
  warning: {
    color: 'var(--semi-color-warning, #fc8800)',
    Icon: IconAlertTriangle,
  },
  error: {
    color: 'var(--semi-color-danger, #f93920)',
    Icon: IconCrossCircleStroked,
  },
} as const;

/**
 * Docks below BOTH the 46px TopBar and 42px Chat header (top-[96px] right-4)
 * inside the right chat column, staying 100% clear of the TopBar, Chat header
 * (会话 / 新对话 / 收起), SideSheet × close buttons, left native WebContentsView,
 * and bottom chat composer.
 */
export const ToastStack: React.FC<ToastStackProps> = ({ toasts, onDismiss, maxWidth }) => {
  if (toasts.length === 0) return null;

  const effectiveWidth = maxWidth ? Math.min(320, maxWidth) : 320;

  return (
    <div
      className="fixed top-[96px] right-4 z-[1100] flex flex-col gap-2 max-w-[calc(100vw-32px)] pointer-events-none app-no-drag"
      style={{ width: `${effectiveWidth}px` }}
    >
      {toasts.map((toast) => {
        const { color, Icon } = LEVEL_MAP[toast.level];
        return (
          <div
            key={toast.id}
            className="pointer-events-auto animate-subtle-in flex items-start gap-2.5 rounded-[6px] bg-white px-3.5 py-2.5"
            style={{
              border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))',
              boxShadow: '0 4px 14px rgba(0, 0, 0, 0.10), 0 0 1px rgba(0, 0, 0, 0.16)',
            }}
          >
            <Icon style={{ color, marginTop: 2, flexShrink: 0 }} />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium leading-[1.45] text-[#1c1f23]">
                {toast.title}
              </div>
              {toast.detail && (
                <div className="mt-0.5 text-[12px] leading-[1.45] text-[rgba(28,31,35,0.62)] break-all">
                  {toast.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              className="mt-0.5 rounded p-0.5 text-[rgba(28,31,35,0.45)] hover:bg-[rgba(46,50,56,0.06)] hover:text-[#1c1f23] transition-colors cursor-pointer"
              aria-label="关闭通知"
            >
              <IconClose size="small" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
