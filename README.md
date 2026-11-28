# presentation-controller

Web app for presenting from your phone. The mobile phone is the controller (upload PDF, navigate); any other screen is the display. Hono + Bun, server-side PDF→PNG via pdfjs-dist, WebSocket sync.

- `/controller` — upload a PDF and control slides (prev/next buttons, swipe, keyboard), share links
- `/display` — fullscreen slide view; syncs over WebSocket
- `/library` — saved presentations: present, open, share, delete (uuid-based)
- `/display/<uuid>` and `/display/<shareToken>` — pull a saved/shared presentation into a fresh session

Uploads are automatically saved to the library (uuid) when a database is configured; without one, presentations are ephemeral (persist only for the process lifetime, files on disk).

## Local dev

```bash
bun install
bun run dev          # hot reload; or: bun run src/index.ts
```

Open http://localhost:3000/controller on your phone and http://localhost:3000/display on a second screen.

## How sessions work

A *session* is a live presentation state (loaded PDF + current page + connected clients). The controller and display pair by session id:

- Plain `/controller` + `/display` share the default session — upload on the phone, it appears on the display.
- The controller and display accept `/controller/<sid>` / `/display/<sid>` for explicit session pairing.
- A stored uuid or share token in the path is resolved and pulled into a fresh session via `/api/load`, then the page rewrites its URL to that session id.

## Docker

```bash
cp .env.example .env
# set CLOUDFLARE_TUNNEL_TOKEN in .env
docker compose up -d --build
```

Postgres + Redis are included: Postgres stores the presentation library and share links, Redis stores OAuth state. Without `DATABASE_URL`/`REDIS_URL` (plain local dev) the app runs open-mode: no persistence, no Discord login.

## Cloudflare Tunnel

Set `CLOUDFLARE_TUNNEL_TOKEN` in `.env` and point the tunnel's public hostname in Cloudflare Zero Trust to `http://localhost:3000`. WebSocket upgrades work over `wss://` automatically, and no host ports are exposed.

**Security:** a public Cloudflare Tunnel hostname exposes the app to anyone with the URL unless protected by Cloudflare Access or Discord OAuth + whitelist.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| CLOUDFLARE_TUNNEL_TOKEN | yes | Cloudflare Tunnel token (`cloudflared` sidecar) |
| APP_PORT | no | Host port exposed for the app (default: 3000) |
| PUBLIC_ORIGIN | no | Public URL for Discord OAuth (e.g. https://slides.example.com) |
| DISCORD_CLIENT_ID | no | Discord OAuth app client ID |
| DISCORD_CLIENT_SECRET | no | Discord OAuth app client secret |
| DISCORD_REDIRECT_URI | no | Optional explicit Discord OAuth callback URL |
| DISCORD_OWNER_ID | no | Owner Discord user ID(s), comma-separated; always allowed and manages DB whitelist |
| SESSION_SECRET | no | Long random string for session signing |
| DATABASE_URL | no | Postgres connection string; enables the persistent library (set automatically by docker compose) |
| REDIS_URL | no | Redis connection string; used for OAuth state (set automatically by docker compose) |
