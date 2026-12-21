# @tlwb/collab-server

The collaboration server: hosted boards, share keys, real-time relay of
Yjs updates and awareness, read-only enforcement, element validation,
Postgres persistence, and image assets.

## Running

```bash
docker compose up -d postgres
DATABASE_URL=postgres://tlwb:tlwb@localhost:5432/tlwb \
  CORS_ORIGIN=http://localhost:5173 \
  pnpm --filter @tlwb/collab-server dev
```

Or the whole stack: `docker compose up`.

## Configuration

| Variable                | Default    | Meaning                                |
| ----------------------- | ---------- | -------------------------------------- |
| `DATABASE_URL`          | required   | Postgres connection string             |
| `PORT`                  | `3000`     | HTTP and WebSocket port                |
| `CORS_ORIGIN`           | required   | Allowed origin for the HTTP API; `*` opens it to every origin |
| `MAX_MESSAGE_BYTES`     | `1048576`  | WebSocket message limit                |
| `MAX_DOC_BYTES`         | `5242880`  | Encoded document state limit           |
| `MAX_ASSET_BYTES`       | `10485760` | Asset upload limit                     |
| `MAX_AWARENESS_BYTES`   | `16384`    | One awareness message limit            |
| `ROOM_IDLE_MS`          | `60000`    | Idle time before a room leaves memory  |
| `COMPACT_AFTER_UPDATES` | `500`      | Residual updates before compaction     |
| `RATE_LIMIT_PER_10S`    | `200`      | Messages per connection per 10 seconds |
| `CREATE_LIMIT_PER_MIN`  | `10`       | Board creations per IP per minute      |
| `WS_MAX_CONNECTIONS_PER_IP` | `50`   | Concurrent WebSockets per address      |
| `WS_UPGRADES_PER_MIN`   | `120`      | WebSocket handshakes per address per minute |
| `ASSET_UPLOADS_PER_MIN` | `60`       | Image uploads per address per minute   |
| `MAX_BOARD_ASSETS`      | `300`      | Images one board may store             |
| `MAX_BOARD_ASSET_BYTES` | `104857600` | Total image bytes one board may store |
| `MAX_IMAGE_PIXELS`      | `50000000` | Largest image (width x height) an upload may declare |
| `TRUST_PROXY`           | `false`    | Read the client address from `X-Forwarded-For` |
| `PUBLIC_URL`            | `CORS_ORIGIN` | The server's own public origin, used to build the share URLs MCP returns |
| `MCP_LIMIT_PER_MIN`     | `120`      | MCP requests per IP per minute         |
| `MCP_RENDER_LIMIT_PER_MIN` | `20`    | Renders per IP per minute              |
| `MCP_PRESENCE_MS`       | `5000`     | How long an agent stays visible after an edit |
| `MCP_MAX_BATCH`         | `200`      | Elements or ids per MCP call           |
| `MCP_MAX_IMAGE_PIXELS`  | `4000000`  | Largest PNG an MCP render produces     |

Rendering a board to PNG is synchronous native work: nothing else on
the event loop runs while it lasts, so a render stalls every live
WebSocket session for its duration. Measured on the shipped image, a
board at 4 million pixels takes roughly 75 milliseconds and one at 16
million takes 283. Two settings bound that stall: `MCP_MAX_IMAGE_PIXELS`
caps how long a single render can last, and `MCP_RENDER_LIMIT_PER_MIN`
caps how often one address can trigger one. Raise them together only
where the server is not also carrying latency-sensitive collaboration
traffic, and note that `read_board` spends the render budget only when
it is asked for an image.

Every per-address limit keys an IPv6 client by its /64, the block a
single client usually controls. The WebSocket also drops a peer that
stops reading (its send buffer past twice `MAX_DOC_BYTES`), answers a
handful of full-document requests (sync step 1, query-awareness) per
connection per 30 seconds, and applies a peer's awareness only for the
client ids it announced first.

Turn `TRUST_PROXY` on only when a reverse proxy you control sets
`X-Forwarded-For`: the creation limit then keys on its last entry, the
one the proxy wrote. With it off, the header is ignored entirely and
the limit keys on the socket address, because a client reaching the
port directly writes that header itself.

## Extending the server

The server is anonymous: nobody signs in, boards have no owner, and the
only limits are per address. A deployment that wants accounts, ownership,
API keys, or anything else on top composes them through one optional
argument:

```ts
import { loadConfig, startServer } from '@tlwb/collab-server'

await startServer(loadConfig(process.env), {
  identify: async (headers) => lookupSession(headers), // { id } or null
  canCreateBoard: async (principalId) => true,
  mcpKeys: {
    resolve: async (bearer) => ({ userId: 'u1', boardIds: null }),
    spend: async (userId) => true,
  },
  migrate: async (db) => runMyMigrations(db),
  mount: (app, ctx) => app.get('/me', (c) => c.json({ ok: true })),
})
```

- `identify` names the principal behind a request. A board created
  by an identified principal is owned by it (`boards.owner_id`), and the
  owner edits its boards with no key, over HTTP and WebSocket alike.
- `canCreateBoard` may refuse one more board for a principal; `POST
  /boards` answers `403 board limit reached` and the MCP `create_board`
  tool answers the same text.
- `mcpKeys` gives meaning to an `Authorization: Bearer` header on
  `/mcp`: `resolve` says who the key is and which boards it may reach,
  `spend` is asked before every tool call and refuses with `API key
  quota exhausted`. Without it, bearers are ignored.
- `migrate` runs after this server's own migrations, so the
  deployment's tables can reference `boards`.
- `mount` registers extra routes on the same Hono application, with
  the database, the configuration, the rooms, and the same address and
  rate-limit helpers the core uses.

Everything the package exports is listed in `src/index.ts`; nothing
else is a stable surface.

## API

- `POST /boards`, no body: `201 { boardId, editKey, viewKey }`. The
  server issues the id (22 characters of `[A-Za-z0-9_-]`). Keys are
  shown once and stored hashed.
- `PUT /boards/:boardId/assets/:sha256` with the image bytes as the body
  and `Authorization: Bearer <editKey>`: `201` or `200` if present. The
  content type must be `image/png`, `image/jpeg`, `image/gif`,
  `image/webp`, or `image/avif`; anything else, `image/svg+xml`
  included, is `415`.
- `GET /boards/:boardId/assets/:sha256` with either key.
- `GET /health`.
- WebSocket `/ws/:boardId?token=<key>`: the y-websocket wire format, as
  `connectBoard` from `@tlwb/store-yjs` speaks it.

WebSocket close codes: `4401` bad token, `4403` write on a view link,
`4404` unknown board, `4409` document or awareness state over its size
limit, `4422` malformed element, `4429` rate limit, `1009` message over
`MAX_MESSAGE_BYTES`, closed by the transport before the application sees
it, `1011` storage failure, `1001` shutdown.

## MCP

`POST /mcp` is a stateless Model Context Protocol endpoint (streamable
HTTP). Paste into any MCP client:

```json
{ "mcpServers": { "tlwb": { "url": "http://localhost:8080/mcp" } } }
```

The credential is the board's share link, passed as `board` to every
tool: an edit link allows mutations, a view link allows reading only.

An `Authorization: Bearer` header is ignored unless it starts with the
`tlwb_` API key prefix and the deployment composes an `mcpKeys`
extension (see "Extending the server"). Without one, or without that
prefix, the call is anonymous and subject only to the per-IP
`MCP_LIMIT_PER_MIN` limit.

- `create_board({ name? })`: `{ boardId, editUrl, viewUrl }`.
- `read_board({ board, image? })`: `{ meta, elements }`, plus a PNG when
  `image` is true.
- `add_elements({ board, elements, agentName? })`: `{ ids }`.
- `update_elements({ board, updates, agentName? })`: `{ updated }`.
- `delete_elements({ board, ids, agentName? })`: `{ deleted }`.
- `get_board_screenshot({ board, scale? })`: a PNG.

After a mutation the agent appears in the board's avatar stack, badged,
for `MCP_PRESENCE_MS`. Mutations go through the same validation and
persistence as a browser's; an invalid batch is refused whole.

## Deployment

Stop the old container before starting the new one, never both at once.
One process owns a board's document while it is in memory, and each
compacts from what it holds: two containers serving the same board
would write snapshots from two divergent documents and clobber each
other's. Compose makes the overlap easy to reach by accident, so
`docker compose up -d --no-deps collab-server` after a `stop`, not a
rolling replacement.

Asset storage is bounded per board (`MAX_BOARD_ASSETS`,
`MAX_BOARD_ASSET_BYTES`), uploads are rate limited per address and at
at most eight run at once (two per address), and an image whose header declares more than
`MAX_IMAGE_PIXELS` is refused. Blobs no element references any more are
still never collected.

## Tests

```bash
docker compose up -d postgres
pnpm --filter @tlwb/collab-server test
```
