import { useState, useRef, useEffect } from 'react'
import { useWebSocket } from '../hooks/useWebSocket'

export function ControllerPage() {
  const { connected, state, navigate, subscribe } = useWebSocket()
  const [uploading, setUploading] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    subscribe((msg) => {
      if (msg.type === 'pdfLoaded') {
        setUploading(false)
      }
    })
  }, [subscribe])

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) uploadPdf(file)
  }

  const triggerFileInput = () => fileInputRef.current?.click()

  const uploadPdf = async (file: File) => {
    setUploading(true)
    const formData = new FormData()
    formData.append('pdf', file)
    try {
      const res = await fetch('/api/upload', { method: 'POST', body: formData })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Upload failed')
      }
    } catch (err) {
      console.error('Upload failed:', err)
      setUploading(false)
      alert(err instanceof Error ? err.message : 'Upload failed')
    }
  }

  return (
    <div className="controller-page">
      <header className="controller-header">
        <h1>Controller</h1>
        <div className={`connection-status ${connected ? 'connected' : ''}`}>
          {connected ? 'Connected' : 'Disconnected'}
        </div>
      </header>

      <div className="slides-preview">
        <div className={`slide-preview ${state?.currentSlide ? 'current' : ''}`}>
          <div className="slide-preview-header">
            <span>Current</span>
            <span className="badge">{state?.currentSlide ? state.currentSlide.pageNum : '—'}</span>
          </div>
          {state?.currentSlide ? (
            <img id="currentImg" src={state.currentSlide.imageData} alt={`Slide ${state.currentSlide.pageNum}`} loading="lazy" decoding="async" />
          ) : (
            <div className="placeholder">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M9 9h6v6H9z" />
              </svg>
              <p>No PDF loaded</p>
            </div>
          )}
        </div>

        <div className="slide-preview">
          <div className="slide-preview-header">
            <span>Next</span>
            <span className="badge">{state?.nextSlide ? state.nextSlide.pageNum : '—'}</span>
          </div>
          {state?.nextSlide ? (
            <img id="nextImg" src={state.nextSlide.imageData} alt={`Slide ${state.nextSlide.pageNum}`} loading="lazy" decoding="async" />
          ) : (
            <div className="placeholder">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M9 9h6v6H9z" />
              </svg>
              <p>No next slide</p>
            </div>
          )}
        </div>
      </div>

      <div className="controls">
        <div className="page-info">
          Slide <strong>{state ? `${state.currentPage + 1} / ${state.totalPages}` : '— / —'}</strong>
        </div>
        <div className="btn-row">
          <button
            className="btn btn-secondary"
            onClick={() => navigate('prev')}
            disabled={!state || state.currentPage <= 0 || !connected}
          >
            Previous
          </button>
          <button
            className="btn btn-primary"
            onClick={() => navigate('next')}
            disabled={!state || state.currentPage >= state.totalPages - 1 || !connected}
          >
            Next
          </button>
        </div>
      </div>

      <div className="upload-area">
        <button className="upload-btn-full" onClick={triggerFileInput} disabled={uploading}>
          {uploading ? 'Processing...' : 'Upload New PDF'}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          className="file-input"
          accept=".pdf"
          onChange={handleFileSelect}
          disabled={uploading}
        />
      </div>
    </div>
  )
}