import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { ServerConfig } from '../config.js';
import type { DatabaseHandle } from '../db/client.js';
import type { NotionClient } from '../providers/notion-client.js';
import { processOutboxJob } from './sync-processor.js';

export const OUTBOX_QUEUE_NAME = 'dochub-outbox-sync';

export interface OutboxEnqueuePayload {
  outboxJobId: string;
  providerConnId?: string | null;
}

export interface OutboxQueueDispatcher {
  enqueue(payload: OutboxEnqueuePayload): Promise<void>;
  close(): Promise<void>;
}

export function createOutboxQueue(redisUrl: string): OutboxQueueDispatcher {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue<OutboxEnqueuePayload>(OUTBOX_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 3000 },
      removeOnComplete: 500,
      removeOnFail: 1000,
    },
  });

  return {
    enqueue: async (payload) => {
      await queue.add('sync-entry', payload, { jobId: payload.outboxJobId });
    },
    close: async () => {
      await queue.close();
      await connection.quit();
    },
  };
}

export function startInlineOutboxWorker(options: {
  redisUrl: string;
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  notionClient: NotionClient;
}) {
  const connection = new Redis(options.redisUrl, { maxRetriesPerRequest: null });

  const worker = new Worker<OutboxEnqueuePayload>(
    OUTBOX_QUEUE_NAME,
    async (job) => {
      const connId = job.data.providerConnId;
      if (connId) {
        // Gentle per-connection throttle (~2 req/s) to stay safely under Notion's 3 req/s limit
        const rlKey = `ratelimit:notion_conn:${connId}`;
        const hits = await connection.incr(rlKey);
        if (hits === 1) {
          await connection.pexpire(rlKey, 1000);
        } else if (hits > 2) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }

      await processOutboxJob(job.data.outboxJobId, {
        config: options.config,
        dbHandle: options.dbHandle,
        notionClient: options.notionClient,
      });
    },
    {
      connection,
      concurrency: 4,
    },
  );

  return {
    worker,
    close: async () => {
      await worker.close();
      await connection.quit();
    },
  };
}
