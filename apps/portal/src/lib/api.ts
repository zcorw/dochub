export interface PortalUser {
  id: string;
  pocketIdSub: string;
  email: string | null;
  displayName: string | null;
  groups: string[];
  timezone: string;
}

export interface PairingLookupResult {
  shortCode: string;
  projectKey: string;
  projectName: string;
  slotKey: string;
  slotDisplayName: string;
  defaultStrategy: 'append_to_page' | 'daily_subpage' | 'entry_as_page';
  deviceName: string;
  createdAt: string;
}

export interface NotionConnection {
  id: string;
  workspaceId: string;
  workspaceName: string | null;
  status: string;
  updatedAt: string;
}

export interface NotionPageItem {
  id: string;
  object: 'page' | 'database';
  title: string;
  url?: string;
  lastEditedTime?: string;
}

export interface DeviceBindingItem {
  id: string;
  deviceName: string;
  providerType: 'notion_oauth' | 'local_native';
  providerConnId: string | null;
  writeStrategy: 'append_to_page' | 'daily_subpage' | 'entry_as_page';
  externalTargetType: 'page' | 'database';
  externalTargetId: string | null;
  externalTargetTitle: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  projectKey: string;
  projectName: string;
  slotKey: string;
  slotDisplayName: string;
}

export interface NoteEntryItem {
  id: string;
  bindingId: string;
  title: string | null;
  tags: string[];
  externalPageId: string | null;
  syncStatus: string;
  syncError: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface ProjectItem {
  id: string;
  projectKey: string;
  name: string;
  createdAt: string;
}

export class PortalApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let cachedApiBaseUrl: string | null = null;

export async function getApiBaseUrl(): Promise<string> {
  if (cachedApiBaseUrl) return cachedApiBaseUrl;
  const res = await fetch('/api/config', { cache: 'no-store' });
  const data = (await res.json()) as { apiPublicUrl: string };
  cachedApiBaseUrl = data.apiPublicUrl.replace(/\/+$/, '');
  return cachedApiBaseUrl;
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const base = await getApiBaseUrl();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${base}${path}`, {
    ...init,
    headers,
    credentials: 'include',
  });

  if (!res.ok) {
    let code = 'HTTP_ERROR';
    let message = `请求失败 (HTTP ${res.status})`;
    try {
      const body = (await res.json()) as { code?: string; message?: string };
      if (body.code) code = body.code;
      if (body.message) message = body.message;
    } catch {
      // ignore non-JSON body
    }
    throw new PortalApiError(message, res.status, code);
  }

  return (await res.json()) as T;
}
