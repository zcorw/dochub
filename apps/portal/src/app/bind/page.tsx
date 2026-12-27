'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { AppShell } from '../../components/AppShell';
import {
  type NotionConnection,
  type NotionPageItem,
  type PairingLookupResult,
  PortalApiError,
  apiRequest,
} from '../../lib/api';

function BindWizard({ apiBaseUrl }: { apiBaseUrl: string }) {
  const [shortCode, setShortCode] = useState('');
  const [lookup, setLookup] = useState<PairingLookupResult | null>(null);
  const [providerType, setProviderType] = useState<'notion_oauth' | 'local_native'>('notion_oauth');
  const [writeStrategy, setWriteStrategy] = useState<
    'append_to_page' | 'daily_subpage' | 'entry_as_page'
  >('daily_subpage');

  const [connections, setConnections] = useState<NotionConnection[]>([]);
  const [selectedConnId, setSelectedConnId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [pages, setPages] = useState<NotionPageItem[]>([]);
  const [selectedPage, setSelectedPage] = useState<NotionPageItem | null>(null);
  const [localTitle, setLocalTitle] = useState('我的 Rokid 本地笔记');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmedTitle, setConfirmedTitle] = useState<string | null>(null);

  const loadNotionConnections = useCallback(async () => {
    try {
      const res = await apiRequest<{ connections: NotionConnection[] }>(
        '/v1/providers/notion/connections',
      );
      setConnections(res.connections);
      if (res.connections.length > 0 && !selectedConnId) {
        setSelectedConnId(res.connections[0]?.id ?? '');
      }
    } catch {
      // ignore initial load error if not connected
    }
  }, [selectedConnId]);

  const loadNotionPages = useCallback(async (connId: string, q = '') => {
    if (!connId) return;
    setError(null);
    try {
      const qs = new URLSearchParams({ connectionId: connId });
      if (q.trim()) qs.set('q', q.trim());
      const res = await apiRequest<{ items: NotionPageItem[] }>(
        `/v1/providers/notion/pages?${qs.toString()}`,
      );
      setPages(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 Notion 页面列表失败');
    }
  }, []);

  useEffect(() => {
    void loadNotionConnections();
  }, [loadNotionConnections]);

  useEffect(() => {
    if (selectedConnId && providerType === 'notion_oauth') {
      void loadNotionPages(selectedConnId);
    }
  }, [selectedConnId, providerType, loadNotionPages]);

  const handleLookup = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setConfirmedTitle(null);
    setBusy(true);
    try {
      const res = await apiRequest<PairingLookupResult>('/v1/pairing/lookup', {
        method: 'POST',
        body: JSON.stringify({ shortCode }),
      });
      setLookup(res);
      setWriteStrategy(res.defaultStrategy);
    } catch (err) {
      setLookup(null);
      setError(err instanceof PortalApiError ? err.message : '短码无效或已过期');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (!lookup) return;
    setError(null);
    setBusy(true);
    try {
      const payload =
        providerType === 'notion_oauth'
          ? {
              shortCode: lookup.shortCode,
              providerType: 'notion_oauth' as const,
              providerConnId: selectedConnId,
              externalTargetType: selectedPage?.object ?? 'page',
              externalTargetId: selectedPage?.id,
              externalTargetTitle: selectedPage?.title,
              writeStrategy,
            }
          : {
              shortCode: lookup.shortCode,
              providerType: 'local_native' as const,
              externalTargetType: 'page' as const,
              externalTargetTitle: localTitle.trim() || '我的本地笔记',
              writeStrategy,
            };

      const res = await apiRequest<{ externalTargetTitle: string }>('/v1/pairing/confirm', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setConfirmedTitle(res.externalTargetTitle);
      setLookup(null);
      setShortCode('');
    } catch (err) {
      setError(err instanceof PortalApiError ? err.message : '确认绑定失败');
    } finally {
      setBusy(false);
    }
  };

  const notionOAuthUrl = `${apiBaseUrl}/v1/providers/notion/oauth/start?returnTo=/bind`;

  return (
    <>
      <div className="card">
        <h2>输入眼镜短码绑定目标文章</h2>
        <p className="muted">
          在 Rokid 眼镜端生成 6 位短码后输入下方框内，核对设备信息并选定要追加图文的目标文章。
        </p>

        {error && <div className="alert alert-err">{error}</div>}
        {confirmedTitle && (
          <div className="alert alert-ok">
            绑定成功！眼镜端将在数秒内自动完成授权并写入《{confirmedTitle}》。
            <Link href="/bindings" style={{ textDecoration: 'underline', marginLeft: 8 }}>
              查看已绑定设备
            </Link>
          </div>
        )}

        <form onSubmit={handleLookup}>
          <div className="field">
            <label htmlFor="shortCode">6 位绑定短码（不区分大小写与横杠）</label>
            <input
              id="shortCode"
              className="input code-input"
              placeholder="K7M-94X"
              value={shortCode}
              onChange={(e) => setShortCode(e.target.value)}
              maxLength={12}
              required
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy || !shortCode.trim()}>
            {busy ? '查询中...' : '第一步：查询短码'}
          </button>
        </form>
      </div>

      {lookup && (
        <div className="card">
          <h3>第二步：核对设备并选定目标文章</h3>
          <div className="row" style={{ marginBottom: 16 }}>
            <span className="pill pill-ok">项目: {lookup.projectName}</span>
            <span className="pill pill-warn">设备: {lookup.deviceName}</span>
            <span className="muted">槽位: {lookup.slotDisplayName}</span>
          </div>

          <div className="field">
            <label htmlFor="providerType">存储位置</label>
            <select
              id="providerType"
              className="select"
              value={providerType}
              onChange={(e) => setProviderType(e.target.value as 'notion_oauth' | 'local_native')}
            >
              <option value="notion_oauth">绑定我的 Notion 文章</option>
              <option value="local_native">使用中台本地自建文档（免 Notion）</option>
            </select>
          </div>

          {providerType === 'notion_oauth' ? (
            <>
              <div className="row-between" style={{ marginBottom: 12 }}>
                <strong>选择 Notion 工作区与文章</strong>
                <a href={notionOAuthUrl} className="btn btn-secondary">
                  {connections.length > 0 ? '连接/重新授权 Notion' : '连接我的 Notion'}
                </a>
              </div>

              {connections.length === 0 ? (
                <p className="muted">
                  尚未授权 Notion，请点击上方按钮完成授权，或切换为「使用中台本地自建文档」。
                </p>
              ) : (
                <>
                  <div className="field">
                    <label htmlFor="connSelect">已授权工作区</label>
                    <select
                      id="connSelect"
                      className="select"
                      value={selectedConnId}
                      onChange={(e) => setSelectedConnId(e.target.value)}
                    >
                      {connections.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.workspaceName || c.workspaceId} ({c.status})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="row" style={{ marginBottom: 12 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="按标题搜索已授权的 Notion 页面..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void loadNotionPages(selectedConnId, searchQuery)}
                    >
                      搜索
                    </button>
                  </div>

                  <div style={{ maxHeight: 260, overflowY: 'auto', marginBottom: 14 }}>
                    {pages.length === 0 ? (
                      <p className="muted">
                        未找到可绑定页面，请确认已在 Notion 授权时勾选目标页面。
                      </p>
                    ) : (
                      pages.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className={`page-option ${selectedPage?.id === p.id ? 'selected' : ''}`}
                          style={{ width: '100%', textAlign: 'left' }}
                          onClick={() => {
                            setSelectedPage(p);
                            if (p.object === 'database') {
                              setWriteStrategy('entry_as_page');
                            }
                          }}
                        >
                          <span className="row" style={{ gap: 8 }}>
                            <span
                              className={`pill ${p.object === 'database' ? 'pill-ok' : 'pill-warn'}`}
                            >
                              {p.object === 'database' ? '数据库 (Database)' : '页面 (Page)'}
                            </span>
                            <strong>{p.title}</strong>
                          </span>
                          {selectedPage?.id === p.id && <span className="pill pill-ok">已选</span>}
                        </button>
                      ))
                    )}
                  </div>
                </>
              )}
            </>
          ) : (
            <div className="field">
              <label htmlFor="localTitle">本地文档标题</label>
              <input
                id="localTitle"
                className="input"
                value={localTitle}
                onChange={(e) => setLocalTitle(e.target.value)}
              />
            </div>
          )}

          <div className="field">
            <label htmlFor="strategy">写入策略</label>
            <select
              id="strategy"
              className="select"
              value={writeStrategy}
              onChange={(e) =>
                setWriteStrategy(
                  e.target.value as 'append_to_page' | 'daily_subpage' | 'entry_as_page',
                )
              }
            >
              <option value="daily_subpage">按日自动建子页追加（推荐，防单页过长）</option>
              <option value="append_to_page">直接追加到选定文章末尾</option>
              <option value="entry_as_page">每条图文笔记独立新建子页 / 数据库条目</option>
            </select>
            {providerType === 'notion_oauth' && selectedPage?.object === 'database' && (
              <p className="muted" style={{ marginTop: 6, marginBottom: 0 }}>
                已选定 Notion 数据库：自动自适应 1A（空白库仅写标题与正文）与
                1B（结构化库按同名列自动填充属性）。
              </p>
            )}
            {providerType === 'notion_oauth' &&
              selectedPage?.object === 'page' &&
              writeStrategy === 'entry_as_page' && (
                <p className="muted" style={{ marginTop: 6, marginBottom: 0 }}>
                  提示：若接入的 Rokid 项目提供 <code>databaseSchema</code>
                  ，首次写入将在该空白页内自动初始化内联数据库。
                </p>
              )}
          </div>

          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || (providerType === 'notion_oauth' && !selectedPage)}
            onClick={handleConfirm}
          >
            {busy ? '绑定中...' : '确认绑定'}
          </button>
        </div>
      )}
    </>
  );
}

export default function BindPage() {
  return <AppShell>{({ apiBaseUrl }) => <BindWizard apiBaseUrl={apiBaseUrl} />}</AppShell>;
}
