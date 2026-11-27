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
    return () => handlersRef.current.delete(handler)
  }, [])

  useEffect(() => {
    const ws = new WebSocket(`ws://${location.host}/ws`)
    wsRef.current = ws

    ws.onopen = () => setConnected(true)
    ws.onclose = () => setConnected(false)
    ws.onmessage = (event) => {
      try {
        const message: WSMessage = JSON.parse(event.data)
        handlersRef.current.forEach((handler) => handler(message))
        
        if (message.type === 'state' || message.type === 'navigate') {
          setState(message.payload as StatePayload)
        } else if (message.type === 'pdfLoaded') {
          // Will be handled by state update
        }
      } catch (e) {
        console.error('WS parse error:', e)
      }
    }

    return () => ws.close()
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