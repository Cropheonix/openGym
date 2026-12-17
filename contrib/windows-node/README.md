# Running openGym with plain Node (no Docker)

For a machine that has Node but no Docker — a Windows PC, say. `serve.mjs` does what the `web`
and `api` containers of docker-compose.yml do: it serves the built frontend, maps
`exercise-media/`, proxies `/api` to the API, and runs that API as a child process that listens
on `127.0.0.1` only. Tested with Node 24 on Windows; nothing here is Windows-specific.

1. Copy `.env.example` to `.env` and edit it. Passkeys cannot work on a plain `http://` LAN
   address, so set `PASSWORD_LOGIN=1` there, and set `ORIGIN` and `RP_ID` to the address the
   other devices will use.
2. Build once:
   ```
   cd frontend && npm ci --ignore-scripts && npm run build
   cd ../api && npm ci --ignore-scripts
   ```
3. Start it: `node contrib/windows-node/serve.mjs`, or double-click `start-opengym.cmd` on
   Windows. From anywhere else: `node serve.mjs <repo-dir> [env-file]`.
4. Open http://localhost:8080 and create a profile.

Stop it with Ctrl+C. Everything is stored under `DATA_DIR` (`./data` by default): back that
folder up and you have backed up the instance. To update: `git pull`, rebuild the frontend,
start again.

| File | |
|---|---|
| `serve.mjs` | the gateway: static files, `/exercise-media/`, the `/api` proxy, and the API child |
| `api-loopback.mjs` | preloaded into the API with `node --import`, so it binds `127.0.0.1` only |
| `start-opengym.cmd` | Windows launcher |

Two things this does not do, because the containers do them elsewhere: there is no TLS (put a
reverse proxy in front if you need `https://`, see docs/SELF_HOSTING.md), and the optional `mcp`
container is not started.
