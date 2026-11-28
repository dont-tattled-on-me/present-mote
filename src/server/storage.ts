// Persistence: Postgres (files registry) + Redis (oauth PKCE, share tokens).
// Both are optional at runtime — without DATABASE_URL / REDIS_URL the app runs
// in "open" mode: library is anonymous, no Discord login, share tokens live in memory.
import { Pool } from 'pg'
import { Redis } from 'ioredis'

export type Present = {
  id: string
  name: string
  pages: number
  createdAt: string
  discordId: string | null
  token: string | null // set when a share link is active
  expiresAt: string | null
}

export type WhitelistEntry = {
  discordId: string
  note: string | null
  addedBy: string | null
  createdAt: string
}

let pool: Pool | null = null

export function dbAvailable() {
  return !!process.env.DATABASE_URL
}

export function getPool(): Pool {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL not set')
  pool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 10 })
  return pool
}

export async function initDb() {
  if (!dbAvailable()) return
  const db = getPool()
  await db.query(`
    CREATE TABLE IF NOT EXISTS presents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'presentation.pdf',
      pages INTEGER NOT NULL DEFAULT 0,
      "discordId" TEXT,
      token TEXT UNIQUE,
      "expiresAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS shares (
      token TEXT PRIMARY KEY,
      "createdBy" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS whitelist (
      "discordId" TEXT PRIMARY KEY,
      note TEXT,
      "addedBy" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)
}

const SELECTS = `id, name, pages, "discordId", token, "expiresAt", "createdAt"`

// ---- Postgres helpers (throw in open mode; callers gate on dbAvailable()) ----

export async function insertPresent(p: { id: string; name: string; pages: number; discordId: string | null }): Promise<Present> {
  const res = await getPool().query(
    `INSERT INTO presents (id, name, pages, "discordId") VALUES ($1, $2, $3, $4)
     RETURNING ${SELECTS}`,
    [p.id, p.name, p.pages, p.discordId]
  )
  return res.rows[0] as Present
}

export async function listPresents(discordId: string | null): Promise<Present[]> {
  const db = getPool()
  const res =
    discordId === null
      ? await db.query(`SELECT ${SELECTS} FROM presents ORDER BY "createdAt" DESC`)
      : await db.query(
          `SELECT ${SELECTS} FROM presents
           WHERE "discordId" = $1 OR "discordId" IS NULL
           ORDER BY "createdAt" DESC`,
          [discordId]
        )
  return res.rows as Present[]
}

export async function getPresent(id: string): Promise<Present | null> {
  const res = await getPool().query(`SELECT ${SELECTS} FROM presents WHERE id = $1`, [id])
  return (res.rows[0] as Present) || null
}

export async function deletePresent(id: string) {
  await getPool().query(`DELETE FROM presents WHERE id = $1`, [id])
}

export async function setShare(presentId: string, token: string | null, expiresAt: string | null, createdBy: string | null) {
  const db = getPool()
  if (token) {
    await db.query(`INSERT INTO shares (token, "createdBy") VALUES ($1, $2) ON CONFLICT (token) DO NOTHING`, [token, createdBy])
    await db.query(`UPDATE presents SET token = $2, "expiresAt" = $3 WHERE id = $1`, [presentId, token, expiresAt])
  } else {
    await db.query(`UPDATE presents SET token = NULL, "expiresAt" = NULL WHERE id = $1`, [presentId])
  }
}

export async function getShare(token: string): Promise<Present | null> {
  const res = await getPool().query(
    `SELECT id, name, pages, token, "expiresAt" FROM presents WHERE token = $1`,
    [token]
  )
  const row = res.rows[0] as Present | undefined
  if (!row) return null
  if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) return null
  return row
}

// ---- Whitelist (Postgres) ----

export async function isWhitelisted(discordId: string): Promise<boolean> {
  const res = await getPool().query(`SELECT 1 FROM whitelist WHERE "discordId" = $1`, [discordId])
  return res.rowCount !== null && res.rowCount > 0
}

export async function listWhitelist(): Promise<WhitelistEntry[]> {
  const res = await getPool().query(
    `SELECT "discordId", note, "addedBy", "createdAt" FROM whitelist ORDER BY "createdAt" DESC`
  )
  return res.rows as WhitelistEntry[]
}

export async function addWhitelist(
  discordId: string,
  note: string | null,
  addedBy: string | null
): Promise<WhitelistEntry> {
  const res = await getPool().query(
    `INSERT INTO whitelist ("discordId", note, "addedBy")
     VALUES ($1, $2, $3)
     ON CONFLICT ("discordId") DO UPDATE SET note = EXCLUDED.note
     RETURNING "discordId", note, "addedBy", "createdAt"`,
    [discordId, note, addedBy]
  )
  return res.rows[0] as WhitelistEntry
}

export async function removeWhitelist(discordId: string): Promise<void> {
  await getPool().query(`DELETE FROM whitelist WHERE "discordId" = $1`, [discordId])
}

// ---- Redis (PKCE + share token cache). Falls back to in-memory when unconfigured. ----

let redis: Redis | null = null
const memStore = new Map<string, { val: string; exp: number }>()

export function getRedis(): Redis | null {
  if (!process.env.REDIS_URL) return null
  redis ??= new Redis(process.env.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  })
  return redis
}

function memGet(key: string): string | null {
  const e = memStore.get(key)
  if (!e) return null
  if (e.exp && e.exp < Date.now()) { memStore.delete(key); return null }
  return e.val
}
function memSet(key: string, val: string, ttlSec?: number) {
  memStore.set(key, { val, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 })
}

export async function kvSet(key: string, val: string, ttlSec?: number) {
  const r = getRedis()
  if (!r) { memSet(key, val, ttlSec); return }
  try { await r.set(key, val, 'EX', ttlSec ?? 3600) } catch { memSet(key, val, ttlSec) }
}

export async function kvGet(key: string): Promise<string | null> {
  const r = getRedis()
  if (!r) return memGet(key)
  try { return await r.get(key) } catch { return memGet(key) }
}

export async function kvDel(key: string) {
  const r = getRedis()
  if (!r) { memStore.delete(key); return }
  try { await r.del(key) } catch { memStore.delete(key) }
}
