# New server, from zero

Chronological runbook for standing up a fresh MCP host. `deploy/README.md` is the reference for
routine operations once it's running; this file is the one-time bootstrap.

Written from the OVH + Ubuntu 26.04 build, but nothing here is OVH-specific except where noted.
Gotchas we actually hit are called out — they cost real time.

Placeholders: `SERVER_IP`, `ADMIN` (your account, e.g. `daemonica`), `DOMAIN`.

---

## 1. Provision the VPS

Entry-tier VPS is enough: 2 vCore / 4 GB / 40 GB, x86 (**not** ARM — CI builds x86 images).
Ubuntu LTS, no control panel.

- **OVH:** the VPS product lives under **Bare Metal Cloud**, not Public Cloud. Public Cloud is the
  metered AWS-style platform (Kubernetes, object storage, vRack) — 3× the price and not what we want.
  Decline vRack, extra IPs, and any managed options. Take the free automated backup if offered.
- Attach an SSH key during ordering if the form allows; otherwise the provider emails a password.

## 2. Keys (on your Mac)

Two keys, two purposes: one is yours, one is CI's. Never reuse a key that already has another job.

```sh
ssh-keygen -t ed25519 -f ~/.ssh/id_daemonica_server -C "you@daemon-server"
ssh-keygen -t ed25519 -f ~/.ssh/id_daemonica_deploy -N "" -C "github-actions@daemon-tools"
```

`-N ""` on the deploy key: CI cannot answer a passphrase prompt.

Add to `~/.ssh/config` — `IdentitiesOnly` stops ssh offering every key you own to every host
(servers cap auth attempts, so a long key list can get you rejected before the right one is tried):

```
Host daemon
  HostName SERVER_IP
  User ADMIN
  IdentityFile ~/.ssh/id_daemonica_server
  IdentitiesOnly yes

Host *
  AddKeysToAgent yes
  UseKeychain yes
```

## 3. Admin user

**Gotcha:** OVH images disable root and ship a default user (`ubuntu`). Don't enable root, and
don't rename the default user in place — a half-finished `usermod -l` on the only sudo account of a
rootless box locks you out. Create a new user, verify it, then delete the old one.

```sh
# on the server, as the provider's default user
sudo adduser ADMIN
sudo usermod -aG sudo ADMIN

sudo mkdir -p /home/ADMIN/.ssh
sudo nano /home/ADMIN/.ssh/authorized_keys      # paste id_daemonica_server.pub
sudo chown -R ADMIN:ADMIN /home/ADMIN/.ssh
sudo chmod 700 /home/ADMIN/.ssh
sudo chmod 600 /home/ADMIN/.ssh/authorized_keys
```

Verify **from a second terminal**, keeping the first session open:

```sh
ssh daemon
sudo whoami        # must print: root
```

Only then:

```sh
sudo deluser --remove-home ubuntu
```

## 4. Disable password authentication

The single highest-value hardening step: port 22 on a public IP is brute-forced within hours.

**Gotcha:** editing `/etc/ssh/sshd_config` alone usually does nothing. Ubuntu cloud images include
drop-ins, sshd takes the **first** value it obtains, and the drop-in directory is read first — so
`50-cloud-init.conf`'s `PasswordAuthentication yes` beats both the main file and a later `60-`
drop-in. Fix with a file that sorts **before 50**.

```sh
sudo grep -r PasswordAuthentication /etc/ssh/sshd_config /etc/ssh/sshd_config.d/

printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' \
  | sudo tee /etc/ssh/sshd_config.d/01-hardening.conf

sudo sshd -t                            # validate BEFORE restarting
sudo systemctl restart ssh
sudo sshd -T | grep -i passwordauth     # must now say: no
```

Confirm from your Mac — expect `Permission denied (publickey)`:

```sh
ssh -o PubkeyAuthentication=no ADMIN@SERVER_IP
```

## 5. System + Docker

```sh
sudo apt update && sudo apt upgrade -y
sudo apt install -y fail2ban unattended-upgrades
sudo apt install -y docker.io docker-compose-v2
sudo usermod -aG docker $USER
sudo reboot                             # new kernel + docker group needs a fresh session
```

After reconnecting:

```sh
docker run --rm hello-world             # no sudo = group membership works
```

`unattended-upgrades` defaults are conservative: security patches only, never auto-reboots.

