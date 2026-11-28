import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { cors } from 'hono/cors'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { join, extname } from 'path'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import '../polyfills/path2d'
import * as pdfjsLib from 'pdfjs-dist'
import { createCanvas } from '@napi-rs/canvas'
import * as store from './storage'
import { discordConfigured, beginLogin, handleCallback, getUser, logoutCookie, isOwner, isAllowedUser, getOwnerIds } from './auth'
import { readdirSync, unlinkSync } from 'fs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const PDFJS_DIR = join(__dirname, '..', '..', 'node_modules/pdfjs-dist')
pdfjsLib.GlobalWorkerOptions.workerSrc = join(PDFJS_DIR, 'build/pdf.worker.mjs')

const UPLOAD_DIR = join(__dirname, '..', '..', 'uploads')
if (!existsSync(UPLOAD_DIR)) mkdirSync(UPLOAD_DIR, { recursive: true })

store.initDb().catch((e) => console.error('db init failed:', e.message))

export type Slide = {
  pageNum: number
  buffer: Buffer
  width: number
  height: number
}

export type PresentationState = {
  pdfId: string | null
  currentPage: number
  totalPages: number
  connectedClients: Set<WebSocket>
}

// One presentation state per connected client group (session id in the WS URL).
export const state: PresentationState = {
  pdfId: null,
  currentPage: 0,
  totalPages: 0,
  connectedClients: new Set(),
}

export const sessions = new Map<string, PresentationState>()

export function sessionFor(id: string | null | undefined): PresentationState {
  const key = id || '_'
  let s = sessions.get(key)
  if (!s) {
    s = { pdfId: null, currentPage: 0, totalPages: 0, connectedClients: new Set() }
    sessions.set(key, s)
  }
  return s
}

const pdfDocCache = new Map<string, Promise<any>>()
const slideCache = new Map<string, Promise<Slide>>()

function getPdfDoc(pdfPath: string) {
  let docPromise = pdfDocCache.get(pdfPath)
  if (!docPromise) {
    const data = new Uint8Array(readFileSync(pdfPath))
    docPromise = pdfjsLib.getDocument({
      data,
      workerSrc: pdfjsLib.GlobalWorkerOptions.workerSrc,
      standardFontDataUrl: `${PDFJS_DIR}/standard_fonts/`,
    }).promise.catch((err) => {
      pdfDocCache.delete(pdfPath)
      throw err
    })
    pdfDocCache.set(pdfPath, docPromise)
  }
  return docPromise
}

async function getPdfPageCount(pdfPath: string): Promise<number> {
  const pdf = await getPdfDoc(pdfPath)
  return pdf.numPages
}

function renderPdfPage(pdfPath: string, pageNum: number): Promise<Slide | null> {
  const key = `${pdfPath}#${pageNum}`
  let slidePromise = slideCache.get(key)
  if (!slidePromise) {
    slidePromise = (async () => {
      const pdf = await getPdfDoc(pdfPath)
      if (pageNum < 1 || pageNum > pdf.numPages) return null
      const page = await pdf.getPage(pageNum)
      const viewport = page.getViewport({ scale: 2.0 })
      const canvas = createCanvas(viewport.width, viewport.height)
      const context = canvas.getContext('2d')
      context.fillStyle = 'white'
      context.fillRect(0, 0, viewport.width, viewport.height)
      await page.render({ canvasContext: context, viewport }).promise
      return {
        pageNum,
        buffer: canvas.toBuffer('image/png'),
        width: viewport.width,
        height: viewport.height,
      }
    })().catch((err) => {
      slideCache.delete(key)
      throw err
    })
    slideCache.set(key, slidePromise)
  }
  return slidePromise
}

function broadcastTo(session: PresentationState, message: object, exclude?: WebSocket) {
  const data = JSON.stringify(message)
  for (const client of session.connectedClients) {
    if (client !== exclude && client.readyState === WebSocket.OPEN) {
      client.send(data)
    }
  }
}

function slideMeta(pdfId: string | null, pageIdx: number, totalPages: number) {
  if (!pdfId || pageIdx < 0 || pageIdx >= totalPages) return null
  return {
    pageNum: pageIdx + 1,
    imageData: `/api/slides/${encodeURIComponent(pdfId)}/${pageIdx + 1}`,
    width: 0,
    height: 0,
  }
}

export function statePayload(session: PresentationState) {
  return {
    pdfId: session.pdfId,
    currentPage: session.currentPage,
    totalPages: session.totalPages,
    currentSlide: slideMeta(session.pdfId, session.currentPage, session.totalPages),
    nextSlide: slideMeta(session.pdfId, session.currentPage + 1, session.totalPages),
  }
}

export function navigate(session: PresentationState, direction: 'next' | 'prev', exclude?: WebSocket) {
  if (direction === 'next' && session.currentPage < session.totalPages - 1) {
    session.currentPage++
  } else if (direction === 'prev' && session.currentPage > 0) {
    session.currentPage--
  }

  // Broadcast to ALL clients including sender (so controller gets response)
  broadcastTo(session, {
    type: 'navigate',
    payload: statePayload(session),
  }, exclude)
}

const app = new Hono()

app.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Content-Type'], maxAge: 86400 }))
app.get('/', (c) => c.redirect('/display'))
app.get('/display', (c) => c.html(DISPLAY_HTML))
app.get('/display/:sid', (c) => c.html(DISPLAY_HTML))
app.get('/controller', (c) => c.html(CONTROLLER_HTML))
app.get('/controller/:sid', (c) => c.html(CONTROLLER_HTML))
app.get('/library', (c) => c.html(LIBRARY_HTML))

// ---- Discord OAuth ----
app.get('/auth/discord', (c) => {
  if (!discordConfigured()) return c.redirect('/library?auth=off')
  return beginLogin(c)
})
app.get('/auth/discord/callback', (c) => {
  if (!discordConfigured()) return c.text('discord auth not configured', 400)
  return handleCallback(c)
})
app.get('/api/me', async (c) => {
  let user = getUser(c)
  if (user && !(await isAllowedUser(user.sub))) {
    c.header('Set-Cookie', logoutCookie()['Set-Cookie'])
    user = null
  }
  return c.json({
    discord: discordConfigured(),
    user,
    isOwner: isOwner(user?.sub),
    db: store.dbAvailable(),
  })
})
app.get('/auth/logout', (c) => {
  c.header('Set-Cookie', logoutCookie()['Set-Cookie'])
  return c.redirect('/library')
})

