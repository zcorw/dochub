export type CanonicalBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; level?: 1 | 2 | 3; text: string }
  | { type: 'todo'; text: string; checked?: boolean }
  | { type: 'image'; assetId: string; caption?: string }
  | { type: 'callout'; text: string; icon?: string }
  | { type: 'quote'; text: string }
  | { type: 'code'; code: string; language?: string }
  | { type: 'divider' };

export type ExternalTargetType = 'page' | 'database';

export type DatabasePropertyType =
  | 'rich_text'
  | 'select'
  | 'multi_select'
  | 'date'
  | 'number'
  | 'checkbox'
  | 'url';

export interface DatabasePropertyDef {
  name: string;
  type: DatabasePropertyType;
}

export interface DatabaseSchemaDef {
  title: string;
  titleProperty?: string;
  properties: DatabasePropertyDef[];
}

export type EntryFieldValue = string | number | boolean | string[];
export type EntryFields = Record<string, EntryFieldValue>;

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
  storageDriver?: string;
  version: string;
  uptimeSeconds: number;
}

export interface DeviceInfoResponse {
  bindingId: string;
  deviceName: string;
  projectKey: string | null;
  projectName: string | null;
  providerType: 'notion_oauth' | 'local_native';
  writeStrategy: 'append_to_page' | 'daily_subpage' | 'entry_as_page';
  targetType: ExternalTargetType;
  targetId: string | null;
  targetTitle: string | null;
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

export interface PairingConfirmedResult {
  status: 'confirmed';
  bindingId: string;
  accessToken: string;
  refreshToken: string;
  targetTitle: string;
}

export type PairingPollResult =
  | { status: 'pending' }
  | { status: 'expired' }
  | PairingConfirmedResult;

export interface WaitForConfirmationOptions {
  intervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface MediaUploadInput {
  file: Blob | Uint8Array | ArrayBuffer;
  mimeType: string;
  filename?: string;
}

export interface MediaUploadResult {
  assetId: string;
  publicUrl: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface AppendEntryInput {
  idempotencyKey?: string;
  title?: string;
  occurredAt?: string;
  tags?: string[];
  slotKey?: string;
  blocks: CanonicalBlock[];
  fields?: EntryFields;
  databaseSchema?: DatabaseSchemaDef;
}

export interface AppendEntryResult {
  entryId: string;
  syncStatus: 'queued' | 'synced';
  outboxJobId?: string;
}

export interface EntryRecord {
  id: string;
  bindingId: string;
  title: string | null;
  blocks: CanonicalBlock[];
  tags: string[];
  fields?: EntryFields;
  externalPageId: string | null;
  syncStatus: string;
  syncError: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface ListEntriesResult {
  entries: EntryRecord[];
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

  get isDeviceRevoked(): boolean {
    return this.code === 'DEVICE_REVOKED';
  }
}

export class DocHubClient {
  private readonly baseUrl: string;
  private readonly projectKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onTokensUpdated?: (tokens: TokenPair) => void | Promise<void>;
  private accessToken?: string;
  private refreshToken?: string;
  private inflightRefresh?: Promise<TokenPair>;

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

  getTokens(): TokenPair | null {
    if (!this.accessToken || !this.refreshToken) return null;
    return { accessToken: this.accessToken, refreshToken: this.refreshToken };
  }

  async health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/healthz', { method: 'GET', auth: false });
  }

  readonly device = {
    me: async (): Promise<DeviceInfoResponse> => {
      return this.request<DeviceInfoResponse>('/v1/device/me', { method: 'GET', auth: true });
    },
  };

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

    waitForConfirmation: async (
      pollToken: string,
      options: WaitForConfirmationOptions = {},
    ): Promise<PairingConfirmedResult> => {
      const intervalMs = options.intervalMs ?? 2500;
      const timeoutMs = options.timeoutMs ?? 300_000;
      const deadline = Date.now() + timeoutMs;

      while (Date.now() <= deadline) {
        if (options.signal?.aborted) {
          throw new DocHubError('Pairing poll aborted', 499, 'PAIRING_ABORTED');
        }

        const result = await this.pairing.poll(pollToken);
        if (result.status === 'confirmed') {
          this.setTokens(result.accessToken, result.refreshToken);
          await this.onTokensUpdated?.({
            accessToken: result.accessToken,
            refreshToken: result.refreshToken,
          });
          return result;
        }
        if (result.status === 'expired') {
          throw new DocHubError('Pairing short code has expired', 410, 'PAIRING_EXPIRED');
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(intervalMs, remaining), options.signal);
      }

      throw new DocHubError(
        'Timed out waiting for PC pairing confirmation',
        408,
        'PAIRING_TIMEOUT',
      );
    },
  };

