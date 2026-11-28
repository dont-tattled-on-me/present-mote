import app, { sessionFor, statePayload, navigate } from './server/index'
import type { PresentationState } from './server/index'

const PORT = Number(process.env.PORT) || 3000

// ws.data set via server.upgrade(req, data) is not delivered in Bun 1.4.x, so
// clients report their session id in the first message after connecting.
const wsSessions = new Map<WebSocket, PresentationState>()

function bindSession(ws: WebSocket, sessionId: string | null) {
  const prev = wsSessions.get(ws)
  if (prev) prev.connectedClients.delete(ws)
  const session = sessionFor(sessionId)
  session.connectedClients.add(ws)
  wsSessions.set(ws, session)
  return session
}

Bun.serve({
  port: PORT,
  hostname: '0.0.0.0',
  fetch(req, server) {
    const url = new URL(req.url)

    if (url.pathname === '/ws') {
      const upgraded = server.upgrade(req)
      if (!upgraded) {
        return new Response('WebSocket upgrade failed', { status: 500 })
      }
      return
    }

    return app.fetch(req)
  },
  websocket: {
    idleTimeout: 120,
    sendPings: true,
    perMessageDeflate: false,
    open() {
      // Wait for the client's init message before binding a session.
    },
    close(ws) {
      wsSessions.get(ws)?.connectedClients.delete(ws)
      wsSessions.delete(ws)
    },
    message(ws, message) {
      try {
        const raw = typeof message === 'string' ? message : Buffer.from(message).toString('utf-8')
        const msg = JSON.parse(raw)
        if (msg.type === 'ping') {
          ws.send('{"type":"pong"}')
          return
        }
        if (msg.type === 'init') {
          const session = bindSession(ws, typeof msg.session === 'string' ? msg.session : null)
          ws.send(JSON.stringify({ type: 'state', payload: statePayload(session) }))
          return
        }
        const session = wsSessions.get(ws) ?? sessionFor(null)
        if (msg.type === 'navigate' && (msg.payload?.direction === 'next' || msg.payload?.direction === 'prev')) {
          navigate(session, msg.payload.direction)
        }
      } catch {}
    }
  }
})

console.log(`Server running at http://localhost:${PORT}`)
const os = await import('os')
const interfaces = os.networkInterfaces()
for (const name of Object.keys(interfaces)) {
  for (const iface of interfaces[name] || []) {
    if (iface.family === 'IPv4' && !iface.internal) {
      console.log(`  Network: http://${iface.address}:${PORT}`)
    }
  }
}
console.log(`Display at http://localhost:${PORT}/display`)
console.log(`Controller at http://localhost:${PORT}/controller`)
console.log(`Library at http://localhost:${PORT}/library`)
console.log(`WebSocket at ws://localhost:${PORT}/ws`)
const publicOrigin = (process.env.PUBLIC_ORIGIN || '').trim().replace(/\/$/, '')
if (publicOrigin) {
  const wsOrigin = publicOrigin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
  console.log(`Public WebSocket at ${wsOrigin}/ws`)
}