// ---- Whitelist (owner-only, Postgres) ----
app.get('/api/whitelist', async (c) => {
  const user = getUser(c)
  if (!user || !isOwner(user.sub)) return c.json({ error: 'Forbidden' }, 403)
  if (!store.dbAvailable()) return c.json({ error: 'Database not configured' }, 503)
  return c.json({ items: await store.listWhitelist(), owners: getOwnerIds() })
})

app.post('/api/whitelist', async (c) => {
  const user = getUser(c)
  if (!user || !isOwner(user.sub)) return c.json({ error: 'Forbidden' }, 403)
  if (!store.dbAvailable()) return c.json({ error: 'Database not configured' }, 503)
  const body = await c.req.json<{ discordId?: string; note?: string }>().catch(() => ({}))
  const discordId = (body.discordId || '').trim()
  if (!/^\d{15,22}$/.test(discordId)) {
    return c.json({ error: 'Invalid Discord user ID (15-22 digits)' }, 400)
  }
  const item = await store.addWhitelist(discordId, body.note?.trim() || null, user.sub)
  return c.json({ ok: true, item })
})

app.delete('/api/whitelist/:discordId', async (c) => {
  const user = getUser(c)
  if (!user || !isOwner(user.sub)) return c.json({ error: 'Forbidden' }, 403)
  if (!store.dbAvailable()) return c.json({ error: 'Database not configured' }, 503)
  const discordId = c.req.param('discordId').trim()
  await store.removeWhitelist(discordId)
  return c.json({ ok: true })
})

// ---- PDF download (session or shared) ----
function findPdf(id: string): string | null {
  const p = join(UPLOAD_DIR, `${id}.pdf`)
  return existsSync(p) ? p : null
}

app.get('/pdf/:id', async (c) => {
  const id = c.req.param('id')
  if (/^[0-9a-f-]{36}$/i.test(id)) {
    const p = findPdf(id)
    if (p) return c.body(readFileSync(p), 200, { 'Content-Type': 'application/pdf' })
  }
  // shared by token
  if (store.dbAvailable()) {
    const row = await store.getShare(id)
    if (row) {
      const p = findPdf(row.id)
      if (p) return c.body(readFileSync(p), 200, { 'Content-Type': 'application/pdf' })
    }
  }
  return c.notFound()
})

// ---- Upload (persisted when db is configured) ----
app.post('/api/upload', async (c) => {
  let formData: FormData
  try {
    formData = await c.req.formData()
  } catch {
    return c.json({ error: 'Invalid request: expected multipart/form-data' }, 400)
  }

  const file = formData.get('pdf') as File | null
  const session = sessionFor(formData.get('session'))
  const user = getUser(c)

  if (!file || extname(file.name).toLowerCase() !== '.pdf') {
    return c.json({ error: 'Invalid file: must be a PDF' }, 400)
  }

  const id = crypto.randomUUID()
  const pdfPath = join(UPLOAD_DIR, `${id}.pdf`)
  writeFileSync(pdfPath, Buffer.from(await file.arrayBuffer()))

  try {
    const totalPages = await getPdfPageCount(pdfPath)

    if (totalPages === 0) {
      return c.json({ error: 'PDF has no pages' }, 400)
    }

    session.pdfId = id
    session.currentPage = 0
    session.totalPages = totalPages

    let saved = false
    if (store.dbAvailable()) {
      try {
        await store.insertPresent({ id, name: file.name, pages: totalPages, discordId: user?.sub ?? null })
        saved = true
      } catch (e) {
        console.error('db insert failed:', e instanceof Error ? e.message : e)
      }
    }

    renderPdfPage(pdfPath, 1).catch(() => {})
    broadcastTo(session, { type: 'state', payload: statePayload(session) })

    return c.json({ id, totalPages, saved })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes('Invalid PDF') || msg.includes('corrupt') || msg.includes('password') || msg.includes('EOF') || msg.includes('missing') || msg.includes('stream') || msg.includes('dictionary') || msg.includes('empty')) {
      return c.json({ error: 'Invalid or corrupted PDF file' }, 400)
    }
    console.error('PDF processing error:', e)
    return c.json({ error: 'Failed to process PDF' }, 500)
  }
})

// ---- Load a saved PDF into a session (pull-by-uuid) ----
app.post('/api/load', async (c) => {
  const { id, session: sid } = await c.req.json<{ id: string; session?: string }>()
  if (!/^[0-9a-f-]{36}$/i.test(id || '')) return c.json({ error: 'Invalid id' }, 400)
  const pdfPath = findPdf(id)
  if (!pdfPath) return c.json({ error: 'Not found' }, 404)

  const session = sessionFor(sid)
  const totalPages = await getPdfPageCount(pdfPath)
  if (totalPages === 0) return c.json({ error: 'PDF has no pages' }, 400)

  session.pdfId = id
  session.currentPage = 0
  session.totalPages = totalPages
  renderPdfPage(pdfPath, 1).catch(() => {})
  broadcastTo(session, { type: 'state', payload: statePayload(session) })
  return c.json({ id, totalPages })
})

// ---- Navigation (REST) ----
app.post('/api/navigate', async (c) => {
  const { direction, session: sid } = await c.req.json<{ direction: 'next' | 'prev'; session?: string }>()
  const session = sessionFor(sid)
  navigate(session, direction)
  return c.json(statePayload(session))
})

// ---- Current state (REST) ----
app.get('/api/state', (c) => {
  return c.json(statePayload(sessionFor(c.req.query('session'))))
})

