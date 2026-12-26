import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  ALLOWED_MEDIA_MIME_EXT,
  type SaveMediaInput,
  type StorageAdapter,
  type StoredMediaResult,
} from './adapter.js';

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // 20 MB

export class UnsupportedMediaTypeError extends Error {
  constructor(mimeType: string) {
    super(`Unsupported media MIME type: ${mimeType}`);
    this.name = 'UnsupportedMediaTypeError';
  }
}

export class MediaTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Uploaded file exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = 'MediaTooLargeError';
  }
}

export class LocalDiskStorage implements StorageAdapter {
  readonly driver = 'local' as const;
  private readonly uploadDir: string;
  private readonly publicBaseUrl: string;

  constructor(options: { uploadDir: string; publicBaseUrl: string }) {
    this.uploadDir = options.uploadDir;
    this.publicBaseUrl = options.publicBaseUrl.replace(/\/+$/, '');
  }

  async saveStream(input: SaveMediaInput): Promise<StoredMediaResult> {
    const ext = ALLOWED_MEDIA_MIME_EXT[input.mimeType.toLowerCase()];
    if (!ext) {
      input.stream.resume();
      throw new UnsupportedMediaTypeError(input.mimeType);
    }

    const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
    await fs.mkdir(this.uploadDir, { recursive: true });

    const storageKey = `${randomUUID()}${ext}`;
    const tmpPath = path.join(this.uploadDir, `.tmp-${storageKey}`);
    const finalPath = path.join(this.uploadDir, storageKey);

    const hasher = createHash('sha256');
    let sizeBytes = 0;

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length;
        if (sizeBytes > maxBytes) {
          callback(new MediaTooLargeError(maxBytes));
          return;
        }
        hasher.update(chunk);
        callback(null, chunk);
      },
    });

    try {
      await pipeline(input.stream, meter, createWriteStream(tmpPath));
      await fs.rename(tmpPath, finalPath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }

    return {
      storageDriver: 'local',
      storageKey,
      publicUrl: `${this.publicBaseUrl}/${storageKey}`,
      sha256: hasher.digest('hex'),
      sizeBytes,
      mimeType: input.mimeType.toLowerCase(),
    };
  }
}
