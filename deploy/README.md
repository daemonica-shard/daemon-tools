# Server deployment

The entire server is this folder. Reproducing it anywhere = rsync + fill in two gitignored
pieces (`.env`, `config/`) + `docker compose up -d`.

Standing up a **new** host from scratch: see [SETUP.md](SETUP.md) — the full ordered runbook,
including the gotchas (rootless images, sshd drop-in precedence, container uid 1000, the missing
`:prod` tag). This file covers routine operation once it's running.

## First-time server setup (Hetzner CX22, Ubuntu)

Root login is disabled on OVH images; everything below runs as your sudo user.

```sh
# on the server
sudo apt update && sudo apt install -y docker.io docker-compose-v2
sudo mkdir -p /opt/daemon-tools
sudo chown "$USER:$USER" /opt/daemon-tools    # so rsync can write without sudo

# from your machine
rsync -av deploy/ USER@SERVER:/opt/daemon-tools/

# on the server
cd /opt/daemon-tools
cp .env.example .env            # set DOMAIN + GHCR_OWNER
mkdir -p config/prod config/dev # tenants.yaml + firebase SA jsons per environment
docker compose up -d
```

DNS at the registrar: A records for `@`, `mcp`, `dev.mcp` → server IP. Caddy fetches TLS
certificates automatically once DNS resolves.

## Updating a config file: use `rsync --inplace`

```sh
rsync -av --inplace deploy/prometheus/prometheus.yml USER@SERVER:/opt/daemon-tools/prometheus/prometheus.yml
```

**`--inplace` is not optional here, and leaving it off fails silently.** `Caddyfile` and
`prometheus.yml` are bind-mounted as *single files*, and Docker resolves a single-file mount to an
inode when the container starts. Plain `rsync` writes a temp file and renames it over the target, so
the host directory gets a **new** inode while the container stays attached to the old one. The
container then reads the pre-edit file forever, and nothing anywhere reports a problem: `cat` on the
host shows your change, the config reload logs success, and the setting simply never takes effect.
`--inplace` writes through the existing inode, so the container sees it.

This bit us once already — a `prometheus.yml` change reloaded "successfully" three times against the
stale file. To confirm what the container actually has, ask the container, not the host:

```sh
docker compose exec prometheus grep out_of_order /etc/prometheus/prometheus.yml
```

If a mount is already orphaned, `--inplace` cannot reattach it — only recreating the container can:

```sh
docker compose up -d --force-recreate prometheus   # `restart` is NOT enough; it keeps the old mount
```

For Prometheus specifically, prefer to get it right in one pass: recreating drops the in-memory
delta-to-cumulative state and shows up as a counter reset on the live Grafana panels, whereas
`--inplace` + `docker compose kill -s SIGHUP prometheus` applies the change with no restart at all.
Directory mounts (`./keycloak/themes`, `./landing`) are immune — the trap is single files only.

## Config layout (server-only, never in git)

```
config/
  prod/
    tenants.yaml            # tenants, key hashes, tool wiring (see /config/tenants.example.yaml)
    firebase/*-sa.json      # service accounts referenced by tenants.yaml
  dev/
    tenants.yaml
    firebase/*-sa.json
```

Containers see their config dir as `/config`, so paths inside tenants.yaml are like
`/config/firebase/wordgame-sa.json`. Audit logs persist in named volumes (`/data/audit.jsonl`).

**Permissions.** The image runs as `node` = uid 1000, which normally differs from the admin
user's uid (cloud-init takes 1000 for the image's default user), so a service-account file
owned by the admin is unreadable to the container — `EACCES` in a startup crash loop. Give the
keys to uid 1000 and keep the directories traversable:

```sh
sudo chmod 755 config config/prod config/dev config/*/firebase
sudo chown 1000:1000 config/*/firebase/*.json
sudo chmod 600 config/*/firebase/*.json    # secret: only the container can read it
chmod 644 config/*/tenants.yaml            # hashes only, not secret
```

## Images

Built and pushed by `.github/workflows/deploy-mcp.yml`:

- `ghcr.io/<owner>/daemon-tools-mcp:dev` — every trunk push touching mcp-server/lib; auto-deployed to `dev.mcp.<domain>`
- `ghcr.io/<owner>/daemon-tools-mcp:prod` — promoted manually via workflow_dispatch
- `:sha-<commit>` — every build, for pinning/rollback

And by `.github/workflows/deploy-web.yml`: `ghcr.io/<owner>/daemon-tools-web:latest` (plus
`:sha-<commit>`) on every trunk push touching `web/` or `lib/roas-forecast/`, auto-deployed to
`tools.<domain>`. One instance, no dev/prod split.

NOTE: the first push creates the GHCR package as **private**. Make it public once
(GitHub → org → Packages → daemon-tools-mcp → settings) so the server can pull anonymously.

## Static sites

`sites/<name>/` on the server holds plain-file sites whose source is kept in another repo. Caddy
serves each at the hostname its block in the Caddyfile names, so far only `anna.<domain>`. They
are uploaded by their own project's deploy script, never by anything in this repo: see
[sites/README.md](sites/README.md), and step 16 of [SETUP.md](SETUP.md) for the one-time setup.

Like `config/`, the files exist only on the server and are ignored by git. Unlike `config/`, they
need no backup: running the site's deploy script again puts them back.

## Routine operations

- Add a person/key: `pnpm keygen` locally → paste hash into `config/<env>/tenants.yaml` → `docker compose restart mcp` (or `mcp-dev`)
- Rollback: `docker compose pull` a pinned `:sha-...` tag (edit compose or retag) → `up -d`
- Logs: `docker compose logs -f mcp` · audit trail: `docker compose exec mcp cat /data/audit.jsonl`