// ---- Slide PNG (lazy per-page render + immutable HTTP cache) ----
app.get('/api/slides/:pdfId/:page', async (c) => {
  const pdfId = c.req.param('pdfId')
  const page = Number(c.req.param('page'))
  if (!/^[0-9a-f-]{36}$/i.test(pdfId) || !Number.isInteger(page) || page < 1) {
    return c.text('Invalid slide request', 400)
  }
  const pdfPath = findPdf(pdfId)
  if (!pdfPath) return c.notFound()
  const slide = await renderPdfPage(pdfPath, page)
  if (!slide) return c.notFound()
  return c.body(slide.buffer, 200, {
    'Content-Type': 'image/png',
    'Cache-Control': 'public, max-age=31536000, immutable',
  })
})

// ---- Resolve an id (uuid or share token) to a pull location ----
app.get('/api/resolve/:id', async (c) => {
  const id = c.req.param('id')
  if (/^[0-9a-f-]{36}$/i.test(id) && findPdf(id)) {
    return c.json({ kind: 'pdf', id })
  }
  if (store.dbAvailable()) {
    const row = await store.getShare(id)
    if (row) return c.json({ kind: 'share', id: row.id, name: row.name, pages: row.pages })
  }
  return c.json({ kind: 'none', id })
})

// ---- Library (listing by uuid) ----
app.get('/api/library', async (c) => {
  const user = getUser(c)
  if (!store.dbAvailable()) return c.json({ items: [], discord: discordConfigured() })
  const items = await store.listPresents(user?.sub ?? null)
  return c.json({
    items: items.map((p) => ({
      id: p.id, name: p.name, pages: p.pages, createdAt: p.createdAt,
      shared: !!p.token, expiresAt: p.expiresAt,
      url: `/display/${p.id}`,
    })),
    discord: discordConfigured(),
    user,
  })
})

app.delete('/api/library/:id', async (c) => {
  const id = c.req.param('id')
  if (store.dbAvailable()) await store.deletePresent(id).catch(() => {})
  const p = join(UPLOAD_DIR, `${id}.pdf`)
  if (existsSync(p)) unlinkSync(p)
  return c.json({ ok: true })
})

// ---- Sharing ----
app.post('/api/share/:id', async (c) => {
  const id = c.req.param('id')
  if (!store.dbAvailable()) return c.json({ error: 'Sharing requires the database (set DATABASE_URL)' }, 503)
  const present = await store.getPresent(id)
  if (!present) return c.json({ error: 'Not found' }, 404)

  const { ttlDays } = await c.req.json<{ ttlDays?: number }>().catch(() => ({}))
  const days = Math.min(Math.max(Number(ttlDays) || 7, 1), 90)
  const token = crypto.randomUUID()
  const expiresAt = new Date(Date.now() + days * 86400_000).toISOString()
  await store.setShare(id, token, expiresAt, getUser(c)?.sub ?? null)
  await store.kvSet(`share:${token}`, id, days * 86400)

  const origin = process.env.PUBLIC_ORIGIN || `${c.req.header('x-forwarded-proto') || 'http'}://${c.req.header('host')}`
  return c.json({
    token,
    url: `${origin}/display/${token}`,
    pdfUrl: `${origin}/pdf/${token}`,
    expiresAt,
  })
})

app.delete('/api/share/:id', async (c) => {
  const id = c.req.param('id')
  if (!store.dbAvailable()) return c.json({ error: 'Sharing requires the database (set DATABASE_URL)' }, 503)
  const present = await store.getPresent(id)
  if (present?.token) {
    await store.kvDel(`share:${present.token}`)
    await store.setShare(id, null, null, null)
  }
  return c.json({ ok: true })
})

// Serve static files in production
const DIST_DIR = join(__dirname, '..', '..', 'dist')
if (existsSync(DIST_DIR)) {
  app.use('/assets/*', serveStatic({ root: DIST_DIR }))
}

export default app

