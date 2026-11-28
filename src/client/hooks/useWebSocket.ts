import { useEffect, useRef, useState, useCallback } from 'react'
import type { WSMessage, StatePayload, NavigatePayload } from '../../shared/types'

type MessageHandler = (message: WSMessage) => void

export function useWebSocket() {
  const wsRef = useRef<WebSocket | null>(null)
  const [connected, setConnected] = useState(false)
  const [state, setState] = useState<StatePayload | null>(null)
  const handlersRef = useRef<Set<MessageHandler>>(new Set())

  const subscribe = useCallback((handler: MessageHandler) => {
    handlersRef.current.add(handler)
    return () => {
      handlersRef.current.delete(handler)
    }
  }, [])

  useEffect(() => {
    let closed = false
    let retryDelay = 300
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let pingTimer: ReturnType<typeof setInterval> | null = null

    const clearTimers = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
    }

    const connect = () => {
      if (closed) return
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${proto}//${location.host}/ws`)
      wsRef.current = ws

      ws.onopen = () => {
        retryDelay = 300
        setConnected(true)
        ws.send(JSON.stringify({ type: 'init', session: null }))
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send('{"type":"ping"}')
          }
        }, 25000)
      }

      ws.onclose = () => {
        setConnected(false)
        if (pingTimer) {
          clearInterval(pingTimer)
          pingTimer = null
        }
        if (!closed) {
          const delay = retryDelay
          retryDelay = Math.min(retryDelay * 2, 3000)
          reconnectTimer = setTimeout(connect, delay)
        }
      }

      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data) as WSMessage & { type: string }
          if (message.type === 'pong') return
          handlersRef.current.forEach((handler) => handler(message))

          if (message.type === 'state' || message.type === 'navigate') {
            setState(message.payload as StatePayload)
          }
        } catch (e) {
          console.error('WS parse error:', e)
        }
      }
    }

    connect()

    return () => {
      closed = true
      clearTimers()
      wsRef.current?.close()
    }
  }, [])

  const send = useCallback((message: WSMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(message))
    }
  }, [])

  const navigate = useCallback((direction: 'next' | 'prev') => {
    send({ type: 'navigate', payload: { direction } as NavigatePayload })
  }, [send])

  return { connected, state, navigate, subscribe }
}