Note: `docker` group membership is effectively root (you can mount the host filesystem into a
container). The SSH key is the real security boundary on this box, not sudo.

## 6. Deploy user for CI

A machine account, separate from yours, so its key — which lives in GitHub's secret store — can be
revoked without touching your access. It gets docker group, **not** sudo.

```sh
sudo adduser --disabled-password --gecos "" deploy
sudo usermod -aG docker deploy
sudo mkdir -p /home/deploy/.ssh
sudo nano /home/deploy/.ssh/authorized_keys     # paste id_daemonica_deploy.pub
sudo chown -R deploy:deploy /home/deploy/.ssh
sudo chmod 700 /home/deploy/.ssh
sudo chmod 600 /home/deploy/.ssh/authorized_keys
```

Verify from your Mac — an empty container table means CI's exact path works:

```sh
ssh -i ~/.ssh/id_daemonica_deploy deploy@SERVER_IP docker ps
```

## 7. Stack directory + sync

```sh
# server
sudo mkdir -p /opt/daemon-tools
sudo chown "$USER:$USER" /opt/daemon-tools

# Mac, from the repo root — trailing slash on deploy/ is required
rsync -av deploy/ ADMIN@SERVER_IP:/opt/daemon-tools/
```

Re-runnable and non-destructive: without `--delete`, server-only files (`.env`, `config/`) survive
every re-sync.

## 8. Config

```sh
cd /opt/daemon-tools
cp .env.example .env
nano .env                               # DOMAIN=DOMAIN  GHCR_OWNER=<github owner, lowercase>
mkdir -p config/prod/firebase config/dev/firebase
```

Generate tokens on your Mac (`pnpm keygen`), one run per person/machine; paste the **hash** into
`tenants.yaml`, keep the **token** in a password manager. See `config/tenants.example.yaml`.
Service-account JSONs go up separately:

```sh
scp path/to/firebase-sa.json ADMIN@SERVER_IP:/opt/daemon-tools/config/prod/firebase/PROJECT-sa.json
```

**Gotcha:** the image runs as `node` = uid 1000; your admin account is likely uid 1001 (cloud-init
took 1000 for the default user you deleted). Files owned by 1001 with mode 600 are unreadable to
the container, which crash-loops with `EACCES`. Ownership must follow the container, not you:

```sh
sudo chmod 755 config config/prod config/dev config/*/firebase
sudo chown 1000:1000 config/*/firebase/*.json
sudo chmod 600 config/*/firebase/*.json    # secret: only the container can read it
chmod 644 config/*/tenants.yaml            # hashes only, not secret
```

## 9. DNS

A records at the registrar, all → `SERVER_IP`, lowest available TTL while setting up. Caddy asks
Let's Encrypt for a certificate per hostname on first request, so a name that does not resolve is a
service that never starts serving:

| Type | Host | Value | For |
|------|---------|-------------|-----|
| A | `@` | `SERVER_IP` | landing page |
| A | `mcp` | `SERVER_IP` | MCP (prod) |
| A | `dev.mcp` | `SERVER_IP` | MCP (dev) |
| A | `auth` | `SERVER_IP` | Keycloak |
| A | `grafana` | `SERVER_IP` | dashboards |
| A | `otel` | `SERVER_IP` | metrics ingest |
| A | `tools` | `SERVER_IP` | browser tools (`WEB_SUBDOMAIN`, step 15) |
| A | `anna` | `SERVER_IP` | static site kept in another repo (step 16) |

**Gotcha:** delete the registrar's default parking records first — Namecheap ships a URL Redirect
Record on `@` and a `www` CNAME to its parking page, and a redirect record can't coexist with an A
record on the same host.

Verify before starting Caddy:

```sh
dig +short DOMAIN mcp.DOMAIN dev.mcp.DOMAIN
```

## 10. Start

**Gotcha:** `:prod` does not exist until you promote something, so a plain `docker compose up -d`
fails on the `mcp` service. Start what exists first:

```sh
cd /opt/daemon-tools
docker compose up -d caddy mcp-dev
docker compose logs -f caddy            # watch for "certificate obtained successfully"
```

Certificates are automatic. Expect scanner traffic within minutes — Certificate Transparency logs
are public and bots watch them for new domains. Probes for `/.env` and `/.git/config` are normal
and reach nothing: the MCP hosts only reverse-proxy, they serve no files.

## 11. GitHub secrets + first promote