const DISPLAY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Presentation Display</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { background: #000; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, sans-serif; }
    #slide { max-width: 100%; max-height: 100vh; object-fit: contain; transition: opacity 0.15s ease; }
    #slide.loading { opacity: 0.45; }
    .status { position: fixed; bottom: 20px; right: 20px; color: #666; font-size: 14px; z-index: 1; }
    .connecting { color: #ffa500; }
    .connected { color: #00ff00; }
    .disconnected { color: #ff0000; }
    #fsBtn {
      position: fixed; top: 16px; right: 16px; z-index: 2;
      width: 48px; height: 48px; border: none; border-radius: 10px;
      background: rgba(255,255,255,0.12); color: #fff; font-size: 22px; line-height: 1;
      cursor: pointer; opacity: 0.35; transition: opacity 0.3s;
    }
    #fsBtn:hover, body:hover #fsBtn { opacity: 0.9; }
    #placeholder { color: #444; text-align: center; display: flex; flex-direction: column; gap: 10px; }
    #placeholder svg { opacity: 0.5; }
    #placeholder .sub { font-size: 14px; color: #333; }
  </style>
</head>
<body>
  <img id="slide" src="" alt="Slide" loading="lazy" decoding="async" style="display: none;" />
  <div id="placeholder" style="display: none;">
    <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>
    <div>No presentation loaded</div>
    <div class="sub">Upload a PDF from the controller, or open a shared link</div>
  </div>
  <button id="fsBtn" title="Toggle fullscreen" aria-label="Toggle fullscreen">&#x26F6;</button>
  <div id="status" class="status connecting">Connecting...</div>
  <script>
    // /display, /display/<sessionId>, /display/<shareToken>
    const dispIdx = location.pathname.indexOf('/display');
    const part = dispIdx >= 0 ? (location.pathname.slice(dispIdx + 8).split('/')[1] || null) : null;
    const slide = document.getElementById('slide');
    const placeholder = document.getElementById('placeholder');
    const status = document.getElementById('status');
    const fsBtn = document.getElementById('fsBtn');
    let ws;
    let activeSid = null;
    let pingTimer = null;
    let retryTimer = null;
    let retryDelay = 300;
    const preloaded = new Set();

    function slideUrl(pdfId, pageNum) {
      return '/api/slides/' + encodeURIComponent(pdfId) + '/' + pageNum;
    }
    function setSlideImg(img, url) {
      if (!url || img.dataset.src === url) return;
      img.dataset.src = url;
      img.classList.add('loading');
      img.onload = () => img.classList.remove('loading');
      img.onerror = () => img.classList.remove('loading');
      img.src = url;
      if (img.complete && img.naturalWidth > 0) img.classList.remove('loading');
    }
    function preloadSlides(pdfId, pageIdx, total) {
      if (!pdfId || !total) return;
      const run = () => {
        [pageIdx + 1, pageIdx + 2, pageIdx + 3, pageIdx - 1].forEach((idx) => {
          if (idx >= 0 && idx < total) {
            const url = slideUrl(pdfId, idx + 1);
            if (!preloaded.has(url)) {
              preloaded.add(url);
              const img = new Image();
              img.decoding = 'async';
              img.src = url;
            }
          }
        });
      };
      if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 500 });
      else setTimeout(run, 150);
    }
    function show(loaded) {
      slide.style.display = loaded ? 'block' : 'none';
      placeholder.style.display = loaded ? 'none' : 'flex';
    }
    function applySlide(payload) {
      if (payload && payload.currentSlide) {
        setSlideImg(slide, payload.currentSlide.imageData);
        show(true);
        preloadSlides(payload.pdfId, payload.currentPage, payload.totalPages);
      } else {
        show(false);
      }
    }
    function newSid() {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
    }

    function connect(sessionId) {
      activeSid = sessionId;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.onclose = null;
        ws.close();
      }
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
      ws.onopen = () => {
        retryDelay = 300;
        ws.send(JSON.stringify({ type: 'init', session: activeSid || null }));
        status.textContent = 'Connected'; status.className = 'status connected';
        pingTimer = setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
        }, 25000);
      };
      ws.onclose = () => {
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
        status.textContent = 'Reconnecting...'; status.className = 'status disconnected';
        const delay = retryDelay;
        retryDelay = Math.min(retryDelay * 2, 3000);
        retryTimer = setTimeout(() => connect(activeSid), delay);
      };
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'pong') return;
        if (msg.type === 'state' || msg.type === 'navigate' || msg.type === 'pdfLoaded') {
          applySlide(msg.payload);
        }
      };
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (!ws || ws.readyState !== WebSocket.OPEN)) {
        connect(activeSid);
      }
    });
    window.addEventListener('online', () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) connect(activeSid);
    });

    // A shared token is not a live session: pull the PDF into a fresh session, then follow it.
    if (part) {
      fetch('/api/resolve/' + encodeURIComponent(part)).then(r => r.json()).then(async (res) => {
        let sid;
        if (res.kind === 'share' || res.kind === 'pdf') {
          sid = newSid();
          const load = await fetch('/api/load', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: res.id, session: sid }),
          }).then(r => r.json());
          if (!load.id) { status.textContent = 'Link expired or invalid'; status.className = 'status disconnected'; return; }
        } else {
          sid = part;
        }
        connect(sid);
        history.replaceState(null, '', '/display/' + encodeURIComponent(sid));
      }).catch(() => connect(part));
    } else {
      connect(null);
    }

    function isFs() { return document.fullscreenElement || document.webkitFullscreenElement; }
    function toggleFs() {
      const el = isFs();
      if (el) {
        (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      } else {
        (document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen).call(document.documentElement);
      }
    }
    fsBtn.addEventListener('click', toggleFs);
    document.addEventListener('fullscreenchange', () => {
      fsBtn.textContent = isFs() ? '\u2715' : '\u26F6';
    });
    window.addEventListener('keydown', (e) => { if (e.key === 'f' || e.key === 'F') toggleFs(); });
  </script>
</body>
</html>`

const CONTROLLER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <title>Presentation Controller</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html { touch-action: manipulation; }
    body {
      font-family: system-ui, sans-serif; background: #f5f5f5;
      min-height: 100vh; min-height: 100dvh;
      padding: 12px 16px calc(16px + env(safe-area-inset-bottom));
      -webkit-user-select: none; user-select: none;
      -webkit-tap-highlight-color: transparent;
    }
    .container { max-width: 720px; margin: 0 auto; }
    h1 { text-align: center; margin-bottom: 12px; font-size: 1.25rem; color: #333; }
    .upload-box { position: relative; background: white; padding: 16px; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); margin-bottom: 12px; }
    .upload-btn { display: block; padding: 14px 24px; background: #007aff; color: white; border-radius: 10px; text-align: center; font-size: 17px; font-weight: 600; cursor: pointer; -webkit-tap-highlight-color: transparent; user-select: none; }
    .upload-btn:active { background: #0056d6; }
    .upload-btn.busy { background: #ccc; }
    /* The file input must stay in the render tree (display:none breaks the
       picker on iOS). Keep it real but visually collapsed; the label opens it. */
    .upload-box input[type=file] { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); border: 0; }
    .library-link { text-align: center; margin-bottom: 12px; }
    .library-link a { color: #007aff; font-size: 14px; }
    /* Mobile: previews stack, nav sits BETWEEN them. Desktop: nav sits ABOVE,
       previews side by side. */
    .stage { display: grid; gap: 12px; grid-template-areas: "current" "controls" "next"; margin-bottom: 8px; }
    .stage .slide-box.current { grid-area: current; }
    .stage .slide-box.next { grid-area: next; }
    .stage .controls { grid-area: controls; }
    @media (min-width: 700px) {
      .stage { grid-template-areas: "controls" "current next"; }
      .stage .controls { flex-direction: row; justify-content: center; }
    }
    .slide-box { background: white; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); overflow: hidden; }
    .slide-box h3 { padding: 10px 12px; margin: 0; background: #f8f8f8; border-bottom: 1px solid #eee; font-size: 13px; color: #666; }
    .slide-box img { width: 100%; display: block; transition: opacity 0.15s ease; }
    .slide-box img.loading { opacity: 0.45; }
    #nextSlide { opacity: 0.65; }
    .controls { display: flex; gap: 12px; }
    .controls button {
      flex: 1; padding: 16px 8px; font-size: 18px; border: none; border-radius: 14px;
      cursor: pointer; font-weight: 600; touch-action: manipulation;
    }
    .prev-btn { background: #fff; color: #007aff; border: 2px solid #007aff; }
    .next-btn { background: #007aff; color: white; }
    .controls button:disabled { opacity: 0.35; }
    .prev-btn:disabled { border-color: #ccc; color: #999; }
    .page-info { text-align: center; margin: 10px 0 4px; color: #333; font-size: 15px; font-variant-numeric: tabular-nums; }
    .hint { text-align: center; color: #999; font-size: 12px; margin-bottom: 8px; }
    .share-box { background: white; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); padding: 12px; margin-top: 12px; display: none; }
    .share-box h4 { font-size: 13px; color: #666; margin-bottom: 8px; }
    .share-btns { display: flex; gap: 8px; }
    .share-btns button { flex: 1; padding: 10px 8px; font-size: 14px; border: none; border-radius: 8px; cursor: pointer; font-weight: 600; }
    .share-btns select { flex: 0 0 auto; font-size: 14px; padding: 10px 8px; border: 1px solid #ddd; border-radius: 8px; }
    .share-create { background: #34c759; color: white; }
    .share-stop { background: #fff; color: #ff3b30; border: 2px solid #ff3b30 !important; }
    .share-copy { background: #fff; color: #007aff; border: 2px solid #007aff !important; }
    .share-link { word-break: break-all; font-size: 13px; color: #333; margin-bottom: 4px; }
    .share-exp { font-size: 12px; color: #999; }
    .status { text-align: center; padding: 6px; font-size: 13px; }
    .status.connected { color: #00cc00; }
    .status.disconnected { color: #ff0000; }
    .status.connecting { color: #ffa500; }
  </style>
</head>
<body>
  <div class="container">
    <h1>📱 Presentation Controller</h1>
    <div class="upload-box">
      <input type="file" id="pdfInput" accept="application/pdf,.pdf" />
      <label for="pdfInput" class="upload-btn" id="uploadBtn">Upload PDF</label>
    </div>
    <div class="library-link"><a id="libraryLink" href="/library">Saved presentations →</a></div>
    <div id="slidesArea" class="stage" style="display: none;">
      <div class="slide-box current">
        <h3>Current Slide</h3>
        <img id="currentSlide" src="" alt="Current" loading="lazy" decoding="async" />
      </div>
      <div class="controls">
        <button class="prev-btn" id="prevBtn" disabled>⟵ Previous</button>
        <button class="next-btn" id="nextBtn" disabled>Next ⟶</button>
      </div>
      <div class="slide-box next">
        <h3>Next Slide</h3>
        <img id="nextSlide" src="" alt="Next" loading="lazy" decoding="async" />
      </div>
      <div class="page-info">
        <span id="pageInfo">Slide 1 of 1</span>
      </div>
      <div class="hint">Swipe left/right to change slides</div>
    </div>
    <div id="shareBox" class="share-box">
      <h4>Share</h4>
      <div id="shareEmpty" style="font-size: 13px; color: #999;">No active link.</div>
      <div id="shareActive" style="display: none;">
        <div class="share-link" id="shareLink"></div>
        <div class="share-exp" id="shareExp"></div>
        <div class="share-btns" style="margin-top: 8px;">
          <button class="share-copy" id="shareCopy">Copy link</button>
          <button class="share-stop" id="shareStop">Stop sharing</button>
        </div>
      </div>
      <div class="share-btns" id="shareCreateRow" style="margin-top: 8px;">
        <select id="shareTtl">
          <option value="1">1 day</option>
          <option value="7" selected>7 days</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
        </select>
        <button class="share-create" id="shareCreate">Create share link</button>
      </div>
    </div>
    <div id="status" class="status connecting">Connecting...</div>
  </div>
  <script>
    // /controller or /controller/<id> where id is a session id (live), a stored uuid,
    // or a share token. Stored pdfs/tokens are pulled into a fresh session via /api/load.
    const ctrlIdx = location.pathname.indexOf('/controller');
    const part = ctrlIdx >= 0 ? (location.pathname.slice(ctrlIdx + 11).split('/')[1] || null) : null;
    let sessionId = part; // null = default shared session (pairs with plain /display)
    let ws;
    let pingTimer = null;
    let retryTimer = null;
    let retryDelay = 300;
    const preloaded = new Set();

    function slideUrl(pdfId, pageNum) {
      return '/api/slides/' + encodeURIComponent(pdfId) + '/' + pageNum;
    }
    function setSlideImg(img, url) {
      if (!url || img.dataset.src === url) return;
      img.dataset.src = url;
      img.classList.add('loading');
      img.onload = () => img.classList.remove('loading');
      img.onerror = () => img.classList.remove('loading');
      img.src = url;
      if (img.complete && img.naturalWidth > 0) img.classList.remove('loading');
    }
    function preloadSlides(pdfId, pageIdx, total) {
      if (!pdfId || !total) return;
      const run = () => {
        [pageIdx + 1, pageIdx + 2, pageIdx + 3, pageIdx - 1].forEach((idx) => {
          if (idx >= 0 && idx < total) {
            const url = slideUrl(pdfId, idx + 1);
            if (!preloaded.has(url)) {
              preloaded.add(url);
              const img = new Image();
              img.decoding = 'async';
              img.src = url;
            }
          }
        });
      };
      if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 500 });
      else setTimeout(run, 150);
    }

    function applyControllerState(payload) {
      totalPages = payload.totalPages;
      currentPage = payload.currentPage;
      if (payload.pdfId) currentId = payload.pdfId;
      if (payload.currentSlide) setSlideImg(currentSlide, payload.currentSlide.imageData);
      if (payload.nextSlide) {
        nextSlide.style.display = 'block';
        setSlideImg(nextSlide, payload.nextSlide.imageData);
      } else {
        nextSlide.style.display = 'none';
        nextSlide.dataset.src = '';
        nextSlide.removeAttribute('src');
      }
      updateUI();
      preloadSlides(currentId, currentPage, totalPages);
    }

    function connect(sid) {
      sessionId = sid;
      const libLink = document.getElementById('libraryLink');
      if (libLink) libLink.href = sid ? '/library?session=' + encodeURIComponent(sid) : '/library';
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.onclose = null;
        ws.close();
      }
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
      ws.onopen = () => {
        retryDelay = 300;
        ws.send(JSON.stringify({ type: 'init', session: sessionId || null }));
        status.textContent = 'Connected'; status.className = 'status connected';
        pingTimer = setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
        }, 25000);
      };
      ws.onclose = () => {
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
        status.textContent = 'Reconnecting...'; status.className = 'status disconnected';
        const delay = retryDelay;
        retryDelay = Math.min(retryDelay * 2, 3000);
        retryTimer = setTimeout(() => connect(sessionId), delay);
      };
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'pong') return;
        if (msg.type === 'state') {
          if (msg.payload.pdfId) {
            slidesArea.style.display = 'grid';
            applyControllerState(msg.payload);
            refreshShare();
          }
        } else if (msg.type === 'navigate') {
          applyControllerState(msg.payload);
        }
      };
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (!ws || ws.readyState !== WebSocket.OPEN)) {
        connect(sessionId);
      }
    });
    window.addEventListener('online', () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) connect(sessionId);
    });

    const status = document.getElementById('status');
    const uploadBtn = document.getElementById('uploadBtn');
    const pdfInput = document.getElementById('pdfInput');
    const slidesArea = document.getElementById('slidesArea');
    const currentSlide = document.getElementById('currentSlide');
    const nextSlide = document.getElementById('nextSlide');
    const pageInfo = document.getElementById('pageInfo');
    const prevBtn = document.getElementById('prevBtn');
    const nextBtn = document.getElementById('nextBtn');
    const shareBox = document.getElementById('shareBox');
    const shareEmpty = document.getElementById('shareEmpty');
    const shareActive = document.getElementById('shareActive');
    const shareCreateRow = document.getElementById('shareCreateRow');
    const shareLink = document.getElementById('shareLink');
    const shareExp = document.getElementById('shareExp');
    const shareTtl = document.getElementById('shareTtl');
    let totalPages = 0;
    let currentPage = 0;
    let currentId = null;
    let shareInfo = null;

    function updateUI() {
      pageInfo.textContent = 'Slide ' + (currentPage + 1) + ' of ' + totalPages;
      prevBtn.disabled = currentPage === 0;
      nextBtn.disabled = currentPage >= totalPages - 1;
    }

    function newSid() {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
    }

    if (part) {
      // Look up the id: live session ids never appear in the db, uuids/tokens resolve.
      fetch('/api/resolve/' + encodeURIComponent(part)).then(r => r.json()).then(res => {
        if (res.kind === 'pdf' || res.kind === 'share') {
          const sid = newSid();
          fetch('/api/load', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: res.id, session: sid }),
          }).then(r => r.json()).then(load => {
            if (!load.id) { status.textContent = 'Not found'; status.className = 'status disconnected'; return; }
            connect(sid);
            history.replaceState(null, '', '/controller/' + encodeURIComponent(sid));
          }).catch(() => connect(part));
        } else {
          connect(part); // treat as a live session id
        }
      }).catch(() => connect(part));
    } else {
      connect(null);
    }

    function setBusy(busy) {
      uploadBtn.textContent = busy ? 'Uploading...' : 'Upload PDF';
      uploadBtn.classList.toggle('busy', busy);
    }
    // Reset when the native file dialog closes without a selection (user canceled)
    window.addEventListener('focus', () => {
      if (uploadBtn.textContent === 'Uploading...') setBusy(false);
    });

    pdfInput.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) { setBusy(false); return; }
      setBusy(true);
      try {
        const formData = new FormData();
        formData.append('pdf', file);
        if (sessionId) formData.append('session', sessionId);
        const res = await fetch('/api/upload', { method: 'POST', body: formData });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) alert('Upload failed: ' + (body.error || res.status));
      } catch (err) {
        alert('Upload failed: ' + err.message);
      }
      setBusy(false);
      pdfInput.value = '';
    });

    function go(direction) {
      if (currentId && totalPages > 0) {
        const nextIdx = direction === 'next'
          ? Math.min(currentPage + 1, totalPages - 1)
          : Math.max(currentPage - 1, 0);
        if (nextIdx !== currentPage) {
          currentPage = nextIdx;
          setSlideImg(currentSlide, slideUrl(currentId, currentPage + 1));
          if (currentPage + 1 < totalPages) {
            nextSlide.style.display = 'block';
            setSlideImg(nextSlide, slideUrl(currentId, currentPage + 2));
          } else {
            nextSlide.style.display = 'none';
            nextSlide.dataset.src = '';
            nextSlide.removeAttribute('src');
          }
          updateUI();
          preloadSlides(currentId, currentPage, totalPages);
        }
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'navigate', payload: { direction } }));
      } else {
        fetch('/api/navigate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ direction, session: sessionId }),
        }).then(r => r.json()).then(applyControllerState).catch(() => {});
      }
    }

    prevBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); if (!prevBtn.disabled) go('prev'); });
    nextBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); if (!nextBtn.disabled) go('next'); });

    // Swipe on the slide area
    let touchX = null;
    slidesArea.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
    slidesArea.addEventListener('touchend', (e) => {
      if (touchX === null) return;
      const dx = e.changedTouches[0].clientX - touchX;
      touchX = null;
      if (Math.abs(dx) > 60) go(dx < 0 ? 'next' : 'prev');
    }, { passive: true });

    // Keyboard (convenience on desktop)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { e.preventDefault(); go('next'); }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); go('prev'); }
    });

    // ---- Sharing ----
    async function refreshShare() {
      if (!currentId) { shareBox.style.display = 'none'; return; }
      shareBox.style.display = 'block';
      const lib = await fetch('/api/library').then(r => r.json()).catch(() => ({ items: [] }));
      const item = (lib.items || []).find(i => i.id === currentId);
      shareInfo = item && item.shared ? item : null;
      renderShare();
    }
    function renderShare() {
      if (shareInfo) {
        shareEmpty.style.display = 'none';
        shareCreateRow.style.display = 'none';
        shareActive.style.display = 'block';
        shareLink.textContent = location.origin + '/display/' + shareInfo.id;
        shareExp.textContent = 'Expires ' + new Date(shareInfo.expiresAt).toLocaleDateString();
      } else {
        shareEmpty.style.display = '';
        shareActive.style.display = 'none';
        shareCreateRow.style.display = 'flex';
      }
    }
    document.getElementById('shareCreate').addEventListener('click', async () => {
      const res = await fetch('/api/share/' + encodeURIComponent(currentId), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttlDays: Number(shareTtl.value) }),
      }).then(r => r.json());
      if (res.error) { alert('Share failed: ' + res.error); return; }
      shareInfo = { id: currentId, shared: true, expiresAt: res.expiresAt };
      shareEmpty.style.display = 'none';
      shareCreateRow.style.display = 'none';
      shareActive.style.display = 'block';
      shareLink.textContent = res.url;
      shareExp.textContent = 'Expires ' + new Date(res.expiresAt).toLocaleDateString();
      if (navigator.clipboard) navigator.clipboard.writeText(res.url).catch(() => {});
    });
    document.getElementById('shareCopy').addEventListener('click', () => {
      if (navigator.clipboard) navigator.clipboard.writeText(shareLink.textContent).then(() => {
        const b = document.getElementById('shareCopy');
        b.textContent = 'Copied ✓';
        setTimeout(() => { b.textContent = 'Copy link'; }, 1500);
      });
    });
    document.getElementById('shareStop').addEventListener('click', async () => {
      await fetch('/api/share/' + encodeURIComponent(currentId), { method: 'DELETE' });
      shareInfo = null;
      renderShare();
    });
  </script>
</body>
</html>`

const LIBRARY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Presentation Library</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; background: #f5f5f5; min-height: 100vh; padding: 16px; -webkit-tap-highlight-color: transparent; }
    .container { max-width: 720px; margin: 0 auto; }
    h1 { font-size: 1.3rem; margin-bottom: 12px; color: #333; }
    .bar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
    .bar a, .bar button { font-size: 14px; padding: 10px 14px; border-radius: 8px; border: none; cursor: pointer; font-weight: 600; text-decoration: none; }
    .back { color: #007aff; background: #fff; border: 2px solid #007aff !important; }
    .login { color: white; background: #5865F2; }
    .user { margin-left: auto; font-size: 13px; color: #666; display: flex; gap: 8px; align-items: center; }
    .logout { color: #666 !important; background: transparent !important; border: none !important; text-decoration: underline !important; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .item { background: white; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); padding: 14px; }
    .item-top { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; }
    .item-name { font-weight: 600; color: #333; font-size: 16px; word-break: break-all; flex: 1; }
    .item-meta { font-size: 12px; color: #999; }
    .item-uuid { font-size: 12px; color: #666; font-family: ui-monospace, monospace; word-break: break-all; margin-bottom: 10px; cursor: pointer; }
    .item-uuid:hover { color: #007aff; }
    .item-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .item-actions button, .item-actions a { flex: 1; min-width: 100px; text-align: center; padding: 10px 8px; font-size: 14px; border-radius: 8px; border: none; cursor: pointer; font-weight: 600; text-decoration: none; }
    .open { background: #007aff; color: white; }
    .replace { background: #ff9500; color: white; }
    .share-on { background: #34c759; color: white; }
    .share-off { background: #fff; color: #34c759; border: 2px solid #34c759 !important; }
    .del { background: #fff; color: #ff3b30; border: 2px solid #ff3b30 !important; }
    .empty { text-align: center; color: #999; padding: 48px 16px; font-size: 15px; }
    .empty a { color: #007aff; }
    .toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: #333; color: white; padding: 10px 18px; border-radius: 20px; font-size: 14px; opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 10; }
    .toast.show { opacity: 1; }
    .notice { font-size: 13px; color: #999; margin-bottom: 10px; }
    .notice.error { color: #ff3b30; font-weight: 600; }
    .whitelist-box { background: white; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); padding: 14px; margin-bottom: 14px; }
    .whitelist-box h2 { font-size: 15px; color: #333; margin-bottom: 8px; }
    .wl-form { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
    .wl-form input { flex: 1; min-width: 140px; padding: 8px 10px; border: 1px solid #ddd; border-radius: 8px; font-size: 14px; }
    .wl-form button { padding: 8px 14px; border: none; border-radius: 8px; background: #007aff; color: white; font-size: 14px; font-weight: 600; cursor: pointer; }
    .wl-row { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-top: 1px solid #f0f0f0; font-size: 13px; }
    .wl-id { font-family: ui-monospace, monospace; color: #333; }
    .wl-note { color: #666; flex: 1; }
    .wl-del { padding: 4px 10px; border: 1px solid #ff3b30; background: #fff; color: #ff3b30; border-radius: 6px; font-size: 12px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="container">
    <h1>📁 Presentations</h1>
    <div class="bar">
      <a class="back" href="/controller">← New</a>
      <button class="login" id="loginBtn" style="display:none;">Sign in with Discord</button>
      <span class="user" id="userChip" style="display:none;"></span>
    </div>
    <div class="notice" id="notice" style="display:none;"></div>
    <div class="whitelist-box" id="whitelistBox" style="display:none;">
      <h2>Whitelist (Owner)</h2>
      <form class="wl-form" id="wlForm">
        <input id="wlId" type="text" placeholder="Discord User ID" required />
        <input id="wlNote" type="text" placeholder="Note (optional)" />
        <button type="submit">Allow</button>
      </form>
      <div id="wlList"></div>
    </div>
    <div class="list" id="list"></div>
    <div class="empty" id="empty" style="display:none;">No saved presentations yet.<br /><a href="/controller">Upload one →</a></div>
  </div>
  <div class="toast" id="toast"></div>
  <script>
    const list = document.getElementById('list');
    const empty = document.getElementById('empty');
    const loginBtn = document.getElementById('loginBtn');
    const userChip = document.getElementById('userChip');
    const notice = document.getElementById('notice');
    const whitelistBox = document.getElementById('whitelistBox');
    const wlForm = document.getElementById('wlForm');
    const wlId = document.getElementById('wlId');
    const wlNote = document.getElementById('wlNote');
    const wlList = document.getElementById('wlList');
    const toast = document.getElementById('toast');
    const targetSession = new URLSearchParams(location.search).get('session') || undefined;
    if (targetSession) {
      const back = document.querySelector('.back');
      if (back) back.href = '/controller/' + encodeURIComponent(targetSession);
    }
    let toastTimer;
    function showToast(text) {
      toast.textContent = text;
      toast.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toast.classList.remove('show'), 1800);
    }

    async function loadWhitelist() {
      const res = await fetch('/api/whitelist');
      if (!res.ok) return;
      const data = await res.json();
      wlList.innerHTML = '';
      (data.items || []).forEach(entry => {
        const row = document.createElement('div'); row.className = 'wl-row';
        const id = document.createElement('span'); id.className = 'wl-id'; id.textContent = entry.discordId;
        const note = document.createElement('span'); note.className = 'wl-note'; note.textContent = entry.note || '';
        const del = document.createElement('button'); del.className = 'wl-del'; del.textContent = 'Remove';
        del.onclick = async () => {
          await fetch('/api/whitelist/' + encodeURIComponent(entry.discordId), { method: 'DELETE' });
          showToast('Removed from whitelist');
          loadWhitelist();
        };
        row.append(id, note, del);
        wlList.append(row);
      });
    }
    wlForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await fetch('/api/whitelist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ discordId: wlId.value.trim(), note: wlNote.value.trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { alert(body.error || 'Failed to add'); return; }
      wlId.value = ''; wlNote.value = '';
      showToast('Whitelisted');
      loadWhitelist();
    });

    async function load() {
      const me = await fetch('/api/me').then(r => r.json());
      const lib = await fetch('/api/library').then(r => r.json());
      if (new URLSearchParams(location.search).get('auth') === 'denied') {
        notice.style.display = '';
        notice.className = 'notice error';
        notice.textContent = 'Access denied: your Discord account is not whitelisted.';
      }
      if (me.discord && !me.user) {
        loginBtn.style.display = '';
        loginBtn.onclick = () => { location.href = '/auth/discord'; };
      }
      if (me.user) {
        loginBtn.style.display = 'none';
        userChip.style.display = 'flex';
        userChip.innerHTML = '';
        const span = document.createElement('span');
        span.textContent = me.user.username + (me.isOwner ? ' (owner)' : '');
        const out = document.createElement('a');
        out.className = 'logout';
        out.href = '/auth/logout';
        out.textContent = 'sign out';
        userChip.append(span, out);
      }
      if (me.isOwner && me.db) {
        whitelistBox.style.display = '';
        loadWhitelist();
      } else {
        whitelistBox.style.display = 'none';
      }
      if (!lib.discord) {
        notice.style.display = '';
        notice.textContent = 'Discord sign-in is not configured (DISCORD_CLIENT_ID). Library is shared/anonymous while no login is available.';
      }
      list.innerHTML = '';
      (lib.items || []).forEach(item => {
        const el = document.createElement('div');
        el.className = 'item';
        const top = document.createElement('div'); top.className = 'item-top';
        const name = document.createElement('span'); name.className = 'item-name'; name.textContent = item.name;
        const meta = document.createElement('span'); meta.className = 'item-meta';
        meta.textContent = item.pages + ' pages · ' + new Date(item.createdAt).toLocaleDateString();
        top.append(name, meta);
        const uuid = document.createElement('div'); uuid.className = 'item-uuid';
        uuid.textContent = 'uuid ' + item.id + ' (tap to copy)';
        uuid.onclick = () => { navigator.clipboard.writeText(item.id).then(() => showToast('UUID copied')); };
        const actions = document.createElement('div'); actions.className = 'item-actions';
        const replace = document.createElement('button');
        replace.className = 'replace';
        replace.textContent = 'Replace Display';
        replace.onclick = async () => {
          replace.disabled = true;
          replace.textContent = 'Loading…';
          try {
            const res = await fetch('/api/load', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: item.id, session: targetSession }),
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok || body.error) {
              alert('Replace failed: ' + (body.error || res.status));
            } else {
              showToast('Loaded on display');
            }
          } catch (err) {
            alert('Replace failed: ' + err.message);
          } finally {
            replace.disabled = false;
            replace.textContent = 'Replace Display';
          }
        };
        const open = document.createElement('a'); open.className = 'open'; open.href = '/display/' + item.id; open.target = '_blank'; open.textContent = 'Open';
        const ctrl = document.createElement('a'); ctrl.className = 'open'; ctrl.style.background = '#5865F2';
        ctrl.href = '/controller/' + item.id; ctrl.target = '_blank'; ctrl.textContent = 'Present';
        const share = document.createElement('button');
        share.className = item.shared ? 'share-on' : 'share-off';
        share.textContent = item.shared ? 'Shared ✓' : 'Share…';
        share.onclick = async () => {
          if (item.shared) {
            if (!confirm('Stop sharing this presentation?')) return;
            await fetch('/api/share/' + item.id, { method: 'DELETE' });
            showToast('Share stopped');
          } else {
            const days = prompt('Share link valid for how many days?', '7');
            if (!days) return;
            const res = await fetch('/api/share/' + item.id, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ttlDays: Number(days) || 7 }),
            }).then(r => r.json());
            if (res.error) { alert('Share failed: ' + res.error); return; }
            const url = res.url;
            if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
            alert('Share link created and copied: ' + url);
          }
          load();
        };
        const del = document.createElement('button'); del.className = 'del'; del.textContent = 'Delete';
        del.onclick = async () => {
          if (!confirm('Delete "' + item.name + '" permanently?')) return;
          await fetch('/api/library/' + item.id, { method: 'DELETE' });
          showToast('Deleted');
          load();
        };
        actions.append(replace, open, ctrl, share, del);
        el.append(top, uuid, actions);
        list.append(el);
      });
      empty.style.display = (lib.items || []).length ? 'none' : '';
    }
    load();
  </script>
</body>
</html>`
