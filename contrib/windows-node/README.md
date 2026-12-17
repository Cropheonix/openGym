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
| `data-sync.mjs` | takes the profiles' data along in a git repository, and files it back on another machine |
| `backup-data.cmd` | `data-sync.mjs backup`: copy, commit, push |
| `restore-data.cmd` | `data-sync.mjs restore --pull`: pull, and file the snapshots under this instance's account |

Two things this does not do, because the containers do them elsewhere: there is no TLS (put a
reverse proxy in front if you need `https://`, see docs/SELF_HOSTING.md), and the optional `mcp`
container is not started.

## Taking your data to another computer

Everything a profile owns is one file, `state-<uid>.json` in the data folder. The rest of that
folder belongs to the instance — accounts, the session secret, push keys, the Coach's
credentials — and should not leave it. `data-sync.mjs` copies the state files into a folder
that lives in a git repository of your own, and on another machine files them back under the
account created there. The checkout can be cloned anywhere; this way the plan and the history
travel with it.

1. Keep a private repository for such data. (A public fork cannot be made private, so on
   GitHub this is a repository of its own.) Put `BACKUP_DIR` in `.env`: a folder in its clone,
   relative to the checkout's root — `../private-data/opengym` when the two sit side by side.
   Without it the snapshots go to `userdata/` next to this script, in the checkout itself.
2. After training here: `node contrib/windows-node/data-sync.mjs backup`, or
   `backup-data.cmd`. It copies, commits and pushes.
3. On the other machine: clone the code (this branch) and the data repository next to it,
   build, start, create the profile — it gets another id, which does not matter —, stop the
   server, then `node contrib/windows-node/data-sync.mjs restore --pull`, or
   `restore-data.cmd`. Start again: the profile finds its plan and history.

`node data-sync.mjs` on its own says what each side holds. `backup` refuses to commit while the
repository holding the backup folder is public (it asks `gh`). The server has to be stopped
for a restore, and never for a backup. What does not travel: `.env` (it names this machine's
address), the photos and videos under `uploads/`, and the Coach's files — its provider key is
entered again on the other machine.
