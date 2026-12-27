import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { generateOpaqueToken, sha256Hex } from '../crypto/token-cipher.js';
import { type DocHubDb, createDatabase } from './client.js';
import { projects, slotDefs } from './schema.js';

export interface SeedResult {
  projectKey: string;
  created: boolean;
  generatedSecret?: string;
}

export async function seedDefaultProject(db: DocHubDb): Promise<SeedResult> {
  const projectKey = 'rokid-demo-notes';
  const generatedSecret = `dhs_${generateOpaqueToken(24)}`;

  const [inserted] = await db
    .insert(projects)
    .values({
      projectKey,
      name: 'Rokid Demo Notes',
      secretHash: sha256Hex(generatedSecret),
      settings: { allowLocalFallback: true },
    })
    .onConflictDoNothing({ target: projects.projectKey })
    .returning();

  const projectId =
    inserted?.id ??
    (
      await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.projectKey, projectKey))
        .limit(1)
    )[0]?.id;

  if (projectId) {
    await db
      .insert(slotDefs)
      .values({
        projectId,
        slotKey: 'default',
        displayName: '默认图文笔记',
        defaultStrategy: 'daily_subpage',
      })
      .onConflictDoNothing({ target: [slotDefs.projectId, slotDefs.slotKey] });
  }

  return inserted ? { projectKey, created: true, generatedSecret } : { projectKey, created: false };
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required to seed database');
    process.exit(1);
  }
  const handle = createDatabase(databaseUrl);
  seedDefaultProject(handle.db)
    .then(async (res) => {
      if (res.created) {
        console.log(
          `Seeded project "${res.projectKey}" (save secret once): ${res.generatedSecret}`,
        );
      } else {
        console.log(`Project "${res.projectKey}" already exists; skipped.`);
      }
      await handle.close();
    })
    .catch(async (err) => {
      console.error('Seed failed:', err);
      await handle.close();
      process.exit(1);
    });
}
