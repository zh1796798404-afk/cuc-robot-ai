import React, { useMemo, useState } from 'react';
import { Banner, Button, Checkbox, Modal, Tag } from '@douyinfe/semi-ui-19';
import {
  IconAlertTriangle,
  IconCopy,
  IconExternalOpen,
  IconFile,
  IconTickCircle,
} from '@douyinfe/semi-icons';
import type { ChromeBridgeStatus, EngineSwitchPrompt } from '@shared/types';

interface ChromeSwitchModalProps {
  prompt: EngineSwitchPrompt;
  engineStatus: ChromeBridgeStatus;
  isResolving: boolean;
  errorMessage?: string | null;
  onApprove: (rememberDomain: boolean) => void;
  onDecline: () => void;
  onOpenChromeExtensionDir: () => void;
  onActivateChromeApp: () => void;
  onCopyText: (text: string, label?: string) => void;
}

export const ChromeSwitchModal: React.FC<ChromeSwitchModalProps> = ({
  prompt,
  engineStatus,
  isResolving,
  errorMessage,
  onApprove,
  onDecline,
  onOpenChromeExtensionDir,
  onActivateChromeApp,
  onCopyText,
}) => {
  const isConnected = engineStatus.connected;
  const [rememberDomain, setRememberDomain] = useState(true);
  const policyDomain = useMemo(() => {
    const raw = (prompt.targetUrl || '').trim();
    if (!raw) return '';
    try {
      const host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname
        .toLowerCase()
        .replace(/^www\./, '');
      const parts = host.split('.').filter(Boolean);
      if (parts.length <= 2) return host;
      const lastTwo = parts.slice(-2).join('.');
      if (/^(?:com|net|org|gov|edu|ac|co)\.(?:cn|uk|jp|hk|tw|sg|au|kr)$/i.test(lastTwo)) {
        return parts.slice(-3).join('.');
      }
      return lastTwo;
    } catch {
      return '';
    }
  }, [prompt.targetUrl]);

  return (
    <Modal
      visible
      motion={false}
      title="建议切换至本机 Chrome 浏览器"
      width={540}
      centered
      maskClosable={false}
      onCancel={onDecline}
      bodyStyle={{ paddingTop: 8 }}
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="text-[12px] text-[rgba(28,31,35,0.5)] text-left whitespace-nowrap">
            {isConnected
              ? '允许后将自动切至本机 Chrome 继续'
              : '完成上方连接后即可一键切换继续'}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              theme="light"
              type="tertiary"
              disabled={isResolving}
              onClick={onDecline}
            >
              暂不切换
            </Button>
            <Button
              theme="solid"
              type="primary"
              loading={isResolving}
              disabled={!isConnected}
              onClick={() => onApprove(rememberDomain)}
            >
              允许切换并继续
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* AI Detection Reason & Target URL */}
        <div
          className="rounded-[8px] bg-[#fffaf0] px-3.5 py-3 space-y-1.5"
          style={{ border: '1px solid rgba(252, 136, 0, 0.28)' }}
        >
          <div className="flex items-start gap-2">
            <IconAlertTriangle
              size="small"
              style={{ color: '#fc8800', marginTop: 2, flexShrink: 0 }}
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="text-[13px] font-medium leading-[1.55] text-[#1c1f23] break-words">
                {prompt.reason ||
                  '内置浏览器访问该页面受限，建议改用你日常使用的本机 Chrome 继续采集。'}
              </div>
              {prompt.targetUrl && (
                <div
                  className="font-mono-code text-[11.5px] text-[rgba(28,31,35,0.58)] truncate"
                  title={prompt.targetUrl}
                >
                  目标网址：{prompt.targetUrl}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Connected vs Disconnected Guidance */}
        {isConnected ? (
          <div
            className="rounded-[8px] bg-[#effaf0] px-3.5 py-3 space-y-1.5 animate-subtle-in"
            style={{ border: '1px solid rgba(59, 179, 70, 0.28)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[#1c1f23]">
                <IconTickCircle size="small" style={{ color: '#3bb346', flexShrink: 0 }} />
                <span>本机 Chrome 已连接就绪</span>
              </div>
              <Tag size="small" color="green" type="light">
                127.0.0.1:{engineStatus.port || 17892}
              </Tag>
            </div>
            {(engineStatus.activeTabTitle || engineStatus.activeTabUrl) && (
              <div
                className="text-[12px] text-[rgba(28,31,35,0.68)] truncate"
                title={engineStatus.activeTabTitle || engineStatus.activeTabUrl}
              >
                当前标签页：{engineStatus.activeTabTitle || engineStatus.activeTabUrl}
              </div>
            )}
            <div className="text-[12px] text-[rgba(28,31,35,0.55)] leading-[1.5]">
              将复用你本机 Chrome 的真实登录态与环境继续采集，完成后可随时在顶栏切回内置浏览器。
            </div>
            {policyDomain && (
              <div className="pt-1.5 mt-1" style={{ borderTop: '1px solid rgba(59, 179, 70, 0.16)' }}>
                <Checkbox
                  checked={rememberDomain}
                  onChange={(e) => setRememberDomain(Boolean(e.target.checked))}
                >
                  <span className="text-[12px] text-[#1c1f23]">
                    记住{' '}
                    <code className="font-mono-code text-[#0064fa]">{policyDomain}</code>
                    ，以后遇到风控自动切换本机 Chrome（不再弹窗，可在设置中管理）
                  </span>
                </Checkbox>
              </div>
            )}
          </div>
        ) : (
          <div
            className="rounded-[8px] bg-[#fafafa] p-3.5 space-y-3"
            style={{ border: '1px solid var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold text-[#1c1f23]">
                2 步快速连接本机 Chrome（仅需首次配置）
              </span>
              <Tag size="small" color="grey" type="light">
                尚未连接
              </Tag>
            </div>

            {/* Step 1 */}
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#ebf3ff] text-[11px] font-semibold text-[#0064fa]">
                1
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="text-[12.5px] leading-[1.55] text-[rgba(28,31,35,0.78)]">
                  打开扩展文件夹；在 Chrome 地址栏进入{' '}
                  <code className="font-mono-code rounded bg-white px-1.5 py-0.5 text-[11.5px] text-[#0064fa] border border-[rgba(28,31,35,0.08)]">
                    chrome://extensions
                  </code>
                  ，开启右上角「开发者模式」，将{' '}
                  <code className="font-mono-code text-[#1c1f23]">chrome-extension</code>{' '}
                  文件夹拖入页面。
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="small"
                    theme="light"
                    type="primary"
                    icon={<IconFile size="small" />}
                    onClick={onOpenChromeExtensionDir}
                  >
                    打开扩展文件夹
                  </Button>
                  <Button
                    size="small"
                    theme="light"
                    type="tertiary"
                    icon={<IconCopy size="small" />}
                    onClick={() =>
                      onCopyText('chrome://extensions', 'chrome://extensions')
                    }
                  >
                    复制地址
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

            {/* Step 2 */}
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#ebf3ff] text-[11px] font-semibold text-[#0064fa]">
                2
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="inline-flex items-center gap-2 text-[12px] text-[#0064fa]">
                  <span className="h-2 w-2 rounded-full bg-[#0064fa] animate-pulse shrink-0" />
                  <span className="font-mono-code">
                    正在监听本机端口 127.0.0.1:{engineStatus.port || 17892}...
                  </span>
                </div>
                <div className="text-[11.5px] text-[rgba(28,31,35,0.52)]">
                  扩展拖入加载完成后，此处状态将自动变绿，「允许切换并继续」按钮随即亮起。
                </div>
              </div>
            </div>
          </div>
        )}

        {errorMessage && (
          <Banner
            fullMode={false}
            type="warning"
            bordered
            closeIcon={null}
            description={errorMessage}
          />
        )}
      </div>
    </Modal>
  );
};
