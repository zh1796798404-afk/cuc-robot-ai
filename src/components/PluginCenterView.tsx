import React, { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Card,
  Dropdown,
  Empty,
  Input,
  Modal,
  SideSheet,
  Table,
  Tag,
} from '@douyinfe/semi-ui-19';
import {
  IconSearch,
  IconUpload,
  IconBolt,
  IconClock,
  IconExport,
  IconMore,
  IconLink,
  IconCopy,
  IconCode,
  IconDelete,
  IconClose,
} from '@douyinfe/semi-icons';
import type { WebHarvesterPlugin } from '@shared/types';
import {
  formatPreActionLabel,
  formatRowFilterLabel,
  getPluginExecutionBadge,
  isInteractivePreAction,
  normalizeUrlInput,
} from './types';

interface PluginCenterViewProps {
  plugins: WebHarvesterPlugin[];
  isStarting: boolean;
  inspectingPlugin: WebHarvesterPlugin | null;
  onInspectPlugin: (plugin: WebHarvesterPlugin | null) => void;
  onRunPlugin: (plugin: WebHarvesterPlugin, customUrl?: string) => void;
  onAddToSchedule?: (plugin: WebHarvesterPlugin) => void;
  onExportPluginFile: (plugin: WebHarvesterPlugin) => void;
  onCopyPluginJson: (plugin: WebHarvesterPlugin) => void;
  onDeletePlugin: (pluginId: string) => Promise<void> | void;
  onDeleteModalOpenChange?: (open: boolean) => void;
  onImportPluginFile: () => void;
  onOpenImportPluginJson: () => void;
}

