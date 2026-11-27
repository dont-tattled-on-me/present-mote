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

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const PDFJS_DIR = join(__dirname, '..', '..', 'node_modules/pdfjs-dist')
pdfjsLib.GlobalWorkerOptions.workerSrc = join(PDFJS_DIR, 'build/pdf.worker.mjs')

const UPLOAD_DIR = join(__dirname, '..', '..', 'uploads')
if (!existsSync(UPLOAD_DIR)) mkdirSync(UPLOAD_DIR, { recursive: true })

export type Slide = {
  pageNum: number
  imageData: string
  width: number
  height: number
}

export type PresentationState = {
  pdfId: string | null
  slides: Slide[]
  currentPage: number
  totalPages: number
  connectedClients: Set<WebSocket>
}

export const state: PresentationState = {
  pdfId: null,
  slides: [],
  currentPage: 0,
  totalPages: 0,
  connectedClients: new Set(),
}

const pdfCache = new Map<string, Slide[]>()

async function renderPdfToImages(pdfPath: string): Promise<Slide[]> {
  const cached = pdfCache.get(pdfPath)
  if (cached) return cached

  const data = new Uint8Array(readFileSync(pdfPath))

  const pdf = await pdfjsLib.getDocument({
    data,
    workerSrc: pdfjsLib.GlobalWorkerOptions.workerSrc,
    standardFontDataUrl: `${PDFJS_DIR}/standard_fonts/`,
  }).promise

  const slides: Slide[] = []

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i)
    const viewport = page.getViewport({ scale: 2.0 })
    const canvas = createCanvas(viewport.width, viewport.height)
    const context = canvas.getContext('2d')
    context.fillStyle = 'white'
    context.fillRect(0, 0, viewport.width, viewport.height)

    await page.render({ canvasContext: context, viewport }).promise

    const buffer = canvas.toBuffer('image/png')

    slides.push({
      pageNum: i,
      imageData: `data:image/png;base64,${buffer.toString('base64')}`,
      width: viewport.width,
      height: viewport.height,
    })
  }

  pdfCache.set(pdfPath, slides)
  return slides
}

export function broadcast(message: object, exclude?: WebSocket) {
  const data = JSON.stringify(message)
  for (const client of state.connectedClients) {
    if (client !== exclude && client.readyState === WebSocket.OPEN) {
      client.send(data)
    }
  }
}

function sendState(ws: WebSocket) {
  ws.send(JSON.stringify({
    type: 'state',
    payload: {
      pdfId: state.pdfId,
      currentPage: state.currentPage,
      totalPages: state.totalPages,
      currentSlide: state.slides[state.currentPage] || null,
      nextSlide: state.slides[state.currentPage + 1] || null,
    }
  }))
}

function navigate(direction: 'next' | 'prev', exclude?: WebSocket) {
  if (direction === 'next' && state.currentPage < state.totalPages - 1) {
    state.currentPage++
  } else if (direction === 'prev' && state.currentPage > 0) {
    state.currentPage--
  }
  
  // Broadcast to ALL clients including sender (so controller gets response)
  broadcast({
    type: 'navigate',
    payload: {
      currentPage: state.currentPage,
      currentSlide: state.slides[state.currentPage],
      nextSlide: state.slides[state.currentPage + 1] || null,
    }
  })
}

const app = new Hono()

app.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Content-Type'], maxAge: 86400 }))
app.get('/', (c) => c.redirect('/display'))
app.get('/display', (c) => c.html(DISPLAY_HTML))
app.get('/controller', (c) => c.html(CONTROLLER_HTML))

app.get('/pdf/:id', (c) => {
  const id = c.req.param('id')
  const pdfPath = join(UPLOAD_DIR, `${id}.pdf`)
  if (!existsSync(pdfPath)) return c.notFound()
  return c.body(readFileSync(pdfPath), 200, { 'Content-Type': 'application/pdf' })
})

