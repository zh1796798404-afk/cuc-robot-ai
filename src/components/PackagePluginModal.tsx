import React, { useState } from 'react';
import {
  Button,
  Checkbox,
  Input,
  InputNumber,
  Modal,
  Select,
  Slider,
  Tag,
  TextArea,
} from '@douyinfe/semi-ui-19';
import { IconCopy, IconDownload } from '@douyinfe/semi-icons';
import type { PluginExecutionProfile, WebHarvesterPlugin } from '@shared/types';
import { deriveUrlPattern } from '@shared/pluginSchema';
import {
  formatPreActionLabel,
  formatRowFilterLabel,
  getPluginExecutionBadge,
  isInteractivePreAction,
  normalizeUrlInput,
} from './types';

type ExecutionModeChoice = 'recommended' | 'http_fast' | 'browser_real';

interface PackagePluginModalProps {
  draft: WebHarvesterPlugin;
  defaultAuthorName?: string;
  onClose: () => void;
  onInstallPlugin: (plugin: WebHarvesterPlugin) => Promise<void>;
  onExportPluginFile: (plugin: WebHarvesterPlugin) => Promise<void>;
  onCopyPluginJson: (plugin: WebHarvesterPlugin) => void;
}

export const PackagePluginModal: React.FC<PackagePluginModalProps> = ({
  draft,
  defaultAuthorName,
  onClose,
  onInstallPlugin,
  onExportPluginFile,
  onCopyPluginJson,
}) => {
  const [name, setName] = useState(draft.name || '自定义采集插件');
  const [version, setVersion] = useState(draft.version || '1.0.0');
  const [author, setAuthor] = useState(
    draft.author && draft.author !== '匿名作者'
      ? draft.author
      : defaultAuthorName || '本地用户'
  );
  const [description, setDescription] = useState(draft.description || '');
  const [tagsText, setTagsText] = useState((draft.tags || []).join(', '));
  const [defaultUrl, setDefaultUrl] = useState(draft.defaultUrl || '');
  const [patternsText, setPatternsText] = useState(
    (draft.urlPatterns && draft.urlPatterns.length > 0
      ? draft.urlPatterns
      : [deriveUrlPattern(draft.defaultUrl || '')]
    ).join('\n')
  );
  const [maxPages, setMaxPages] = useState(
    Math.min(15, Math.max(1, draft.pagination.maxPages || 3))
  );
  const [detailMaxItems, setDetailMaxItems] = useState(
    Math.min(50, Math.max(1, draft.detail?.maxItems || 5))
  );
  const [requiresLogin, setRequiresLogin] = useState(Boolean(draft.requiresLogin));
  const [executionChoice, setExecutionChoice] =
    useState<ExecutionModeChoice>('recommended');
  const [isSaving, setIsSaving] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  const recommendedBadge = getPluginExecutionBadge(draft);

  const buildExecutionProfile = (): PluginExecutionProfile => {
    const base = draft.execution;
    if (executionChoice === 'http_fast') {
      return {
        tier: 'http_fast',
        detailTier: draft.detail?.enabled ? 'http_fast' : undefined,
        resolvedListUrl: base?.resolvedListUrl,
        autoEscalateToBrowser: true,
        benchmarkedAt: base?.benchmarkedAt,
        benchmarkNote: base?.benchmarkNote,
      };
    }
    if (executionChoice === 'browser_real') {
      return {
        tier: 'browser_real',
        detailTier: draft.detail?.enabled ? 'browser_real' : undefined,
        resolvedListUrl: base?.resolvedListUrl,
        autoEscalateToBrowser: true,
        benchmarkedAt: base?.benchmarkedAt,
        benchmarkNote: base?.benchmarkNote,
      };
    }
    if (base) {
      return {
        ...base,
        autoEscalateToBrowser: true,
      };
    }
    return {
      tier: 'auto',
      detailTier: draft.detail?.enabled ? 'auto' : undefined,
      autoEscalateToBrowser: true,
    };
  };

  const buildPluginPayload = (): WebHarvesterPlugin => {
    const now = new Date().toISOString();
    const normalizedDefaultUrl = defaultUrl.trim() ? normalizeUrlInput(defaultUrl) : '';
    const patterns = Array.from(
      new Set(
        patternsText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );
    const tags = Array.from(
      new Set(
        tagsText
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );

    return {
      ...draft,
      schemaVersion: '1.0',
      kind: 'webharvester-plugin',
      id: draft.id || `plugin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: name.trim() || '未命名采集插件',
      version: version.trim() || '1.0.0',
      author: author.trim() || '匿名作者',
      description: description.trim(),
      tags,
      defaultUrl: normalizedDefaultUrl,
      urlPatterns:
        patterns.length > 0 ? patterns : [deriveUrlPattern(normalizedDefaultUrl)],
      requiresLogin,
      pagination: {
        ...draft.pagination,
        maxPages,
      },
      detail: draft.detail
        ? {
            ...draft.detail,
            maxItems: detailMaxItems,
          }
        : undefined,
      execution: buildExecutionProfile(),
      policy: {
        zeroTokenMode: true,
        allowAiSelfHeal: true,
      },
      builtin: false,
      createdAt: draft.createdAt || now,
      updatedAt: now,
    };
  };

  const handleInstall = async () => {
    if (isSaving) return;
    setIsSaving(true);
    try {
      await onInstallPlugin(buildPluginPayload());
      onClose();
    } catch {
      // Error toast is already surfaced by App.tsx; keep modal open so user doesn't lose edits
    } finally {
      setIsSaving(false);
    }
  };

  const handleExport = async () => {
    if (isExporting) return;
    setIsExporting(true);
    try {
      await onExportPluginFile(buildPluginPayload());
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <Modal
      visible
      motion={false}
      title="打包为离线插件 (.whplugin.json)"
      width={620}
      centered
      maskClosable
      onCancel={onClose}
      bodyStyle={{ maxHeight: '66vh', overflowY: 'auto', paddingTop: 8 }}
      footer={
        <div className="flex items-center justify-between gap-2">
          <Button
            theme="borderless"
            type="tertiary"
            icon={<IconCopy />}
            onClick={() => onCopyPluginJson(buildPluginPayload())}
          >
            复制分享口令
          </Button>
          <div className="flex items-center gap-2">
            <Button
              theme="light"
              type="tertiary"
              icon={<IconDownload />}
              loading={isExporting}
              onClick={handleExport}
            >
              导出文件
            </Button>
            <Button
              theme="solid"
              type="primary"
              loading={isSaving}
              onClick={handleInstall}
            >
              安装到本地插件
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-3 gap-3">
          <div className="col-span-2">
            <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
              插件名称
            </label>
            <Input
              value={name}
              onChange={(val) => setName(val)}
              placeholder="例如：行业资讯列表采集"
            />
          </div>
          <div>
            <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
              版本号
            </label>
            <Input
              value={version}
              onChange={(val) => setVersion(val)}
              placeholder="1.0.0"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
              作者
            </label>
            <Input value={author} onChange={(val) => setAuthor(val)} />
          </div>
          <div>
            <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
              标签（逗号分隔）
            </label>
            <Input
              value={tagsText}
              onChange={(val) => setTagsText(val)}
              placeholder="如：资讯, 列表"
            />
          </div>
        </div>

        <div>
          <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
            简介
          </label>
          <TextArea
            rows={2}
            value={description}
            onChange={(val) => setDescription(val)}
            placeholder="说明该插件采集的内容范围"
            autosize={{ minRows: 2, maxRows: 3 }}
          />
        </div>

        <div>
          <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
            默认入口网址
          </label>
          <Input
            value={defaultUrl}
            onChange={(val) => setDefaultUrl(val)}
            placeholder="https://example.com/"
          />
        </div>

        <div>
          <label className="block text-[12.5px] font-medium text-[#1c1f23] mb-1">
            匹配网址规则（每行一条，支持 * 通配符）
          </label>
          <TextArea
            rows={2}
            value={patternsText}
            onChange={(val) => setPatternsText(val)}
            autosize={{ minRows: 2, maxRows: 4 }}
          />
        </div>

        <div
          className="rounded-[6px] bg-[#f9f9f9] p-3.5 space-y-3"
          style={{ border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
        >
          <div>
            <div className="flex items-center justify-between text-[12.5px] mb-1">
              <span className="font-medium text-[#1c1f23]">默认最大翻页数</span>
              <span className="font-mono-code text-[#1c1f23]">{maxPages} 页</span>
            </div>
            <Slider
              min={1}
              max={15}
              value={maxPages}
              onChange={(v) => typeof v === 'number' && setMaxPages(v)}
            />
          </div>

          {draft.detail?.enabled && (
            <div className="flex items-center justify-between gap-3 pt-1">
              <span className="text-[12.5px] font-medium text-[#1c1f23]">
                详情正文默认最多抓取篇数
              </span>
              <div className="flex items-center gap-1.5 text-[12.5px] text-[rgba(28,31,35,0.62)]">
                <InputNumber
                  size="small"
                  min={1}
                  max={50}
                  value={detailMaxItems}
                  onChange={(v) => {
                    const n = Number(v);
                    if (!Number.isNaN(n) && n >= 1) {
                      setDetailMaxItems(Math.min(50, Math.floor(n)));
                    }
                  }}
                  style={{ width: 72 }}
                />
                <span>篇</span>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[12.5px] font-medium text-[#1c1f23] shrink-0">
              执行引擎档位
            </span>
            <Select
              size="small"
              value={executionChoice}
              onChange={(val) => setExecutionChoice(val as ExecutionModeChoice)}
              style={{ width: 290 }}
              optionList={[
                {
                  value: 'recommended',
                  label: recommendedBadge
                    ? `自动推荐（${recommendedBadge.label}）`
                    : '自动推荐（自适应分层）',
                },
                {
                  value: 'http_fast',
                  label: 'L1 极速优先（失败自动升档浏览器）',
                },
                {
                  value: 'browser_real',
                  label: '始终使用 L3 真实浏览器',
                },
              ]}
            />
          </div>

          <Checkbox
            checked={requiresLogin}
            onChange={(e) => setRequiresLogin(Boolean(e.target.checked))}
          >
            标记为需要登录网站（提示使用者先在内置浏览器登录）
          </Checkbox>
        </div>

        {/* Declarative Rules Preview */}
        {(() => {
          const preActions = (draft.preActions || []).filter(isInteractivePreAction);
          const rowFilters = draft.extract.rowFilters || [];
          const detailPreActions = (draft.detail?.preActions || []).filter(
            isInteractivePreAction
          );
          const hasSummaryRule = Boolean(
            draft.detail?.wantSummary || draft.detail?.extract.summarySelector
          );
          const previewPlugin: WebHarvesterPlugin = {
            ...draft,
            execution: buildExecutionProfile(),
          };
          const previewTierBadge = getPluginExecutionBadge(previewPlugin);

          return (
            <div
              className="rounded-[6px] bg-[#f9f9f9] p-3.5 space-y-2.5 text-[12px]"
              style={{ border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[#1c1f23]">包含的声明式规则</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {previewTierBadge && (
                    <Tag size="small" color={previewTierBadge.color} type="light">
                      {previewTierBadge.label}
                    </Tag>
                  )}
                  {draft.detail?.enabled && (
                    <Tag size="small" color="blue" type="light">
                      含详情{hasSummaryRule ? '摘要与正文' : '正文'}（最多 {detailMaxItems} 篇）
                    </Tag>
                  )}
                  <Tag size="small" color="green" type="light">
                    0 Token · 纯声明式规则
                  </Tag>
                </div>
              </div>

              {draft.execution?.benchmarkNote && (
                <div className="text-[11.5px] text-[rgba(28,31,35,0.62)] leading-[1.5]">
                  {draft.execution.benchmarkNote}
                </div>
              )}

              {preActions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[rgba(28,31,35,0.56)]">前置交互：</span>
                  {preActions.map((act, idx) => (
                    <Tag key={idx} size="small" color="blue" type="light">
                      {formatPreActionLabel(act)}
                    </Tag>
                  ))}
                </div>
              )}

              {rowFilters.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[rgba(28,31,35,0.56)]">过滤条件：</span>
                  {rowFilters.map((f, idx) => (
                    <Tag key={idx} size="small" color="cyan" type="light">
                      {formatRowFilterLabel(f, draft.extract.fields)}
                    </Tag>
                  ))}
                </div>
              )}

              <div className="text-[rgba(28,31,35,0.62)]">
                类型：{draft.extract.pageType === 'list' ? '列表多条提取' : '文章正文提取'}
                {draft.extract.itemSelector && (
                  <span className="ml-3">
                    行容器：
                    <code className="font-mono-code text-[#1c1f23]">
                      {draft.extract.itemSelector}
                    </code>
                  </span>
                )}
              </div>

              {draft.extract.fields && draft.extract.fields.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {draft.extract.fields.map((f) => (
                    <Tag key={f.key} size="small" color="grey" type="light">
                      {f.label}
                    </Tag>
                  ))}
                </div>
              )}

              <div className="text-[rgba(28,31,35,0.62)]">
                翻页方式：
                {draft.pagination.type === 'click'
                  ? `点击下一页 (${draft.pagination.nextSelector || '自动'})`
                  : draft.pagination.type === 'scroll'
                    ? '向下滚动加载'
                    : '单页不翻页'}
              </div>

              {draft.detail?.enabled && (
                <div
                  className="pt-2 space-y-1.5 text-[rgba(28,31,35,0.62)]"
                  style={{
                    borderTop: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))',
                  }}
                >
                  {detailPreActions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>详情展开：</span>
                      {detailPreActions.map((act, idx) => (
                        <Tag key={idx} size="small" color="orange" type="light">
                          {formatPreActionLabel(act)}
                        </Tag>
                      ))}
                    </div>
                  )}

                  {hasSummaryRule && (
                    <div>
                      详情摘要：
                      <code className="font-mono-code text-[#1c1f23]">
                        {draft.detail.extract.summarySelector || '智能提取摘要块'}
                      </code>
                    </div>
                  )}

                  <div>
                    详情正文：链接列{' '}
                    <code className="font-mono-code text-[#1c1f23]">
                      {draft.detail.linkFieldKey}
                    </code>
                    {' · '}正文选择器{' '}
                    <code className="font-mono-code text-[#1c1f23]">
                      {draft.detail.extract.contentSelector || '内置智能正文识别'}
                    </code>
                    {draft.detail.extract.dateSelector && (
                      <>
                        {' · '}时间{' '}
                        <code className="font-mono-code text-[#1c1f23]">
                          {draft.detail.extract.dateSelector}
                        </code>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })()}
      </div>
    </Modal>
  );
};
