# sites

Static sites that Caddy serves but this repo does not contain. Each site is one folder here **on
the server** (`/opt/daemon-tools/sites/<name>/`), filled by an rsync from the project that owns it,
and one block in [`../Caddyfile`](../Caddyfile) that points a hostname at it.

| Folder | Address | Source |
|--------|---------|--------|
| `anna/` | `anna.<domain>` | preview of a storefront that will live at its own domain; kept in the private `techno-tools` repo (`margin-gallery/`), uploaded with its `deploy.sh` |

Only this file is in git: everything else under `sites/` is ignored, so a site's files cannot end up
in this public repo by accident. The folder is mounted read-only into the Caddy container as
`/srv/sites`.

Adding a site: a block in the Caddyfile, an A record for the hostname, upload the files, then
`docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile` (see step 16 of
[`../SETUP.md`](../SETUP.md) for the first one, which also needs the mount).
