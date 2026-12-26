'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { AppShell } from '../../components/AppShell';
import { PortalApiError, type ProjectItem, apiRequest } from '../../lib/api';

function ProjectsManager() {
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectKey, setProjectKey] = useState('');
  const [name, setName] = useState('');
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadProjects = useCallback(async () => {
    try {
      const res = await apiRequest<{ projects: ProjectItem[] }>('/v1/projects');
      setProjects(res.projects);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载项目列表失败');
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreatedSecret(null);
    try {
      const res = await apiRequest<{ projectKey: string; secret: string }>('/v1/projects', {
        method: 'POST',
        body: JSON.stringify({ projectKey, name }),
      });
      setCreatedSecret(`${res.projectKey} -> ${res.secret}`);
      setProjectKey('');
      setName('');
      await loadProjects();
    } catch (err) {
      setError(err instanceof PortalApiError ? err.message : '创建项目失败');
    }
  };

  return (
    <>
      <div className="card">
        <h2>新建 Rokid 项目</h2>
        {error && <div className="alert alert-err">{error}</div>}
        {createdSecret && (
          <div className="alert alert-ok">
            项目创建成功，请立即保存一次性 Secret：<code>{createdSecret}</code>
          </div>
        )}
        <form onSubmit={handleCreate}>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="pk">Project Key（小写字母/数字/连字符）</label>
              <input
                id="pk"
                className="input"
                placeholder="rokid-meeting-notes"
                value={projectKey}
                onChange={(e) => setProjectKey(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="pname">项目显示名称</label>
              <input
                id="pname"
                className="input"
                placeholder="Rokid 会议纪要助手"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
          </div>
          <button type="submit" className="btn btn-primary">
            创建项目
          </button>
        </form>
      </div>

      <div className="card">
        <h3>已有项目列表</h3>
        {projects.length === 0 ? (
          <p className="muted">暂无项目。</p>
        ) : (
          projects.map((p) => (
            <div
              key={p.id}
              className="row-between"
              style={{
                padding: '10px 0',
                borderBottom: '1px solid var(--border)',
              }}
            >
              <div>
                <strong>{p.name}</strong>
                <div className="muted">
                  <code>X-Project-Key: {p.projectKey}</code>
                </div>
              </div>
              <span className="muted">{new Date(p.createdAt).toLocaleDateString()}</span>
            </div>
          ))
        )}
      </div>
    </>
  );
}

export default function ProjectsPage() {
  return <AppShell>{() => <ProjectsManager />}</AppShell>;
}
