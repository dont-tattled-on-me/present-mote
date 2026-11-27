// Expose the @napi-rs/canvas globals pdf.js needs (it renders with its own
// @napi-rs/canvas factory in Node). Must be imported before using pdfjs-dist.
import { Path2D as NapiPath2D, DOMMatrix as NapiDOMMatrix } from '@napi-rs/canvas'

if (typeof globalThis.Path2D === 'undefined') {
  globalThis.Path2D = NapiPath2D
}
if (typeof globalThis.DOMMatrix === 'undefined') {
  globalThis.DOMMatrix = NapiDOMMatrix
}

export {}
