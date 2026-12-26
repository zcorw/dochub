import type { Readable } from 'node:stream';

export interface SaveMediaInput {
  stream: Readable;
  mimeType: string;
  maxBytes?: number;
}

export interface StoredMediaResult {
  storageDriver: 'local' | 's3';
  storageKey: string;
  publicUrl: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}

export interface StorageAdapter {
  readonly driver: 'local' | 's3';
  saveStream(input: SaveMediaInput): Promise<StoredMediaResult>;
}

export const ALLOWED_MEDIA_MIME_EXT: Readonly<Record<string, string>> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
};
