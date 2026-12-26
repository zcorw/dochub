export type CanonicalBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; level?: 1 | 2 | 3; text: string }
  | { type: 'todo'; text: string; checked?: boolean }
  | { type: 'image'; assetId: string; caption?: string }
  | { type: 'callout'; text: string; icon?: string }
  | { type: 'quote'; text: string }
  | { type: 'code'; code: string; language?: string }
  | { type: 'divider' };

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface DocHubClientOptions {
  baseUrl: string;
  projectKey: string;
  accessToken?: string;
  refreshToken?: string;
  fetchImpl?: typeof fetch;
  onTokensUpdated?: (tokens: TokenPair) => void | Promise<void>;
}

export interface HealthResponse {
  status: string;
  service: string;
  runMode: string;
  version: string;
  uptimeSeconds: number;
}

export interface PairingStartInput {
  deviceName: string;
  slotKey?: string;
}

export interface PairingStartResult {
  shortCode: string;
  pollToken: string;
  expiresInSeconds: number;
}

export type PairingPollResult =
  | { status: 'pending' }
  | { status: 'expired' }
  | {
      status: 'confirmed';
      accessToken: string;
      refreshToken: string;
      targetTitle: string;
    };

export interface AppendEntryInput {
  idempotencyKey?: string;
  title?: string;
  occurredAt?: string;
  tags?: string[];
  slotKey?: string;
  blocks: CanonicalBlock[];
}

export interface AppendEntryResult {
  entryId: string;
  syncStatus: 'queued' | 'synced';
}

export class DocHubError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code = 'DOCHUB_ERROR') {
    super(message);
    this.name = 'DocHubError';
    this.status = status;
    this.code = code;
  }
}

export class DocHubClient {
  private readonly baseUrl: string;
  private readonly projectKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onTokensUpdated?: (tokens: TokenPair) => void | Promise<void>;
  private accessToken?: string;
  private refreshToken?: string;

  constructor(options: DocHubClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.projectKey = options.projectKey;
    this.accessToken = options.accessToken;
    this.refreshToken = options.refreshToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onTokensUpdated = options.onTokensUpdated;
  }

  setTokens(accessToken: string, refreshToken: string): void {
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
  }

  async health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/healthz', { method: 'GET', auth: false });
  }

  readonly pairing = {
    start: async (input: PairingStartInput): Promise<PairingStartResult> => {
      return this.request<PairingStartResult>('/v1/pairing/start', {
        method: 'POST',
        auth: false,
        body: JSON.stringify({
          deviceName: input.deviceName,
          slotKey: input.slotKey ?? 'default',
        }),
      });
    },

    poll: async (pollToken: string): Promise<PairingPollResult> => {
      return this.request<PairingPollResult>('/v1/pairing/poll', {
        method: 'POST',
        auth: false,
        body: JSON.stringify({ pollToken }),
      });
    },
  };

  readonly entries = {
    append: async (input: AppendEntryInput): Promise<AppendEntryResult> => {
      const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey();
      return this.request<AppendEntryResult>('/v1/entries', {
        method: 'POST',
        auth: true,
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({
          title: input.title,
          occurredAt: input.occurredAt,
          tags: input.tags,
          slotKey: input.slotKey ?? 'default',
          blocks: input.blocks,
        }),
      });
    },
  };

  private async request<T>(
    path: string,
    init: {
      method: string;
      auth: boolean;
      body?: string;
      headers?: Record<string, string>;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      'X-Project-Key': this.projectKey,
      ...init.headers,
    };
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (init.auth && this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers,
      body: init.body,
    });

    if (!res.ok) {
      let code = 'HTTP_ERROR';
      let message = `DocHub request failed with HTTP ${res.status}`;
      try {
        const errBody = (await res.json()) as { code?: string; message?: string };
        if (errBody.code) code = errBody.code;
        if (errBody.message) message = errBody.message;
      } catch {
        // ignore non-JSON error body
      }
      throw new DocHubError(message, res.status, code);
    }

    // Reserve hook reference for Issue #6 auto-refresh implementation
    void this.refreshToken;
    void this.onTokensUpdated;

    return (await res.json()) as T;
  }
}

function createIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `dk_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}
