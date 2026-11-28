// Discord OAuth2 (authorization-code + PKCE). Optional: requires
// DISCORD_CLIENT_ID + DISCORD_CLIENT_SECRET. Session = signed cookie.
import { createHash, randomBytes, createHmac } from 'node:crypto'
import type { Context } from 'hono'
import { kvSet, kvGet, kvDel, dbAvailable, isWhitelisted } from './storage'

const DISCORD_AUTHORIZE = 'https://discord.com/oauth2/authorize'
const DISCORD_TOKEN = 'https://discord.com/api/oauth2/token'
const DISCORD_USER = 'https://discord.com/api/users/@me'
const SCOPES = 'identify email'
const SESSION_TTL = 30 * 24 * 3600

function envTrim(key: string): string {
  return (process.env[key] || '').trim()
}

function secret(): string {
  return envTrim('SESSION_SECRET') || 'dev-secret-change-me'
}

// Redirect URI must be a stable, registered URL. Prefer the explicit PUBLIC_ORIGIN
// (required behind a tunnel/proxy where the request host is not the public one).
function originOf(c: Context): string {
  const pub = envTrim('PUBLIC_ORIGIN')
  if (pub) return pub.replace(/\/$/, '')
  const proto = c.req.header('x-forwarded-proto')
  const host = c.req.header('host')
  if (proto && host) return `${proto}://${host}`
  return new URL(c.req.url).origin
}

function redirectUriOf(c: Context): string {
  const explicit = envTrim('DISCORD_REDIRECT_URI')
  if (explicit) return explicit
  return `${originOf(c)}/auth/discord/callback`
}

export function discordConfigured(): boolean {
  return !!(envTrim('DISCORD_CLIENT_ID') && envTrim('DISCORD_CLIENT_SECRET'))
}

export function getOwnerIds(): string[] {
  const raw = envTrim('DISCORD_OWNER_ID')
  if (!raw) return []
  return raw.split(',').map((s) => s.trim()).filter(Boolean)
}

export function isOwner(discordId: string | null | undefined): boolean {
  if (!discordId) return false
  return getOwnerIds().includes(discordId)
}

export async function isAllowedUser(discordId: string): Promise<boolean> {
  if (isOwner(discordId)) return true
  if (dbAvailable()) return await isWhitelisted(discordId)
  return getOwnerIds().length === 0
}

// ---- code verifier / state, stored in redis (or memory) ----

export async function beginLogin(c: Context): Promise<Response> {
  const clientId = envTrim('DISCORD_CLIENT_ID')
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(16).toString('base64url')
  await kvSet(`oauth:verifier:${state}`, verifier, 600)
  await kvSet(`oauth:state:${state}`, '1', 600)
  const redirectUri = redirectUriOf(c)
  const url = new URL(DISCORD_AUTHORIZE)
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'consent',
  }).toString()
  return c.redirect(url)
}

export async function handleCallback(c: Context): Promise<Response> {
  const code = c.req.query('code')
  const state = c.req.query('state')
  if (!code || !state) return c.text('missing code/state', 400)
  if (!(await kvGet(`oauth:state:${state}`))) return c.text('invalid state (CSRF or expired)', 400)
  await kvDel(`oauth:state:${state}`)
  const verifier = await kvGet(`oauth:verifier:${state}`)
  await kvDel(`oauth:verifier:${state}`)
  if (!verifier) return c.text('expired oauth verifier', 400)
  const redirectUri = redirectUriOf(c)

  const tokRes = await fetch(DISCORD_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: envTrim('DISCORD_CLIENT_ID'),
      client_secret: envTrim('DISCORD_CLIENT_SECRET'),
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  })
  if (!tokRes.ok) {
    const body = await tokRes.text()
    console.error('discord token exchange failed:', tokRes.status, body)
    return c.text('discord token exchange failed', 502)
  }
  const { access_token } = (await tokRes.json()) as { access_token: string }

  const userRes = await fetch(DISCORD_USER, { headers: { Authorization: `Bearer ${access_token}` } })
  if (!userRes.ok) return c.text('discord user fetch failed', 502)
  const user = (await userRes.json()) as { id: string; username: string; email: string | null }

  if (!(await isAllowedUser(user.id))) {
    return c.redirect('/library?auth=denied')
  }

  // opaque session: base64url(payload).hmac — stateless, no per-session redis row
  const payload = Buffer.from(JSON.stringify({
    sub: user.id,
    username: user.username,
    email: user.email,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL,
  })).toString('base64url')
  const sig = createHmac('sha256', secret()).update(payload).digest('base64url')
  const session = `${payload}.${sig}`

  const secure = originOf(c).startsWith('https://') ? '; Secure' : ''
  c.header('Set-Cookie', `session=${session}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${SESSION_TTL}`)
  return c.redirect('/library')
}

export function getUser(c: Context): { sub: string; username: string; email: string | null } | null {
  const cookie = c.req.header('cookie') || ''
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/)
  if (!m) return null
  const [payload, sig] = m[1].split('.')
  if (!payload || !sig) return null
  const expected = createHmac('sha256', secret()).update(payload).digest('base64url')
  if (sig !== expected) return null
  try {
    const u = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof u.exp !== 'number' || u.exp < Math.floor(Date.now() / 1000)) return null
    return { sub: u.sub, username: u.username, email: u.email }
  } catch {
    return null
  }
}

export function logoutCookie(): Record<string, string> {
  return { 'Set-Cookie': 'session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' }
}