app.post('/api/upload', async (c) => {
  let formData: FormData
  try {
    formData = await c.req.formData()
  } catch {
    return c.json({ error: 'Invalid request: expected multipart/form-data' }, 400)
  }

  const file = formData.get('pdf') as File | null

  if (!file || extname(file.name).toLowerCase() !== '.pdf') {
    return c.json({ error: 'Invalid file: must be a PDF' }, 400)
  }

  const id = crypto.randomUUID()
  const pdfPath = join(UPLOAD_DIR, `${id}.pdf`)
  writeFileSync(pdfPath, Buffer.from(await file.arrayBuffer()))

  try {
    const slides = await renderPdfToImages(pdfPath)

    if (slides.length === 0) {
      return c.json({ error: 'PDF has no pages' }, 400)
    }

    state.pdfId = id
    state.slides = slides
    state.currentPage = 0
    state.totalPages = slides.length

    broadcast({ 
      type: 'state', 
      payload: {
        pdfId: id,
        currentPage: 0,
        totalPages: slides.length,
        currentSlide: slides[0],
        nextSlide: slides[1] || null,
      }
    })

    return c.json({ id, totalPages: slides.length })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes('Invalid PDF') || msg.includes('corrupt') || msg.includes('password') || msg.includes('EOF') || msg.includes('missing') || msg.includes('stream') || msg.includes('dictionary') || msg.includes('empty')) {
      return c.json({ error: 'Invalid or corrupted PDF file' }, 400)
    }
    console.error('PDF processing error:', e)
    return c.json({ error: 'Failed to process PDF' }, 500)
  }
})

app.post('/api/navigate', async (c) => {
  const { direction } = await c.req.json<{ direction: 'next' | 'prev' }>()
  navigate(direction)
  return c.json({ currentPage: state.currentPage })
})

app.get('/api/state', (c) => {
  return c.json({
    pdfId: state.pdfId,
    currentPage: state.currentPage,
    totalPages: state.totalPages,
    currentSlide: state.slides[state.currentPage] || null,
    nextSlide: state.slides[state.currentPage + 1] || null,
  })
})

// Serve static files in production
const DIST_DIR = join(__dirname, '..', '..', 'dist')
if (existsSync(DIST_DIR)) {
  app.use('/assets/*', serveStatic({ root: DIST_DIR }))
}

export default app
export { sendState, navigate }