Repo → Settings → Secrets and variables → Actions:

| Secret | Value |
|--------|-------|
| `DEPLOY_HOST` | `SERVER_IP` |
| `DEPLOY_USER` | `deploy` |
| `DEPLOY_SSH_KEY` | `pbcopy < ~/.ssh/id_daemonica_deploy` (private key, whole file) |

Then Actions → **Deploy MCP** → Run workflow → `promote` = a full image tag, e.g.
`sha-<40-char-commit-sha>`. Promotion retags the exact image dev ran; it never rebuilds. Prefer a
`sha-` tag over `dev`, which moves under you.

```sh
docker compose up -d                    # all three, now that :prod exists
```

## 12. Verify end to end

```sh
curl https://mcp.DOMAIN/healthz

curl -s -X POST https://mcp.DOMAIN/<tenant>/mcp \
  -H "Authorization: Bearer dmt_..." \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
```

Then register with a client:

```sh
claude mcp add --transport http <name> https://mcp.DOMAIN/<tenant>/mcp \
  -s user --header "Authorization: Bearer dmt_..."
```

---

## 13. Keycloak — the Google-sign-in tier (optional)

Only needed for non-engineers. API keys work without any of this, and the MCP server ignores
OIDC entirely unless `OIDC_ISSUER` and `PUBLIC_URL` are both set.

Keycloak is the **authorization server**; our MCP servers are only resource servers that verify
its tokens. We never touch Google directly — Keycloak federates that.

### 13.1 DNS + secrets

The `auth` A record from step 9 must resolve before Keycloak can get a certificate. Then in `.env`:

```sh
KC_REALM=daemonica
KC_ADMIN_USER=admin
KC_ADMIN_PASSWORD=$(openssl rand -base64 24)     # your login to the Keycloak admin console
KC_DB_PASSWORD=$(openssl rand -base64 32)        # Keycloak ↔ Postgres only, never typed by a human
```

`KC_ADMIN_*` is a **bootstrap** account. After first login, create a real admin user in the
master realm and disable this one — the admin console is internet-facing.

### 13.2 Google OAuth client

Google Cloud Console → **APIs & Services → Credentials → Create OAuth client ID → Web
application**. Authorized redirect URI:

```
https://auth.DOMAIN/realms/KC_REALM/broker/google/endpoint
```

Any Google account can create this. On the consent screen, **User Type**:

- **Internal** — only available with Google Workspace; restricted to your org, no verification.
- **External** — required for personal Gmail. Publish it rather than leaving it in *Testing*:
  testing-mode refresh tokens expire after 7 days, so users would re-authenticate weekly.
  Publishing is not gated on Google's review process for basic `email`/`profile` scopes —
  verification applies to sensitive and restricted scopes, which we don't request.

Google only proves *who* someone is. Whether they get in is decided by `allow_emails` in
`tenants.yaml`, so a permissive Google config is fine.

### 13.3 Start it

```sh
docker compose up -d keycloak-db keycloak
docker compose logs -f keycloak      # first boot runs schema migrations, ~30s
```

Then sign in at `https://auth.DOMAIN/admin`.

### 13.4 Realm + Google identity provider

1. Create a realm named to match `KC_REALM` — it becomes part of the issuer URL, so renaming it
   later invalidates every connected client.
2. **Identity Providers → Google** → paste the Client ID and Secret from 13.2.

### 13.5 Audience binding — required, and easy to miss

Keycloak does not implement the MCP spec's `resource` parameter, so tokens must be
audience-bound through a scope instead. Without this, our servers reject every token (they
verify `aud` against their own public URL).

Per MCP host: **Client scopes → Create client scope** (e.g. `mcp:tools`, type *Optional*) →
**Mappers → Configure a new mapper → Audience** → set **Included Custom Audience** to that
host's URL:

| Scope | Included Custom Audience |
|-------|--------------------------|
| for prod | `https://mcp.DOMAIN` |
| for dev | `https://dev.mcp.DOMAIN` |

### 13.6 Client registration for Claude

MCP clients register themselves rather than being pre-created, since nobody hands a designer a
client ID. Keycloak supports MCP 2025-03-26 with **no registration setup at all**, so try
connecting a client before configuring anything here — you may not need it.

