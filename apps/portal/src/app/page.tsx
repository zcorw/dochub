'use client';

import Link from 'next/link';
import { AppShell } from '../components/AppShell';

export default function HomePage() {
  return (
    <AppShell>
      {({ user }) => (
        <>
          <div className="card">
            <h1>欢迎回来，{user.displayName || user.email || '用户'}</h1>
            <p className="muted">
              通过 DocHub 统一管理你的 Rokid 项目与个人 Notion /
              本地文档绑定，不同用户数据严格隔离。
            </p>
          </div>

          <div className="grid-2">
            <div className="card">
              <h3>1. 输入短码绑定眼镜</h3>
              <p className="muted">
                在 Rokid 眼镜上获取 6 位短码后，在此输入短码并选定目标 Notion 文章或本地文档。
              </p>
              <Link href="/bind" className="btn btn-primary">
                前往输入短码
              </Link>
            </div>

            <div className="card">
              <h3>2. 管理已绑定设备</h3>
              <p className="muted">
                查看同步状态，随时热切换目标文章（眼镜端免重绑），或一键吊销设备授权。
              </p>
              <Link href="/bindings" className="btn btn-secondary">
                查看已绑定设备
              </Link>
            </div>

            <div className="card">
              <h3>3. 管理 Rokid 项目</h3>
              <p className="muted">
                创建或查看各 Rokid 项目的 <code>X-Project-Key</code>，配合{' '}
                <code>@zcorw/dochub-sdk</code> 快速接入。
              </p>
              <Link href="/projects" className="btn btn-secondary">
                项目管理
              </Link>
            </div>
          </div>
        </>
      )}
    </AppShell>
  );
}