const DISPLAY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Presentation Display</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { background: #000; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, sans-serif; }
    #slide { max-width: 100%; max-height: 100vh; object-fit: contain; }
    .status { position: fixed; bottom: 20px; right: 20px; color: #666; font-size: 14px; }
    .connecting { color: #ffa500; }
    .connected { color: #00ff00; }
    .disconnected { color: #ff0000; }
  </style>
</head>
<body>
  <img id="slide" src="" alt="Slide" />
  <div id="status" class="status connecting">Connecting...</div>
  <script>
    const ws = new WebSocket('ws://' + location.host + '/ws');
    const slide = document.getElementById('slide');
    const status = document.getElementById('status');
    
    ws.onopen = () => { status.textContent = 'Connected'; status.className = 'status connected'; };
    ws.onclose = () => { status.textContent = 'Disconnected'; status.className = 'status disconnected'; };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'state' || msg.type === 'navigate' || msg.type === 'pdfLoaded') {
        const slideData = msg.payload.currentSlide || msg.payload?.currentSlide;
        if (slideData) slide.src = slideData.imageData;
      }
    };
  </script>
</body>
</html>`

const CONTROLLER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Presentation Controller</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; background: #f5f5f5; min-height: 100vh; padding: 20px; }
    .container { max-width: 600px; margin: 0 auto; }
    h1 { text-align: center; margin-bottom: 20px; color: #333; }
    .upload-box { background: white; padding: 20px; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); margin-bottom: 20px; }
    .upload-btn { display: block; padding: 12px 24px; background: #007aff; color: white; border-radius: 8px; text-align: center; font-size: 16px; font-weight: 600; cursor: pointer; -webkit-tap-highlight-color: transparent; user-select: none; }
    .upload-btn:active { background: #0056d6; }
    .upload-btn.busy { background: #ccc; }
    /* The file input must stay in the render tree (display:none breaks the
       picker on iOS). Keep it real but visually collapsed; the label opens it. */
    .upload-box input[type=file] { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); border: 0; }
    .slides { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 20px; }
    .slide-box { background: white; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); overflow: hidden; }
    .slide-box h3 { padding: 12px; margin: 0; background: #f8f8f8; border-bottom: 1px solid #eee; font-size: 14px; color: #666; }
    .slide-box img { width: 100%; display: block; }
    .controls { display: flex; gap: 12px; justify-content: center; }
    .controls button { padding: 16px 32px; font-size: 18px; border: none; border-radius: 12px; cursor: pointer; font-weight: 600; min-width: 140px; }
    .prev-btn { background: #fff; color: #007aff; border: 2px solid #007aff; }
    .prev-btn:disabled { opacity: 0.4; border-color: #ccc; color: #999; }
    .next-btn { background: #007aff; color: white; }
    .next-btn:disabled { opacity: 0.4; }
    .page-info { text-align: center; margin: 16px 0; color: #666; }
    .status { text-align: center; padding: 8px; font-size: 13px; }
    .status.connected { color: #00cc00; }
    .status.disconnected { color: #ff0000; }
    .status.connecting { color: #ffa500; }
  </style>
</head>
<body>
  <div class="container">
    <h1>📱 Presentation Controller</h1>
    <div class="upload-box" style="position: relative;">
      <input type="file" id="pdfInput" accept="application/pdf,.pdf" />
      <label for="pdfInput" class="upload-btn" id="uploadBtn">Upload PDF</label>
    </div>
    <div id="slidesArea" class="slides" style="display: none;">
      <div class="slide-box">
        <h3>Current Slide</h3>
        <img id="currentSlide" src="" alt="Current" />
      </div>
      <div class="slide-box">
        <h3>Next Slide</h3>
        <img id="nextSlide" src="" alt="Next" />
      </div>
      <div class="page-info">
        <span id="pageInfo">Slide 1 of 1</span>
      </div>
      <div class="controls">
        <button class="prev-btn" id="prevBtn" disabled>⟵ Previous</button>
        <button class="next-btn" id="nextBtn" disabled>Next ⟶</button>
      </div>
    </div>
    <div id="status" class="status connecting">Connecting...</div>
  </div>
  <script>
    const ws = new WebSocket('ws://' + location.host + '/ws');
    const status = document.getElementById('status');
    const uploadBtn = document.getElementById('uploadBtn');
    const pdfInput = document.getElementById('pdfInput');
    const slidesArea = document.getElementById('slidesArea');
    const currentSlide = document.getElementById('currentSlide');
    const nextSlide = document.getElementById('nextSlide');
    const pageInfo = document.getElementById('pageInfo');
    const prevBtn = document.getElementById('prevBtn');
    const nextBtn = document.getElementById('nextBtn');
    let totalPages = 0;
    let currentPage = 0;
    
    function updateUI() {
      pageInfo.textContent = \`Slide \${currentPage + 1} of \${totalPages}\`;
      prevBtn.disabled = currentPage === 0;
      nextBtn.disabled = currentPage >= totalPages - 1;
    }
    
    ws.onopen = () => { status.textContent = 'Connected'; status.className = 'status connected'; };
    ws.onclose = () => { status.textContent = 'Disconnected'; status.className = 'status disconnected'; };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'state') {
        if (msg.payload.pdfId) {
          slidesArea.style.display = 'grid';
          totalPages = msg.payload.totalPages;
          currentPage = msg.payload.currentPage;
          if (msg.payload.currentSlide) currentSlide.src = msg.payload.currentSlide.imageData;
          if (msg.payload.nextSlide) nextSlide.src = msg.payload.nextSlide.imageData;
          updateUI();
        }
      } else if (msg.type === 'navigate') {
        currentPage = msg.payload.currentPage;
        if (msg.payload.currentSlide) currentSlide.src = msg.payload.currentSlide.imageData;
        if (msg.payload.nextSlide) nextSlide.src = msg.payload.nextSlide.imageData;
        updateUI();
      } else if (msg.type === 'pdfLoaded') {
        slidesArea.style.display = 'grid';
        totalPages = msg.payload.totalPages;
        currentPage = 0;
        updateUI();
      }
    };
    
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
        const res = await fetch('/api/upload', { method: 'POST', body: formData });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) alert('Upload failed: ' + (body.error || res.status));
      } catch (err) {
        alert('Upload failed: ' + err.message);
      }
      setBusy(false);
      pdfInput.value = '';
    });
    
    prevBtn.addEventListener('click', () => {
      ws.send(JSON.stringify({ type: 'navigate', payload: { direction: 'prev' } }));
    });
    
    nextBtn.addEventListener('click', () => {
      ws.send(JSON.stringify({ type: 'navigate', payload: { direction: 'next' } }));
    });
  </script>
</body>
</html>`