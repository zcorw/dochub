import { Redis } from 'ioredis';

export interface RedisHandle {
  client: Redis;
  close: () => Promise<void>;
}

export function createRedis(redisUrl: string): RedisHandle {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    lazyConnect: false,
    enableReadyCheck: true,
  });

  return {
    client,
    close: async () => {
      await client.quit();
    },
  };
}

export async function checkRedisHealth(client: Redis): Promise<boolean> {
  try {
    const res = await client.ping();
    return res === 'PONG';
  } catch {
    return false;
  }
}