  readonly media = {
    upload: async (input: MediaUploadInput): Promise<MediaUploadResult> => {
      const buildForm = () => {
        const form = new FormData();
        const blob =
          input.file instanceof Blob
            ? input.file
            : new Blob([toArrayBuffer(input.file)], { type: input.mimeType });
        form.append('file', blob, input.filename ?? defaultFilenameForMime(input.mimeType));
        return form;
      };

      return this.request<MediaUploadResult>('/v1/media/upload', {
        method: 'POST',
        auth: true,
        bodyFactory: buildForm,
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
          ...(input.fields ? { fields: input.fields } : {}),
          ...(input.databaseSchema ? { databaseSchema: input.databaseSchema } : {}),
        }),
      });
    },

    list: async (options: { limit?: number } = {}): Promise<ListEntriesResult> => {
      const qs = options.limit ? `?limit=${encodeURIComponent(String(options.limit))}` : '';
      return this.request<ListEntriesResult>(`/v1/entries${qs}`, {
        method: 'GET',
        auth: true,
      });
    },
  };

  async refreshTokens(): Promise<TokenPair> {
    if (!this.refreshToken) {
      throw new DocHubError('No refresh token available', 401, 'MISSING_REFRESH_TOKEN');
    }

    if (!this.inflightRefresh) {
      const currentRefresh = this.refreshToken;
      this.inflightRefresh = (async () => {
        try {
          const res = await this.rawFetch('/v1/auth/refresh', {
            method: 'POST',
            auth: false,
            body: JSON.stringify({ refreshToken: currentRefresh }),
          });
          if (!res.ok) {
            throw await parseErrorResponse(res);
          }
          const data = (await res.json()) as {
            accessToken: string;
            refreshToken: string;
          };
          const pair: TokenPair = {
            accessToken: data.accessToken,
            refreshToken: data.refreshToken,
          };
          this.setTokens(pair.accessToken, pair.refreshToken);
          await this.onTokensUpdated?.(pair);
          return pair;
        } finally {
          this.inflightRefresh = undefined;
        }
      })();
    }

    return this.inflightRefresh;
  }

  private async request<T>(
    path: string,
    init: {
      method: string;
      auth: boolean;
      body?: string;
      bodyFactory?: () => FormData;
      headers?: Record<string, string>;
    },
  ): Promise<T> {
    let res = await this.rawFetch(path, init);

    if (res.status === 401 && init.auth && this.refreshToken) {
      const firstError = await parseErrorResponse(res);
      if (firstError.isDeviceRevoked) {
        throw firstError;
      }
      await this.refreshTokens();
      res = await this.rawFetch(path, init);
    }

    if (!res.ok) {
      throw await parseErrorResponse(res);
    }

    return (await res.json()) as T;
  }

  private async rawFetch(
    path: string,
    init: {
      method: string;
      auth: boolean;
      body?: string;
      bodyFactory?: () => FormData;
      headers?: Record<string, string>;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'X-Project-Key': this.projectKey,
      ...init.headers,
    };

    const body = init.bodyFactory ? init.bodyFactory() : init.body;
    if (typeof body === 'string') {
      headers['Content-Type'] = 'application/json';
    }
    if (init.auth && this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }

    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers,
      body,
    });
  }
}

async function parseErrorResponse(res: Response): Promise<DocHubError> {
  let code = 'HTTP_ERROR';
  let message = `DocHub request failed with HTTP ${res.status}`;
  try {
    const errBody = (await res.json()) as { code?: string; message?: string };
    if (errBody.code) code = errBody.code;
    if (errBody.message) message = errBody.message;
  } catch {
    // ignore non-JSON body
  }
  return new DocHubError(message, res.status, code);
}

function createIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `dk_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function toArrayBuffer(input: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (input instanceof ArrayBuffer) return input;
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy.buffer;
}

function defaultFilenameForMime(mimeType: string): string {
  const map: Record<string, string> = {
    'image/jpeg': 'upload.jpg',
    'image/png': 'upload.png',
    'image/webp': 'upload.webp',
    'image/gif': 'upload.gif',
    'audio/mpeg': 'upload.mp3',
    'audio/mp4': 'upload.m4a',
    'audio/wav': 'upload.wav',
    'audio/webm': 'upload.webm',
  };
  return map[mimeType.toLowerCase()] ?? 'upload.bin';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DocHubError('Pairing poll aborted', 499, 'PAIRING_ABORTED'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
