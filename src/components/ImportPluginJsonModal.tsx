import React, { useMemo, useState } from 'react';
import { Banner, Button, Modal, TextArea } from '@douyinfe/semi-ui-19';
import { IconUpload } from '@douyinfe/semi-icons';
import { decodePluginShareInput, validatePluginPackage } from '@shared/pluginSchema';

interface ImportPluginJsonModalProps {
  onClose: () => void;
  onImportJson: (jsonText: string) => Promise<boolean>;
  onImportFile?: () => Promise<void> | void;
}

export const ImportPluginJsonModal: React.FC<ImportPluginJsonModalProps> = ({
  onClose,
  onImportJson,
  onImportFile,
}) => {
  const [jsonText, setJsonText] = useState('');
  const [isImporting, setIsImporting] = useState(false);

  const preview = useMemo(() => {
    const trimmed = jsonText.trim();
    if (!trimmed) return null;
    const decoded = decodePluginShareInput(trimmed);
    if (!decoded.ok) {
      return { ok: false as const, error: decoded.error };
    }
    return validatePluginPackage(decoded.parsed);
  }, [jsonText]);

  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setJsonText(text);
    } catch {
      // User can paste with Cmd+V
    }
  };

  const handleSubmit = async () => {
    if (!preview?.ok || isImporting) return;
    setIsImporting(true);
    try {
      const ok = await onImportJson(jsonText.trim());
      if (ok) onClose();
    } finally {
      setIsImporting(false);
    }
  };

  const handleChooseFile = async () => {
    if (!onImportFile) return;
    onClose();
    await onImportFile();
  };

  return (
    <Modal
      visible
      motion={false}
      title="导入零 Token 插件"
      width={560}
      centered
      maskClosable
      onCancel={onClose}
      footer={
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Button
              theme="borderless"
              type="tertiary"
              onClick={handlePasteFromClipboard}
            >
              粘贴剪贴板
            </Button>
            {onImportFile && (
              <Button
                theme="light"
                type="tertiary"
                icon={<IconUpload size="small" />}
                onClick={() => void handleChooseFile()}
              >
                选择 .whplugin.json 文件
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button theme="light" type="tertiary" onClick={onClose}>
              取消
            </Button>
            <Button
              theme="solid"
              type="primary"
              disabled={!preview?.ok}
              loading={isImporting}
              onClick={handleSubmit}
            >
              确认导入
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="text-[12.5px] text-[rgba(28,31,35,0.62)] leading-[1.55]">
          直接粘贴别人发来的{' '}
          <code className="font-mono-code rounded bg-[#f4f5f5] px-1.5 py-0.5 text-[11.5px] text-[#0064fa]">
            cuc-plugin://v1/...
          </code>{' '}
          分享口令或 JSON 代码（支持整段聊天记录自动识别），也可左下角选择本地文件导入。导入后无需消耗大模型 Token 即可运行。
        </div>

        <TextArea
          rows={7}
          value={jsonText}
          onChange={(val) => setJsonText(val)}
          placeholder={'粘贴分享口令（cuc-plugin://v1/...）或 .whplugin.json 插件代码...'}
          autoFocus
        />

        {preview && (
          <Banner
            fullMode={false}
            type={preview.ok ? 'success' : 'danger'}
            bordered
            closeIcon={null}
            title={
              preview.ok
                ? `校验通过：${preview.plugin.name} (v${preview.plugin.version})`
                : '插件校验未通过'
            }
            description={
              preview.ok
                ? `作者：${preview.plugin.author} · ${
                    preview.plugin.extract.pageType === 'list'
                      ? `列表采集（${preview.plugin.extract.fields?.length ?? 0} 个字段）`
                      : '正文提取'
                  } · 已安全脱敏，纯声明式零 Token 规则`
                : preview.error
            }
          />
        )}
      </div>
    </Modal>
  );
};
