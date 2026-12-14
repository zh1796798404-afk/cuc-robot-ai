import React, { useMemo, useState } from 'react';
import { Banner, Button, Modal, TextArea } from '@douyinfe/semi-ui-19';
import { validatePluginPackage } from '@shared/pluginSchema';

interface ImportPluginJsonModalProps {
  onClose: () => void;
  onImportJson: (jsonText: string) => Promise<boolean>;
}

export const ImportPluginJsonModal: React.FC<ImportPluginJsonModalProps> = ({
  onClose,
  onImportJson,
}) => {
  const [jsonText, setJsonText] = useState('');
  const [isImporting, setIsImporting] = useState(false);

  const preview = useMemo(() => {
    const trimmed = jsonText.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return validatePluginPackage(parsed);
    } catch {
      return {
        ok: false as const,
        error: 'JSON 格式不完整或存在语法错误，请确认已完整复制插件代码',
      };
    }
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

  return (
    <Modal
      visible
      title="粘贴插件代码导入"
      width={560}
      centered
      maskClosable
      onCancel={onClose}
      footer={
        <div className="flex items-center justify-between gap-2">
          <Button
            theme="borderless"
            type="tertiary"
            onClick={handlePasteFromClipboard}
          >
            从剪贴板读取
          </Button>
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
        <TextArea
          rows={9}
          value={jsonText}
          onChange={(val) => setJsonText(val)}
          placeholder={'粘贴 .whplugin.json 插件代码...'}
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
                  } · 纯声明式规则`
                : preview.error
            }
          />
        )}
      </div>
    </Modal>
  );
};
