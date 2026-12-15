import React, { useMemo, useState } from 'react';
import { Button, Dropdown, Empty, Input, Modal, Table, Tag } from '@douyinfe/semi-ui-19';
import type { ColumnProps } from '@douyinfe/semi-ui-19/lib/es/table';
import {
  IconSearch,
  IconMore,
  IconRefresh,
  IconDelete,
} from '@douyinfe/semi-icons';
import type { HarvestHistoryItem, WebHarvesterPlugin } from '@shared/types';
import { formatDateTime } from './types';

interface HistoryViewProps {
  history: HarvestHistoryItem[];
  embedded?: boolean;
  onOpenHistoryItem: (item: HarvestHistoryItem) => void;
  onPackageHistoryPlugin: (plugin: WebHarvesterPlugin) => void;
  onRerunHistoryItem: (item: HarvestHistoryItem) => void;
  onDeleteHistoryItem: (runId: string) => Promise<void> | void;
  onGoToHarvestHome: () => void;
}

export const HistoryView: React.FC<HistoryViewProps> = ({
  history,
  embedded = false,
  onOpenHistoryItem,
  onPackageHistoryPlugin,
  onRerunHistoryItem,
  onDeleteHistoryItem,
  onGoToHarvestHome,
}) => {
  const [search, setSearch] = useState('');
  const [deletingItem, setDeletingItem] = useState<HarvestHistoryItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return history;
    return history.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.url.toLowerCase().includes(q) ||
        (item.pluginName && item.pluginName.toLowerCase().includes(q)) ||
        (item.prompt && item.prompt.toLowerCase().includes(q))
    );
  }, [history, search]);

  const handleConfirmDelete = async () => {
    if (!deletingItem || isDeleting) return;
    setIsDeleting(true);
    try {
      await onDeleteHistoryItem(deletingItem.runId);
      setDeletingItem(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const deleteConfirmModal = (
    <Modal
      visible={Boolean(deletingItem)}
      motion={false}
      title="删除该条采集记录？"
      width={420}
      centered
      maskClosable={!isDeleting}
      closable={!isDeleting}
      onCancel={() => {
        if (!isDeleting) setDeletingItem(null);
      }}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            theme="light"
            type="tertiary"
            disabled={isDeleting}
            onClick={() => setDeletingItem(null)}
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
      <div className="text-[13px] leading-[1.6] text-[rgba(28,31,35,0.72)] break-all">
        {deletingItem?.title || deletingItem?.url || '删除后不可恢复。'}
      </div>
    </Modal>
  );

  const columns: ColumnProps<HarvestHistoryItem>[] = [
    {
      title: '名称与网址',
      dataIndex: 'title',
      render: (_val, record) => (
        <div className={`min-w-0 ${embedded ? 'max-w-[240px]' : 'max-w-[340px]'}`}>
          <button
            type="button"
            onClick={() => onOpenHistoryItem(record)}
            className="block text-left text-[13px] font-medium text-[#1c1f23] hover:text-[#0064fa] truncate max-w-full cursor-pointer"
            title={record.title || record.pluginName || record.url}
          >
            {record.title || record.pluginName || '网页采集任务'}
          </button>
          <div
            className="mt-0.5 font-mono-code text-[11.5px] text-[rgba(28,31,35,0.45)] truncate"
            title={record.url}
          >
            {record.url}
          </div>
        </div>
      ),
    },
    {
      title: '方式',
      dataIndex: 'mode',
      width: 84,
      render: (_val, record) => {
        const isPlugin = record.mode === 'plugin';
        return (
          <Tag size="small" type="light" color={isPlugin ? 'green' : 'blue'}>
            {isPlugin ? '插件' : 'AI'}
          </Tag>
        );
      },
    },
    {
      title: '条数',
      dataIndex: 'rowCount',
      width: 78,
      render: (_val, record) => (
        <span className="font-mono-code text-[12.5px] text-[#1c1f23]">
          {record.article && record.rowCount === 0 ? '1 篇' : `${record.rowCount} 条`}
        </span>
      ),
    },
    {
      title: '消耗',
      dataIndex: 'tokenUsage',
      width: 96,
      render: (_val, record) => {
        const tokens = record.tokenUsage?.totalTokens ?? 0;
        if (record.mode === 'plugin' || tokens === 0) {
          return (
            <span className="font-mono-code text-[12px] text-[#3bb346]">
              0 Token
            </span>
          );
        }
        return (
          <span className="font-mono-code text-[12px] text-[rgba(28,31,35,0.62)]">
            {tokens.toLocaleString()}
          </span>
        );
      },
    },
    {
      title: '时间',
      dataIndex: 'startedAt',
      width: 112,
      render: (val: string) => (
        <span className="text-[12px] text-[rgba(28,31,35,0.62)]">
          {formatDateTime(val)}
        </span>
      ),
    },
    {
      title: '操作',
      dataIndex: 'actions',
      width: 160,
      render: (_val, record) => (
        <div className="flex items-center gap-1">
          <Button
            size="small"
            theme="borderless"
            type="primary"
            onClick={() => onOpenHistoryItem(record)}
          >
            查看
          </Button>
          {record.draftPlugin && (
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              onClick={() => onPackageHistoryPlugin(record.draftPlugin!)}
            >
              沉淀插件
            </Button>
          )}
          <Dropdown
            trigger="click"
            position="bottomRight"
            clickToHide
            stopPropagation
            motion={false}
            render={
              <Dropdown.Menu>
                <Dropdown.Item
                  icon={<IconRefresh />}
                  onClick={() => onRerunHistoryItem(record)}
                >
                  在浏览器打开网址
                </Dropdown.Item>
                <Dropdown.Divider />
                <Dropdown.Item
                  type="danger"
                  icon={<IconDelete />}
                  onClick={() => setDeletingItem(record)}
                >
                  删除记录
                </Dropdown.Item>
              </Dropdown.Menu>
            }
          >
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              icon={<IconMore />}
              aria-label="更多"
            />
          </Dropdown>
        </div>
      ),
    },
  ];

  if (embedded) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12.5px] text-[rgba(28,31,35,0.55)]">
            共 {history.length} 条采集快照
          </span>
          {history.length > 0 && (
            <Input
              size="small"
              prefix={<IconSearch />}
              showClear
              value={search}
              onChange={(val) => setSearch(val)}
              placeholder="搜索标题或网址"
              style={{ width: 220 }}
            />
          )}
        </div>

        <div
          className="bg-white rounded-[6px] overflow-hidden"
          style={{ border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
        >
          {filtered.length === 0 ? (
            <div className="py-12">
              <Empty
                title={history.length === 0 ? '暂无采集历史' : '没有匹配的记录'}
                description={
                  history.length === 0
                    ? '完成采集任务后，数据快照会自动归档在此处。'
                    : '请尝试更换搜索关键词。'
                }
              >
                {history.length === 0 && (
                  <Button
                    theme="solid"
                    type="primary"
                    size="small"
                    onClick={onGoToHarvestHome}
                  >
                    返回浏览器
                  </Button>
                )}
              </Empty>
            </div>
          ) : (
            <Table
              size="small"
              rowKey="runId"
              columns={columns}
              dataSource={filtered}
              scroll={{ x: 'max-content' }}
              pagination={{
                pageSize: 15,
                hideOnSinglePage: true,
              }}
            />
          )}
        </div>
        {deleteConfirmModal}
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-[#f9f9f9] overflow-hidden">
      {/* Top Standard Header Bar */}
      <header
        className="shrink-0 bg-white px-6 pt-6 pb-4"
        style={{ borderBottom: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
      >
        <div className="max-w-[1040px] mx-auto flex flex-wrap items-center justify-between gap-3 app-no-drag">
          <div className="flex items-baseline gap-2.5">
            <h1 className="text-[20px] font-semibold text-[#1c1f23] m-0">历史</h1>
            <span className="text-[12.5px] text-[rgba(28,31,35,0.52)]">
              共 {history.length} 条记录
            </span>
          </div>

          {history.length > 0 && (
            <Input
              prefix={<IconSearch />}
              showClear
              value={search}
              onChange={(val) => setSearch(val)}
              placeholder="搜索标题或网址"
              style={{ width: 240 }}
            />
          )}
        </div>
      </header>

      {/* Enterprise Standard Semi Table */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div
          className="max-w-[1040px] mx-auto bg-white rounded-[6px] overflow-hidden"
          style={{ border: '1px solid var(--semi-color-border, rgba(28,31,35,0.08))' }}
        >
          {filtered.length === 0 ? (
            <div className="py-16">
              <Empty
                title={history.length === 0 ? '暂无采集历史' : '没有匹配的记录'}
                description={
                  history.length === 0
                    ? '完成采集任务后，数据快照会自动归档在此处。'
                    : '请尝试更换搜索关键词。'
                }
              >
                {history.length === 0 && (
                  <Button theme="solid" type="primary" onClick={onGoToHarvestHome}>
                    去新建采集
                  </Button>
                )}
              </Empty>
            </div>
          ) : (
            <Table
              rowKey="runId"
              columns={columns}
              dataSource={filtered}
              pagination={{
                pageSize: 20,
                hideOnSinglePage: true,
              }}
            />
          )}
        </div>
      </div>
      {deleteConfirmModal}
    </div>
  );
};
