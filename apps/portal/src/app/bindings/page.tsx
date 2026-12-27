'use client';

import { useCallback, useEffect, useState } from 'react';
import { AppShell } from '../../components/AppShell';
import {
  type DeviceBindingItem,
  type NoteEntryItem,
  PortalApiError,
  apiRequest,
} from '../../lib/api';

function BindingsManager() {
  const [bindings, setBindings] = useState<DeviceBindingItem[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editTargetType, setEditTargetType] = useState<'page' | 'database'>('page');
  const [editTargetId, setEditTargetId] = useState('');
  const [editStrategy, setEditStrategy] = useState<
    'append_to_page' | 'daily_subpage' | 'entry_as_page'
  >('daily_subpage');

  const [entriesMap, setEntriesMap] = useState<Record<string, NoteEntryItem[]>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await apiRequest<{ bindings: DeviceBindingItem[] }>('/v1/bindings');
      setBindings(res.bindings);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载绑定列表失败');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const startEdit = (b: DeviceBindingItem) => {
    setEditingId(b.id);
    setEditTitle(b.externalTargetTitle ?? '');
    setEditTargetType(b.externalTargetType ?? 'page');
    setEditTargetId(b.externalTargetId ?? '');
    setEditStrategy(b.writeStrategy);
    setMessage(null);
    setError(null);
  };

  const handleSaveHotSwap = async (id: string) => {
    setError(null);
    setMessage(null);
    try {
      await apiRequest(`/v1/bindings/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          externalTargetTitle: editTitle.trim() || undefined,
          externalTargetType: editTargetType,
          externalTargetId: editTargetId.trim() || undefined,
          writeStrategy: editStrategy,
        }),
      });
      setEditingId(null);
      setMessage('目标文章配置已热更新，眼镜端无需重新配对。');
      await refresh();
    } catch (err) {
      setError(err instanceof PortalApiError ? err.message : '更新绑定失败');
    }
  };

  const handleRevoke = async (id: string) => {
    setError(null);
    setMessage(null);
    try {
      await apiRequest(`/v1/bindings/${id}`, { method: 'DELETE' });
      setMessage('设备已解绑吊销，眼镜端 Token 已立即失效。');
      await refresh();
    } catch (err) {
      setError(err instanceof PortalApiError ? err.message : '吊销失败');
    }
  };

  const toggleEntries = async (bindingId: string) => {
    if (entriesMap[bindingId]) {
      const next = { ...entriesMap };
      delete next[bindingId];
      setEntriesMap(next);
      return;
    }
    const res = await apiRequest<{ entries: NoteEntryItem[] }>(
      `/v1/entries?bindingId=${encodeURIComponent(bindingId)}&limit=10`,
    );
    setEntriesMap((prev) => ({ ...prev, [bindingId]: res.entries }));
  };

  return (
    <div className="card">
      <div className="row-between" style={{ marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>已绑定设备与文章</h2>
        <button type="button" className="btn btn-secondary" onClick={() => void refresh()}>
          刷新
        </button>
      </div>

      {error && <div className="alert alert-err">{error}</div>}
      {message && <div className="alert alert-ok">{message}</div>}

      {bindings.length === 0 ? (
        <p className="muted">暂无绑定记录，请先前往「输入短码绑定」配对你的 Rokid 设备。</p>
      ) : (
        bindings.map((b) => (
          <div
            key={b.id}
            style={{
              border: '1px solid var(--border)',
              borderRadius: 10,
              padding: 16,
              marginBottom: 12,
            }}
          >
            <div className="row-between">
              <div>
                <strong>{b.deviceName}</strong>{' '}
                <span className="muted">
                  · {b.projectName} ({b.slotKey})
                </span>
                <div className="muted" style={{ marginTop: 4 }}>
                  目标：<strong>{b.externalTargetTitle || '未命名'}</strong> · 类型：
                  <code>{b.externalTargetType === 'database' ? 'database' : 'page'}</code> · 源：
                  <code>{b.providerType}</code> · 策略：<code>{b.writeStrategy}</code>
                </div>
              </div>
              <div className="row">
                {b.revokedAt ? (
                  <span className="pill pill-err">已吊销</span>
                ) : (
                  <>
                    <span className="pill pill-ok">活跃</span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void toggleEntries(b.id)}
                    >
                      {entriesMap[b.id] ? '收起记录' : '同步记录'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => startEdit(b)}
                    >
                      热切换文章
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => void handleRevoke(b.id)}
                    >
                      吊销
                    </button>
                  </>
                )}
              </div>
            </div>

            {editingId === b.id && (
              <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
                <div className="grid-2">
                  <div className="field">
                    <label htmlFor={`title-${b.id}`}>目标文章标题</label>
                    <input
                      id={`title-${b.id}`}
                      className="input"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`target-${b.id}`}>目标 Page / Database ID（Notion 模式）</label>
                    <input
                      id={`target-${b.id}`}
                      className="input"
                      value={editTargetId}
                      onChange={(e) => setEditTargetId(e.target.value)}
                    />
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label htmlFor={`target-type-${b.id}`}>目标类型</label>
                    <select
                      id={`target-type-${b.id}`}
                      className="select"
                      value={editTargetType}
                      onChange={(e) => setEditTargetType(e.target.value as 'page' | 'database')}
                    >
                      <option value="page">页面 (Page)</option>
                      <option value="database">数据库 (Database)</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor={`strategy-${b.id}`}>写入策略</label>
                    <select
                      id={`strategy-${b.id}`}
                      className="select"
                      value={editStrategy}
                      onChange={(e) =>
                        setEditStrategy(
                          e.target.value as 'append_to_page' | 'daily_subpage' | 'entry_as_page',
                        )
                      }
                    >
                      <option value="daily_subpage">按日自动建子页</option>
                      <option value="append_to_page">直接追加到目标文章</option>
                      <option value="entry_as_page">每条独立成页 / 数据库条目</option>
                    </select>
                  </div>
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleSaveHotSwap(b.id)}
                  >
                    保存热切换
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setEditingId(null)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {entriesMap[b.id] && (
              <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
                <strong style={{ fontSize: 13 }}>最近 10 条图文同步记录</strong>
                {entriesMap[b.id]?.length === 0 ? (
                  <p className="muted">暂无写入记录。</p>
                ) : (
                  <ul style={{ paddingLeft: 18, margin: '8px 0 0' }}>
                    {entriesMap[b.id]?.map((e) => (
                      <li key={e.id} style={{ marginBottom: 6, fontSize: 13 }}>
                        <strong>{e.title || '无标题笔记'}</strong>{' '}
                        <span
                          className={`pill ${
                            e.syncStatus === 'synced'
                              ? 'pill-ok'
                              : e.syncStatus === 'failed'
                                ? 'pill-err'
                                : 'pill-warn'
                          }`}
                        >
                          {e.syncStatus}
                        </span>
                        {e.syncError && (
                          <span style={{ color: 'var(--danger)', marginLeft: 8 }}>
                            ({e.syncError})
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}

export default function BindingsPage() {
  return <AppShell>{() => <BindingsManager />}</AppShell>;
}
