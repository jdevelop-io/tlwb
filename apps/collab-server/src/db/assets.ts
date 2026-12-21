import { and, count, eq, sql } from 'drizzle-orm'
import type { Db } from './client'
import { assets } from './schema'

export async function putAsset(
  db: Db,
  input: { boardId: string; hash: string; mime: string; bytes: Uint8Array },
): Promise<'created' | 'exists'> {
  const rows = await db
    .insert(assets)
    .values({
      ...input,
      bytes: Buffer.isBuffer(input.bytes)
        ? input.bytes
        : Buffer.from(input.bytes),
    })
    .onConflictDoNothing()
    .returning({ hash: assets.hash })
  return rows.length > 0 ? 'created' : 'exists'
}

export async function getAsset(
  db: Db,
  boardId: string,
  hash: string,
): Promise<{ mime: string; bytes: Buffer } | undefined> {
  const [row] = await db
    .select({ mime: assets.mime, bytes: assets.bytes })
    .from(assets)
    .where(and(eq(assets.boardId, boardId), eq(assets.hash, hash)))
  return row
}

/** How many images a board stores, and their total size in bytes. */
export async function boardAssetUsage(
  db: Db,
  boardId: string,
): Promise<{ count: number; bytes: number }> {
  const [row] = await db
    .select({
      count: count(),
      bytes: sql<string>`coalesce(sum(octet_length(${assets.bytes})), 0)`,
    })
    .from(assets)
    .where(eq(assets.boardId, boardId))
  return { count: Number(row?.count ?? 0), bytes: Number(row?.bytes ?? 0) }
}

export async function assetExists(
  db: Db,
  boardId: string,
  hash: string,
): Promise<boolean> {
  const [row] = await db
    .select({ hash: assets.hash })
    .from(assets)
    .where(and(eq(assets.boardId, boardId), eq(assets.hash, hash)))
  return row !== undefined
}
