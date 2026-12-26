'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { type PortalUser, apiRequest, getApiBaseUrl } from '../lib/api';

interface AppShellProps {
  children: (ctx: { user: PortalUser; apiBaseUrl: string }) => ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const pathname = usePathname();
  const [user, setUser] = useState<PortalUser | null>(null);
  const [apiBaseUrl, setApiBaseUrl] = useState<string>('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const base = await getApiBaseUrl();
        if (mounted) setApiBaseUrl(base);
        const me = await apiRequest<PortalUser>('/v1/auth/me');
        if (mounted) setUser(me);
      } catch {
        if (mounted) setUser(null);
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const handleLogout = async () => {
    try {
      await apiRequest('/v1/auth/logout', { method: 'POST' });
    } finally {
      setUser(null);
    }
  };

  const loginUrl = apiBaseUrl
    ? `${apiBaseUrl}/v1/auth/pocket-id/start?returnTo=${encodeURIComponent(pathname || '/bind')}`
    : '#';

  return (
    <>
      <header className="nav">
        <div className="nav-inner">
          <div className="row" style={{ gap: 20 }}>
            <Link href="/" className="brand">
              DocHub
            </Link>
            {user && (
              <nav className="nav-links">
                <Link href="/bind" className={`nav-link ${pathname === '/bind' ? 'active' : ''}`}>
                  输入短码绑定
                </Link>
                <Link
                  href="/bindings"
                  className={`nav-link ${pathname === '/bindings' ? 'active' : ''}`}
                >
                  已绑定设备
                </Link>
                <Link
                  href="/projects"
                  className={`nav-link ${pathname === '/projects' ? 'active' : ''}`}
                >
                  Rokid 项目
                </Link>
              </nav>
            )}
          </div>
          <div className="row">
            {user ? (
              <>
                <span className="muted">{user.displayName || user.email || user.pocketIdSub}</span>
                <button type="button" className="btn btn-secondary" onClick={handleLogout}>
                  退出登录
                </button>
              </>
            ) : (
              !loading && (
                <a href={loginUrl} className="btn btn-primary">
                  Pocket ID 登录
                </a>
              )
            )}
          </div>
        </div>
      </header>

      <main className="container">
        {loading ? (
          <div className="card">
            <p className="muted">正在检查登录状态...</p>
          </div>
        ) : !user ? (
          <div className="card" style={{ maxWidth: 520, margin: '48px auto', textAlign: 'center' }}>
            <h1>登录 DocHub 文档中台</h1>
            <p className="muted" style={{ marginBottom: 24 }}>
              使用 Pocket ID Passkey 登录后，输入 Rokid 眼镜显示的 6 位短码即可一步绑定目标 Notion
              文章或中台本地文档。
            </p>
            <a href={loginUrl} className="btn btn-primary">
              使用 Pocket ID 登录
            </a>
          </div>
        ) : (
          children({ user, apiBaseUrl })
        )}
      </main>
    </>
  );
}