If a client fails at the registration step, the mechanism is Dynamic Client Registration
(RFC 7591), which Keycloak has supported for years: **Realm Settings → Client registration →
Anonymous access policies**. Loosen those policies only as far as a client actually requires.

**Not available on 26.4:** Keycloak's MCP guide also describes Client ID Metadata Document
(CIMD) registration behind `--features=cimd`. That flag does not exist in 26.4 — passing it
makes Keycloak refuse to start with `cimd is an unrecognized feature`. It belongs to a later
release; check `--features=help` for what the running version actually offers before enabling
anything from that guide.

### 13.6b Login theme (only the Google button)

There is no built-in switch for "show the identity providers but not the username/password
form" — the IdP buttons are rendered *by* the login form template, so disabling the `forms`
execution removes the entire page rather than just the fields. Keycloak's documented answer is
a custom theme, and `deploy/keycloak/themes/daemonica/` is one: it inherits the stock login
theme and adds a stylesheet that hides the form.

Purely cosmetic, and legitimately so: no local users exist in this realm, so the password form
could never authenticate anyone in the first place.

Enable it under **Realm Settings → Themes → Login theme → `daemonica`**. Themes are cached in
production mode, so after editing the CSS run `docker compose restart keycloak`.

The alternative — **Authentication → Flows → browser → Identity Provider Redirector →
Default Identity Provider = `google`** — skips the page entirely and goes straight to Google.
Fewer clicks for the user, but no branding and no provider choice if you ever add a second one.

### 13.7 Grant access, export, verify

Add emails to the tenant in `config/prod/tenants.yaml`:

```yaml
tenants:
  tapempire:
    allow_emails:
      - designer@example.com
```

then `docker compose restart mcp`.

**Export the realm** so the database stays a cache rather than the only copy:

```sh
docker compose exec keycloak /opt/keycloak/bin/kc.sh export \
  --dir /tmp/realm --realm KC_REALM
docker compose cp keycloak:/tmp/realm ./config/keycloak-realm
```

Keep that with the rest of `config/` in your encrypted backup. Verify the metadata document
points where it should:

```sh
curl https://mcp.DOMAIN/.well-known/oauth-protected-resource
```

Then add the connector in Claude Desktop or claude.ai using just the URL — the 401 carries
`resource_metadata`, which is what makes the browser sign-in appear.

---

## 14. Metrics — Prometheus + Grafana (optional)

Token and cost history for Claude Code and Codex. `jobs/claude-usage` counts the transcripts on your
Mac and pushes the totals over OTLP; Prometheus stores them; Grafana draws them. There is no collector
in between — Prometheus ingests OTLP directly, so a collector would only forward.

Worth being clear about what this is *not*: it measures **tokens**, while a Max plan is metered on
rate-limit windows. `/usage` inside Claude Code remains the only authority on how much of your plan
you have consumed. These two numbers will not agree and neither is wrong.

It also only sees the Mac the job runs on.

### 14.1 DNS + secrets

`grafana` and `otel` A records from step 9. Then in `.env`:

```sh
OTEL_INGEST_TOKEN=$(openssl rand -hex 32)        # the job on the Mac gets the same value, 14.4
GRAFANA_ADMIN_PASSWORD=$(openssl rand -base64 24)
GRAFANA_OIDC_SECRET=                             # filled in 14.2
```

### 14.2 Grafana client in Keycloak

Requires step 13. **Clients → Create client**:

| Field | Value |
|-------|-------|
| Client ID | `grafana` |
| Client authentication | On (confidential) |
| Valid redirect URIs | `https://grafana.DOMAIN/login/generic_oauth` |
| Web origins | `https://grafana.DOMAIN` |

**Credentials → Client secret** → paste into `GRAFANA_OIDC_SECRET`.

Everyone who signs in lands as **Viewer**. Promote yourself with the local `admin` account
(`https://grafana.DOMAIN/login` — the form is still there) → Administration → Users.

### 14.3 Start

```sh
docker compose up -d prometheus grafana
docker compose logs -f grafana        # provisioning errors surface here, not in the UI
```

### 14.4 Send it the numbers

