import { useState, useRef, useEffect } from 'react'
import { useWebSocket } from '../hooks/useWebSocket'

export function DisplayPage() {
  const { connected, state, subscribe } = useWebSocket()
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
    <div className="display-page">
      <header className="display-header">
        <h1 className="display-title">Presentation Display</h1>
        <div>
          <button className="upload-btn" onClick={triggerFileInput} disabled={uploading}>
            {uploading ? 'Processing...' : 'Upload PDF'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            className="file-input"
            accept=".pdf"
            onChange={handleFileSelect}
            disabled={uploading}
          />
          <div className={`connection-status ${connected ? 'connected' : ''}`}>
            {connected ? 'Connected' : 'Disconnected'}
          </div>
        </div>
      </header>

      <div className="slides-container">
        <div className="slide-panel">
          <h2>Current Slide</h2>
          {state?.currentSlide ? (
            <img
              className="slide-image"
              src={state.currentSlide.imageData}
              alt={`Slide ${state.currentSlide.pageNum}`}
              loading="lazy"
              decoding="async"
            />
          ) : (
            <div className="slide-placeholder">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M9 9h6v6H9z" />
              </svg>
              <p>No PDF loaded</p>
            </div>
          )}
        </div>

        <div className="slide-panel">
          <h2>Next Slide</h2>
          {state?.nextSlide ? (
            <img
              className="slide-image"
              src={state.nextSlide.imageData}
              alt={`Slide ${state.nextSlide.pageNum}`}
              loading="lazy"
              decoding="async"
            />
          ) : (
            <div className="slide-placeholder">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M9 9h6v6H9z" />
              </svg>
              <p>No next slide</p>
            </div>
          )}
        </div>
      </div>

      {state && (
        <div className="page-indicator">
          {state.currentPage + 1} / {state.totalPages}
        </div>
      )}
    </div>
  )
}