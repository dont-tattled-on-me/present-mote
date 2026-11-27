import app, { state, navigate } from './server/index'

const PORT = 3000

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
    open(ws) {
      state.connectedClients.add(ws)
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
    },
    close(ws) {
      state.connectedClients.delete(ws)
    },
    message(ws, message) {
      try {
        const msg = JSON.parse(message.toString())
        if (msg.type === 'navigate') {
          navigate(msg.payload.direction, ws)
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
console.log(`WebSocket at ws://localhost:${PORT}/ws`)