Install the job on the Mac: [jobs/claude-usage](../jobs/claude-usage/README.md#scheduling-macos). Its
env file takes `https://otel.DOMAIN/api/v1/otlp` and the `OTEL_INGEST_TOKEN` from 14.1.

**Leave Claude Code's own telemetry (`CLAUDE_CODE_ENABLE_TELEMETRY`) off.** It ran here until
2026-12-31 and no chart could use it, because both ways of running it are bad:

- **With session IDs**, every session creates a permanent new time series and the database grows
  without limit.
- **Without them**, every open session writes its own running total to the same series, and Prometheus
  reads each drop between them as a restart. Any sum or rate over these counters comes out more than a
  thousand times too high.

### 14.5 Verify

```sh
# Unauthenticated ingest must be refused, and the query API must not be routed at all.
curl -s -o /dev/null -w 'ingest without token: %{http_code}\n' https://otel.DOMAIN/api/v1/otlp/v1/metrics
curl -s -o /dev/null -w 'query API: %{http_code}\n' https://otel.DOMAIN/api/v1/query?query=up
```

Both should be `401`. Then send today's total from the Mac and check the names actually landed:

```sh
# Mac, from the repo root
jobs/claude-usage/launchd/run.sh --today
```

```sh
# server
docker compose exec prometheus wget -qO- \
  'http://localhost:9090/api/v1/label/__name__/values' | tr ',' '\n' | grep claude
```

Expect `claude_usage_today_tokens`, `claude_usage_archive_daily_tokens` and friends.

### 14.6 Monday summary to Telegram (optional)

`usage-summary` posts last week's tokens, Monday to Sunday, every Monday at 09:00. It reads Prometheus, so
the Mac need not be online at that moment. It does need the Mac's nightly run to have sent Sunday: until
then it waits, and from 20:00 it sends what it has and names the missing days.

In `.env`:

```sh
TELEGRAM_BOT_TOKEN=     # same bot as the CI build notifications
TELEGRAM_CHAT_ID=       # the chat it writes to
USAGE_TZ=               # your home zone, as TZ in the Mac job's env file, e.g. Europe/Berlin
```

```sh
# Mac, from the repo root
rsync -av deploy/docker-compose.yml deploy/.env.example deploy/usage-summary ADMIN@SERVER_IP:/opt/daemon-tools/

# server
docker compose up -d usage-summary
docker compose logs usage-summary                                 # "next message: …"
docker compose exec usage-summary node /app/summary.mjs --print   # last week's message, without sending it
```

Nothing arrives before the next Monday: the very first start skips a week whose 09:00 has passed. A failed
send is tried again every five minutes, and a server that was down on Monday sends when it is back.

## 15. Browser tools — `tools.DOMAIN` (optional)

Pages for people rather than for Claude, from `web/` in the repo: so far the ROAS forecast at
`/roas-forecast/`. The server pulls the forecast's report from Adjust once a day (15.4), and
everyone who opens the page sees the newest pull. Uploading an Adjust export there saves it on the
server too, in a list of exports to switch to.

**There is no sign-in.** Anyone who has a page's address can open it, read the export on it (spend,
revenue, campaign names) and upload a new one. The bare `tools.DOMAIN` answers 404 and every
response tells search engines to stay out, so the hostname alone, which certificate transparency
logs publish, does not lead to a page. That is all the protection there is.

The subdomain is `WEB_SUBDOMAIN` in `.env`, and it defaults to `tools`, so `.env` needs nothing for
it. Renaming it later takes a new DNS record and `docker compose up -d caddy`.

### 15.1 Image

The **Deploy web** workflow builds `ghcr.io/<owner>/daemon-tools-web` on every trunk push that
touches `web/` or `lib/roas-forecast/`, and redeploys it once the server has the service. Its first
push creates the package as **private**: make it public (same place as the MCP image), or the
server cannot pull it.

### 15.2 Start

With the `tools` A record from step 9 in place:

```sh
# Mac, from the repo root. --inplace: the Caddyfile is a single-file mount (see README.md)
rsync -av --inplace deploy/Caddyfile ADMIN@SERVER_IP:/opt/daemon-tools/Caddyfile
rsync -av deploy/docker-compose.yml deploy/.env.example ADMIN@SERVER_IP:/opt/daemon-tools/

# server
docker compose up -d web
docker compose up -d caddy           # recreated for WEB_SUBDOMAIN; the other sites blink once
```

Uploads live in the `web_data` volume under `/data/roas-forecast/exports`, one CSV + one JSON per
upload, and the daily pulls under `/data/roas-forecast/pulls`. The 10 newest uploads and the 7
newest pulls are kept. They are copies of Adjust data, so they are not on the backup list.