export const PluginCenterView: React.FC<PluginCenterViewProps> = ({
  plugins,
  isStarting,
  inspectingPlugin,
  onInspectPlugin,
  onRunPlugin,
  onAddToSchedule,
  onExportPluginFile,
  onCopyPluginJson,
  onDeletePlugin,
  onDeleteModalOpenChange,
  onImportPluginFile: _onImportPluginFile,
  onOpenImportPluginJson,
}) => {
  const [search, setSearch] = useState('');
  const [customUrlCardId, setCustomUrlCardId] = useState<string | null>(null);
  const [customUrlInput, setCustomUrlInput] = useState('');
  const [deletingPlugin, setDeletingPlugin] = useState<WebHarvesterPlugin | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    onDeleteModalOpenChange?.(Boolean(deletingPlugin));
    return () => {
      onDeleteModalOpenChange?.(false);
    };
  }, [deletingPlugin, onDeleteModalOpenChange]);

  const filteredPlugins = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return plugins;
    return plugins.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.author.toLowerCase().includes(q) ||
        p.urlPatterns.some((u) => u.toLowerCase().includes(q))
    );
  }, [plugins, search]);

  const handleConfirmDelete = async () => {
    if (!deletingPlugin || isDeleting) return;
    const targetId = deletingPlugin.id;
    setIsDeleting(true);
    try {
      await onDeletePlugin(targetId);
      if (customUrlCardId === targetId) {
        setCustomUrlCardId(null);
      }
      setDeletingPlugin(null);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-[#f9f9f9] overflow-hidden">
      {/* Compact 44px Toolbar */}
      <div
        className="h-[44px] shrink-0 bg-white px-4 flex items-center justify-between gap-3"
        style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
      >
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="text-[13.5px] font-semibold text-[#1c1f23] shrink-0">
            零 Token 插件
          </span>
          <span className="text-[12px] text-[rgba(28,31,35,0.52)] truncate">
            共 {plugins.length} 个 · 纯声明式规则本地运行
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <Input
            size="small"
            prefix={<IconSearch />}
            showClear
            value={search}
            onChange={(val) => setSearch(val)}
            placeholder="搜索插件或网址"
            style={{ width: 180 }}
          />
          <Button
            size="small"
            theme="solid"
            type="primary"
            icon={<IconUpload size="small" />}
            onClick={onOpenImportPluginJson}
          >
            导入插件
          </Button>
        </div>
      </div>

      {/* Responsive Clean Semi Card Grid */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="max-w-[980px] mx-auto">
          {filteredPlugins.length === 0 ? (
            <div className="bg-white rounded-[6px] py-16" style={{ border: '1px solid var(--semi-color-border)' }}>
              <Empty
                title="没有找到匹配的插件"
                description="可清空关键词，或点击右上角导入 .whplugin.json 插件包。"
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
              {filteredPlugins.map((plugin) => {
                const isCustomUrlOpen = customUrlCardId === plugin.id;
                const fieldNames = (plugin.extract.fields || []).map((f) => f.label).join('、');
                const interactivePreActions = (plugin.preActions || []).filter(
                  isInteractivePreAction
                );
                const rowFilters = plugin.extract.rowFilters || [];
                const detailPreActions = (plugin.detail?.preActions || []).filter(
                  isInteractivePreAction
                );
                const hasDetailSummary = Boolean(
                  plugin.detail?.wantSummary || plugin.detail?.extract.summarySelector
                );
                const executionBadge = getPluginExecutionBadge(plugin);
                const workflowHighlights = [
                  ...interactivePreActions.map(formatPreActionLabel),
                  ...rowFilters.map((f) => formatRowFilterLabel(f, plugin.extract.fields)),
                  ...detailPreActions.map((a) => `详情${formatPreActionLabel(a)}`),
                ];

                return (
                  <Card
                    key={plugin.id}
                    shadows="hover"
                    style={{ borderRadius: 6 }}
                    bodyStyle={{ padding: '16px 20px' }}
                    footerLine
                    footerStyle={{
                      padding: '10px 20px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                    footer={
                      <>
                        <div className="flex items-center gap-2">
                          <Button
                            size="small"
                            theme="light"
                            type="primary"
                            icon={<IconBolt size="small" />}
                            disabled={isStarting}
                            onClick={() => onRunPlugin(plugin)}
                          >
                            0 Token 运行
                          </Button>
                          {onAddToSchedule && (
                            <Button
                              size="small"
                              theme="borderless"
                              type="tertiary"
                              icon={<IconClock size="small" />}
                              onClick={() => onAddToSchedule(plugin)}
                            >
                              加入定时
                            </Button>
                          )}
                        </div>

                        <Dropdown
                          trigger="click"
                          position="bottomRight"
                          clickToHide
                          stopPropagation
                          motion={false}
                          render={
                            <Dropdown.Menu>
                              <Dropdown.Item
                                icon={<IconCopy />}
                                onClick={() => onCopyPluginJson(plugin)}
                              >
                                复制分享口令
                              </Dropdown.Item>
                              <Dropdown.Item
                                icon={<IconExport />}
                                onClick={() => onExportPluginFile(plugin)}
                              >
                                导出 .whplugin.json 文件
                              </Dropdown.Item>
                              <Dropdown.Divider />
                              <Dropdown.Item
                                icon={<IconLink />}
                                onClick={() => {
                                  setCustomUrlCardId(plugin.id);
                                  setCustomUrlInput(plugin.defaultUrl || '');
                                }}
                              >
                                指定网址运行
                              </Dropdown.Item>
                              <Dropdown.Item
                                icon={<IconCode />}
                                onClick={() => onInspectPlugin(plugin)}
                              >
                                查看声明式规则
                              </Dropdown.Item>
                              <Dropdown.Divider />
                              <Dropdown.Item
                                type="danger"
                                icon={<IconDelete />}
                                onClick={() => setDeletingPlugin(plugin)}
                              >
                                删除插件
                              </Dropdown.Item>
                            </Dropdown.Menu>
                          }
                        >
                          <Button
                            size="small"
                            theme="borderless"
                            type="tertiary"
                            icon={<IconMore />}
                            aria-label="更多操作"
                          />
                        </Dropdown>
                      </>
                    }
                  >
                    {/* Card Header */}
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="text-[15px] font-semibold text-[#1c1f23] leading-snug">
                            {plugin.name}
                          </span>
                          <span className="font-mono-code text-[12px] text-[rgba(28,31,35,0.45)]">
                            v{plugin.version}
                          </span>
                        </div>
                        <div className="mt-1 text-[12px] text-[rgba(28,31,35,0.52)]">
                          {plugin.author} ·{' '}
                          {plugin.extract.pageType === 'list'
                            ? `列表采集（最多 ${plugin.pagination.maxPages} 页）`
                            : '正文提取'}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {plugin.builtin && (
                          <Tag size="small" color="grey" type="light">
                            官方示例
                          </Tag>
                        )}
                        <Tag size="small" color="green" type="light">
                          0 Token
                        </Tag>
                      </div>
                    </div>

                    {/* Execution Tier & Capability Tags Row */}
                    {(executionBadge || plugin.detail?.enabled || plugin.requiresLogin) && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {executionBadge && (
                          <Tag size="small" color={executionBadge.color} type="light">
                            {executionBadge.label}
                          </Tag>
                        )}
                        {plugin.detail?.enabled && (
                          <Tag size="small" color="blue" type="light">
                            含详情{hasDetailSummary ? '摘要与正文' : '正文'}（最多{' '}
                            {plugin.detail.maxItems} 篇）
                          </Tag>
                        )}
                        {plugin.requiresLogin && (
                          <Tag size="small" color="orange" type="light">
                            需登录
                          </Tag>
                        )}
                      </div>
                    )}

                    {/* Description */}
                    {plugin.description && (
                      <p className="mt-2.5 text-[13px] text-[rgba(28,31,35,0.72)] leading-[1.55] line-clamp-2">
                        {plugin.description}
                      </p>
                    )}

                    {/* Compact Pattern, Workflow & Fields Metadata */}
                    <div className="mt-3 space-y-1 text-[12px] text-[rgba(28,31,35,0.56)]">
                      <div className="truncate font-mono-code text-[11.5px]">
                        匹配：{plugin.urlPatterns.join(', ')}
                      </div>
                      {fieldNames && (
                        <div className="truncate">字段：{fieldNames}</div>
                      )}
                      {workflowHighlights.length > 0 && (
                        <div
                          className="truncate text-[#0064fa]"
                          title={workflowHighlights.join(' · ')}
                        >
                          自动化：{workflowHighlights.join(' · ')}
                        </div>
                      )}
                    </div>

                    {/* Inline Custom URL Runner (only when triggered from menu) */}
                    {isCustomUrlOpen && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const target = normalizeUrlInput(customUrlInput);
                          if (!target) return;
                          onRunPlugin(plugin, target);
                          setCustomUrlCardId(null);
                        }}
                        className="mt-3 pt-3 flex items-center gap-2 animate-subtle-in"
                        style={{
                          borderTop: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))',
                        }}
                      >
                        <Input
                          size="small"
                          value={customUrlInput}
                          onChange={(val) => setCustomUrlInput(val)}
                          placeholder="输入同类型网页地址"
                          autoFocus
                          style={{ flex: 1 }}
                        />
                        <Button
                          htmlType="submit"
                          size="small"
                          theme="solid"
                          type="primary"
                          disabled={isStarting || !customUrlInput.trim()}
                        >
                          运行
                        </Button>
                        <Button
                          size="small"
                          theme="borderless"
                          type="tertiary"
                          icon={<IconClose size="small" />}
                          onClick={() => setCustomUrlCardId(null)}
                        />
                      </form>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Declarative Rule Inspector SideSheet */}
      <SideSheet
        title={inspectingPlugin ? `声明式规则 · ${inspectingPlugin.name}` : '声明式规则'}
        visible={Boolean(inspectingPlugin)}
        motion={false}
        onCancel={() => onInspectPlugin(null)}
        width={520}
      >
        {inspectingPlugin && (
          <div className="space-y-5 text-[13px]">
            <div className="flex flex-wrap items-center gap-2">
              <Tag color="green" type="light">
                纯声明式 CSS 规则 · 无可执行代码
              </Tag>
              <Tag color="grey" type="light">
                v{inspectingPlugin.version}
              </Tag>
              <Tag color="grey" type="light">
                作者：{inspectingPlugin.author}
              </Tag>
            </div>

            {inspectingPlugin.execution && (
              <div className="space-y-1.5">
                <div className="text-[12px] text-[rgba(28,31,35,0.52)]">
                  执行引擎档位
                </div>
                <div
                  className="rounded bg-[#f9f9f9] p-3 space-y-1.5 text-[12px]"
                  style={{ border: '1px solid var(--semi-color-border)' }}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(() => {
                      const badge = getPluginExecutionBadge(inspectingPlugin);
                      return badge ? (
                        <Tag size="small" color={badge.color} type="light">
                          {badge.label}
                        </Tag>
                      ) : null;
                    })()}
                    {inspectingPlugin.execution.autoEscalateToBrowser && (
                      <Tag size="small" color="grey" type="light">
                        失败自动升档至 L3 浏览器
                      </Tag>
                    )}
                  </div>
                  {inspectingPlugin.execution.benchmarkNote && (
                    <div className="text-[rgba(28,31,35,0.68)] leading-[1.5]">
                      {inspectingPlugin.execution.benchmarkNote}
                    </div>
                  )}
                  {inspectingPlugin.execution.resolvedListUrl && (
                    <div className="font-mono-code text-[11.5px] text-[rgba(28,31,35,0.56)] break-all">
                      直达入口：{inspectingPlugin.execution.resolvedListUrl}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div>
              <div className="text-[12px] text-[rgba(28,31,35,0.52)] mb-1">匹配网址规则</div>
              <div className="space-y-1">
                {inspectingPlugin.urlPatterns.map((p, i) => (
                  <div
                    key={i}
                    className="rounded bg-[#f9f9f9] px-2.5 py-1.5 font-mono-code text-[12px] text-[#1c1f23] break-all"
                    style={{ border: '1px solid var(--semi-color-border)' }}
                  >
                    {p}
                  </div>
                ))}
              </div>
            </div>

            {inspectingPlugin.preActions && inspectingPlugin.preActions.length > 0 && (
              <div>
                <div className="text-[12px] text-[rgba(28,31,35,0.52)] mb-1.5">
                  前置交互动作
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {inspectingPlugin.preActions.map((act, idx) => (
                    <Tag
                      key={idx}
                      size="small"
                      color={isInteractivePreAction(act) ? 'blue' : 'grey'}
                      type="light"
                    >
                      {formatPreActionLabel(act)}
                    </Tag>
                  ))}
                </div>
              </div>
            )}

            {inspectingPlugin.extract.rowFilters &&
              inspectingPlugin.extract.rowFilters.length > 0 && (
                <div>
                  <div className="text-[12px] text-[rgba(28,31,35,0.52)] mb-1.5">
                    本地过滤条件（0 Token）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {inspectingPlugin.extract.rowFilters.map((f, idx) => (
                      <Tag key={idx} size="small" color="cyan" type="light">
                        {formatRowFilterLabel(f, inspectingPlugin.extract.fields)}
                      </Tag>
                    ))}
                  </div>
                </div>
              )}

            {inspectingPlugin.extract.pageType === 'list' ? (
              <div className="space-y-3">
                <div>
                  <div className="text-[12px] text-[rgba(28,31,35,0.52)] mb-1">列表行选择器</div>
                  <div
                    className="rounded bg-[#f9f9f9] px-2.5 py-1.5 font-mono-code text-[12px] text-[#0064fa]"
                    style={{ border: '1px solid var(--semi-color-border)' }}
                  >
                    {inspectingPlugin.extract.itemSelector}
                  </div>
                </div>

                <div>
                  <div className="text-[12px] text-[rgba(28,31,35,0.52)] mb-1.5">字段提取规则</div>
                  <Table
                    size="small"
                    pagination={false}
                    rowKey="key"
                    dataSource={inspectingPlugin.extract.fields || []}
                    columns={[
                      { title: '字段名', dataIndex: 'label', width: 100 },
                      {
                        title: 'CSS 选择器',
                        dataIndex: 'selector',
                        render: (s: string) => (
                          <code className="font-mono-code text-[12px] text-[#1c1f23] break-all">
                            {s}
                          </code>
                        ),
                      },
                      {
                        title: '属性',
                        dataIndex: 'attr',
                        width: 72,
                        render: (a?: string) => (
                          <span className="font-mono-code text-[12px] text-[rgba(28,31,35,0.62)]">
                            {a || 'text'}
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="text-[12px] text-[rgba(28,31,35,0.52)]">文章正文选择器</div>
                <div
                  className="rounded bg-[#f9f9f9] p-3 font-mono-code text-[12px] space-y-1 text-[#1c1f23]"
                  style={{ border: '1px solid var(--semi-color-border)' }}
                >
                  <div>title: {inspectingPlugin.extract.titleSelector || '自动识别'}</div>
                  <div>content: {inspectingPlugin.extract.contentSelector || '自动识别'}</div>
                  {inspectingPlugin.extract.authorSelector && (
                    <div>author: {inspectingPlugin.extract.authorSelector}</div>
                  )}
                </div>
              </div>
            )}

            <div>
              <div className="text-[12px] text-[rgba(28,31,35,0.52)] mb-1">翻页策略</div>
              <div
                className="rounded bg-[#f9f9f9] px-3 py-2 text-[12.5px] text-[#1c1f23]"
                style={{ border: '1px solid var(--semi-color-border)' }}
              >
                {inspectingPlugin.pagination.type === 'click'
                  ? `点击翻页 (${inspectingPlugin.pagination.nextSelector || '自动'}) · 最多 ${inspectingPlugin.pagination.maxPages} 页`
                  : inspectingPlugin.pagination.type === 'scroll'
                    ? `滚动加载 · 最多 ${inspectingPlugin.pagination.maxPages} 页`
                    : '仅采集当前页'}
              </div>
            </div>

            {inspectingPlugin.detail?.enabled && (
              <div className="space-y-2">
                <div className="text-[12px] text-[rgba(28,31,35,0.52)]">
                  详情页{inspectingPlugin.detail.wantSummary || inspectingPlugin.detail.extract.summarySelector ? '摘要与正文' : '正文'}提取规则（最多 {inspectingPlugin.detail.maxItems} 篇）
                </div>
                {inspectingPlugin.detail.preActions &&
                  inspectingPlugin.detail.preActions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12px] text-[rgba(28,31,35,0.56)]">
                        详情前置动作：
                      </span>
                      {inspectingPlugin.detail.preActions.map((act, idx) => (
                        <Tag key={idx} size="small" color="orange" type="light">
                          {formatPreActionLabel(act)}
                        </Tag>
                      ))}
                    </div>
                  )}
                <div
                  className="rounded bg-[#f9f9f9] p-3 font-mono-code text-[12px] space-y-1.5 text-[#1c1f23]"
                  style={{ border: '1px solid var(--semi-color-border)' }}
                >
                  <div>linkFieldKey: {inspectingPlugin.detail.linkFieldKey}</div>
                  {(inspectingPlugin.detail.wantSummary ||
                    inspectingPlugin.detail.extract.summarySelector) && (
                    <div>
                      summarySelector:{' '}
                      <span className="text-[#0064fa]">
                        {inspectingPlugin.detail.extract.summarySelector ||
                          '智能识别摘要块'}
                      </span>
                    </div>
                  )}
                  <div>
                    contentSelector:{' '}
                    <span className="text-[#0064fa]">
                      {inspectingPlugin.detail.extract.contentSelector || '内置智能正文识别'}
                    </span>
                  </div>
                  {inspectingPlugin.detail.extract.titleSelector && (
                    <div>titleSelector: {inspectingPlugin.detail.extract.titleSelector}</div>
                  )}
                  {inspectingPlugin.detail.extract.authorSelector && (
                    <div>authorSelector: {inspectingPlugin.detail.extract.authorSelector}</div>
                  )}
                  {inspectingPlugin.detail.extract.dateSelector && (
                    <div>dateSelector: {inspectingPlugin.detail.extract.dateSelector}</div>
                  )}
                  {inspectingPlugin.detail.extract.removeSelectors &&
                    inspectingPlugin.detail.extract.removeSelectors.length > 0 && (
                      <div className="break-all">
                        removeSelectors: {inspectingPlugin.detail.extract.removeSelectors.join(', ')}
                      </div>
                    )}
                </div>
              </div>
            )}
          </div>
        )}
      </SideSheet>

      {/* Controlled Delete Plugin Confirmation Modal */}
      <Modal
        visible={Boolean(deletingPlugin)}
        motion={false}
        title={deletingPlugin ? `删除插件「${deletingPlugin.name}」？` : '删除插件'}
        width={420}
        centered
        maskClosable={!isDeleting}
        closable={!isDeleting}
        onCancel={() => {
          if (!isDeleting) setDeletingPlugin(null);
        }}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              theme="light"
              type="tertiary"
              disabled={isDeleting}
              onClick={() => setDeletingPlugin(null)}
            >
              取消
            </Button>
            <Button
              theme="solid"
              type="danger"
              loading={isDeleting}
              onClick={() => void handleConfirmDelete()}
            >
              删除
            </Button>
          </div>
        }
      >
        <div className="text-[13px] leading-[1.6] text-[rgba(28,31,35,0.72)]">
          删除后不可恢复，如需再次使用需重新导入插件文件或重新沉淀规则。
        </div>
      </Modal>
    </div>
  );
};
