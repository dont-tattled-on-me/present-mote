export interface Slide {
  pageNum: number
  imageData: string
  width: number
  height: number
}

export interface PresentationState {
  pdfId: string | null
  currentPage: number
  totalPages: number
  currentSlide: Slide | null
  nextSlide: Slide | null
}

export type WSMessageType = 'state' | 'navigate' | 'pdfLoaded'

export interface WSMessage<T = any> {
  type: WSMessageType
  payload: T
}

export interface NavigatePayload {
  direction: 'next' | 'prev'
}

export interface StatePayload {
  pdfId: string | null
  currentPage: number
  totalPages: number
  currentSlide: Slide | null
  nextSlide: Slide | null
}

export interface PdfLoadedPayload {
  id: string
  totalPages: number
}

export interface UploadResponse {
  id: string
  totalPages: number
}

export interface NavigateResponse {
  currentPage: number
}

export interface ApiStateResponse extends PresentationState {}