import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalDiskStorage, MediaTooLargeError, UnsupportedMediaTypeError } from './local-disk.js';

describe('LocalDiskStorage', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dochub-storage-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('streams valid image to disk and returns public URL and sha256', async () => {
    const storage = new LocalDiskStorage({
      uploadDir: tmpDir,
      publicBaseUrl: 'https://api.example.com/media/',
    });
    const content = Buffer.from('fake-jpeg-bytes-123456');

    const stored = await storage.saveStream({
      stream: Readable.from(content),
      mimeType: 'image/jpeg',
    });

    expect(stored.storageDriver).toBe('local');
    expect(stored.storageKey.endsWith('.jpg')).toBe(true);
    expect(stored.publicUrl).toBe(`https://api.example.com/media/${stored.storageKey}`);
    expect(stored.sizeBytes).toBe(content.length);
    expect(stored.sha256).toHaveLength(64);

    const written = await fs.readFile(path.join(tmpDir, stored.storageKey));
    expect(written.equals(content)).toBe(true);
  });

  it('rejects unsupported MIME types and oversized payloads', async () => {
    const storage = new LocalDiskStorage({
      uploadDir: tmpDir,
      publicBaseUrl: 'https://api.example.com/media',
    });

    await expect(
      storage.saveStream({
        stream: Readable.from(Buffer.from('<script>alert(1)</script>')),
        mimeType: 'text/html',
      }),
    ).rejects.toBeInstanceOf(UnsupportedMediaTypeError);

    await expect(
      storage.saveStream({
        stream: Readable.from(Buffer.alloc(1024)),
        mimeType: 'image/png',
        maxBytes: 128,
      }),
    ).rejects.toBeInstanceOf(MediaTooLargeError);
  });
});
