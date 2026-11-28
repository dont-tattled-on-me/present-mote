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
# put TAILSCALE_AUTHKEY in .env — optional; omit for LAN-only
docker compose up -d --build
```

Postgres + Redis are included: Postgres stores the presentation library and share links, Redis stores OAuth state. Without `DATABASE_URL`/`REDIS_URL` (plain local dev) the app runs open-mode: no persistence, no Discord login.

LAN URL: http://<host-ip>:$HOST_PORT (HOST_PORT from .env, container listens on 3000).

## Tailscale Funnel

With TAILSCALE_AUTHKEY set, publish a public https URL:

```bash
docker compose exec tailscale tailscale funnel 3000
```

Funnel is managed from the Tailscale admin UI or the `tailscale funnel` subcommands. WebSocket upgrades work over wss automatically.

**Security:** the funnel is PUBLIC — anyone with the URL controls your slides. Use tailnet-only access instead, or rely on the auth key's expiry.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| TAILSCALE_AUTHKEY | no | Tailnet machine auth key; enables Tailscale daemon |
| TS_HOSTNAME | no | Node name on tailnet (default: pres-controller) |
| HOST_PORT | no | Host port for LAN access (default: 3000) |
| PUBLIC_ORIGIN | no | Public URL for Discord OAuth (e.g. https://funnel.xxx) |
| DISCORD_CLIENT_ID | no | Discord OAuth app client ID |
| DISCORD_CLIENT_SECRET | no | Discord OAuth app client secret |
| DISCORD_REDIRECT_URI | no | Optional explicit Discord OAuth callback URL |
| DISCORD_OWNER_ID | no | Owner Discord user ID(s), comma-separated; always allowed and manages DB whitelist |
| SESSION_SECRET | no | Long random string for session signing |
| DATABASE_URL | no | Postgres connection string; enables the persistent library (set automatically by docker compose) |
| REDIS_URL | no | Redis connection string; used for OAuth state (set automatically by docker compose) |
