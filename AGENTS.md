# Repository Guidelines

## Project Overview
Presentation controller web server built with **Hono**, **Bun**, **React**, and **Vite** for controlling PDF presentations from a mobile phone. Features:
- PDF upload and rendering to images (via pdfjs-dist + canvas)
- Real-time WebSocket synchronization between display and controller
- Desktop view: shows current and next slide side-by-side
- Mobile controller: shows current/next slide previews with navigation buttons
- React frontend with Vite for development and production builds

## Architecture & Data Flow
- **Runtime**: Bun (not Node.js) — uses `Bun.serve` with native WebSocket support
- **Backend**: Hono v4 for HTTP routing (`src/server/index.ts`)
- **Frontend**: React 19 + Vite (`src/client/`)
- **PDF Processing**: pdfjs-dist (legacy build) + canvas for server-side rendering
- **WebSocket**: Native Bun WebSocket at `/ws` endpoint
- **State**: In-memory singleton for current presentation (slides, current page, connected clients)

**Data Flow:**
```
PDF Upload → pdfjs-dist renders pages → base64 PNG images stored in memory
     ↓
WebSocket broadcasts state to all connected clients (display + controller)
     ↓
Navigation (prev/next) updates currentPage → broadcasts new state
```

**Dev Mode:** Vite dev server (port 5173) proxies API/WebSocket to Bun server (port 3000)
**Prod Mode:** Vite builds to `dist/`, Bun serves static files + API + WebSocket

## Key Directories
| Directory | Purpose |
|-----------|---------|
| `src/server/` | Backend: Hono routes, WebSocket, PDF rendering |
| `src/client/` | Frontend: React components, pages, hooks, styles |
| `src/shared/` | Shared TypeScript types |
| `public/` | Static assets (copied to dist) |
| `dist/` | Production build output (created by `bun run build`) |
| `uploads/` | Temporary PDF storage (created at runtime) |

## Development Commands
```bash
bun install          # Install dependencies
bun run dev          # Start dev server with hot reload (port 3000)
bun run build        # Build frontend for production (outputs to dist/)
bun run preview      # Preview production build
```

**Dev server:** `bun run dev` starts Bun server on port 3000 with hot reload (listens on 0.0.0.0)
- Desktop display: http://localhost:3000 (or http://<your-lan-ip>:3000)
- Mobile controller: http://localhost:3000/controller (or http://<your-lan-ip>:3000/controller)
- WebSocket: ws://localhost:3000/ws (or ws://<your-lan-ip>:3000/ws)
- Server prints available network IPs on startup
## Code Conventions & Common Patterns
- **Runtime**: Bun APIs preferred (`Bun.serve`, native `WebSocket`, `bun:test`)
- **PDF Rendering**: pdfjs-dist legacy worker, canvas package for server-side rendering
- **TypeScript**: Strict mode, `jsx: react-jsx` with React JSX import source
- **Package manager**: `bun install` / `bun run` / `bunx`
- **WebSocket Protocol**: JSON messages with `type` and `payload`
  - Client→Server: `{type: "navigate", payload: {direction: "next"|"prev"}}`
  - Server→Client: `{type: "state"|"navigate"|"pdfLoaded", payload: {...}}`
- **Frontend**: React 19 with functional components, hooks, React Router v7

## Important Files
| File | Role |
|------|------|
| `src/index.ts` | Main entry: Bun.serve with WebSocket handlers |
| `src/server/index.ts` | Hono app: API routes, PDF rendering, state management |
| `src/client/main.tsx` | React app entry with routing |
| `src/client/pages/DisplayPage.tsx` | Desktop display view |
| `src/client/pages/ControllerPage.tsx` | Mobile controller view |
| `src/client/hooks/useWebSocket.ts` | WebSocket connection hook |
| `src/shared/types.ts` | Shared TypeScript interfaces |
| `vite.config.ts` | Vite config with API proxy |
| `package.json` | Scripts, deps, devDeps |
| `tsconfig.json` | Strict TS config for both client/server |

## Runtime/Tooling Preferences
- **MUST** use Bun (not Node.js, npm, pnpm, yarn)
- **PDF Worker**: Uses pdfjs-dist legacy build at `node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs`
- **Canvas**: Uses `canvas` npm package for server-side rendering (no browser `document`)
- **Vite**: Dev server with proxy, production build to `dist/`
- No ESLint, Prettier, Jest, Vitest, Docker, CI/CD configured

## Testing & QA
- **No test framework configured** — run manually via `curl` or browser
- **No tests exist**
- **Manual verification:**
  1. `bun run dev`
  2. Open http://localhost:3000 (desktop display)
  3. Open http://localhost:3000/controller (mobile controller)
  4. Upload PDF on either page
  5. Use Next/Prev buttons on controller to navigate
  6. Verify both pages update in real-time