### 15.3 Verify

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://tools.DOMAIN/roas-forecast/   # 200
curl -s -o /dev/null -w '%{http_code}\n' https://tools.DOMAIN/                 # 404
```

Then open `https://tools.DOMAIN/roas-forecast`, upload an export, and open the page in another
browser: it shows the same export, with the upload's date and time in the footer.

### 15.4 Daily pull from Adjust

The report the page pulls is written out in `web/src/adjust-pull.ts`: dimensions, metrics and
settings, every install day from a fixed first day to yesterday. The server adds two secrets from
`.env`, like the others:

- `ADJUST_API_TOKEN`: an Adjust user's API token (Account settings → My profile). It reads every
  app that user can, so a user that sees only the apps the report needs is the safer choice.
  Resetting it in Adjust stops the pull until `.env` has the new one.
- `ADJUST_APP_TOKEN`: the token of the app the report is about, from Adjust's app list.

```sh
# Mac, from the repo root: the API token saved as ~/.config/adjust/token (umask 077; pbpaste > that file)
rsync -av deploy/docker-compose.yml deploy/.env.example ADMIN@SERVER_IP:/opt/daemon-tools/
{ printf 'ADJUST_API_TOKEN=%s\n' "$(cat ~/.config/adjust/token)"; echo 'ADJUST_APP_TOKEN=<app token>'; } \
  | ssh ADMIN@SERVER_IP 'cat >> /opt/daemon-tools/.env'

# server
cd /opt/daemon-tools
docker compose up -d web                   # recreated with the two tokens
docker compose logs web | grep -i adjust   # "pulls the forecast's report once a day", then "saved …"
```

The first pull comes at start-up after 06:00 UTC, otherwise at the first hourly check after it. A
failed pull is logged and tried again an hour later, and the page keeps the last good one.

## 16. Static sites — `anna.DOMAIN` (optional)

Sites Caddy serves as plain files, whose source is kept in another repo. So far one: `anna.DOMAIN`,
a preview copy of a storefront that will live at its own domain, from `margin-gallery/` in the
private `techno-tools` repo. Nothing is built here and no container is added: the files sit in
`sites/anna/` on the server, and Caddy gets `sites/` as a read-only mount.

There is no sign-in. Every response carries `X-Robots-Tag: noindex`, because the address people
should find is the real one. Pages, styles and scripts are revalidated on every visit, so an upload
shows at once; fonts and pictures are cached for a day.

### 16.1 Start

The `anna` A record from step 9 comes first: Caddy asks for the certificate as soon as it knows the
hostname, and failed attempts count against Let's Encrypt's limits.

```sh
# Mac, from this repo's root. --inplace: the Caddyfile is a single-file mount (see README.md)
rsync -av --inplace deploy/Caddyfile ADMIN@SERVER_IP:/opt/daemon-tools/Caddyfile
rsync -av deploy/docker-compose.yml ADMIN@SERVER_IP:/opt/daemon-tools/
rsync -av deploy/sites/ ADMIN@SERVER_IP:/opt/daemon-tools/sites/

# Mac, from techno-tools/margin-gallery: fills sites/anna/
./deploy.sh

# server
cd /opt/daemon-tools
docker compose up -d caddy           # recreated for the new mount; the other sites blink once
```

**Gotcha:** `sites/` must exist before Caddy is recreated, which the third rsync takes care of.
Docker creates a missing bind-mount source by itself, owned by root, and the site's upload then
fails with "permission denied". If that happened: `sudo chown -R "$USER:" /opt/daemon-tools/sites`.

### 16.2 Verify

```sh
curl -sI https://anna.DOMAIN/ | grep -iE '^(HTTP|cache-control|x-robots-tag)'   # 200, no-cache, noindex
curl -s -o /dev/null -w '%{http_code}\n' https://anna.DOMAIN/nope               # 404
```

Later uploads are only `./deploy.sh` in the site's project: Caddy reads the files on each request,
so nothing here restarts. A second site is a new block in the Caddyfile, an A record, an upload and
`docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`.

---

## Afterwards

- **Back up `config/` off the server, encrypted.** Everything else redeploys from git + GHCR;
  `tenants.yaml` and the service-account keys exist nowhere else.
- Volumes created before the image gained its `/data` ownership fix stay root-owned. On a server
  built from an older image: `docker compose exec -u root mcp chown node:node /data`.
