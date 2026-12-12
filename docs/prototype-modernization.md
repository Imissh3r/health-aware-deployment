# Prototype modernization and delivery

Selections were checked on 12 December 2026. The application uses exact
direct pins and locked installations. Use `nvm install` and `nvm use` in
the worktree to select the same Node.js version as the image and workflow.

| Component | WP3 | Latest release checked | WP4A and rationale |
|---|---|---|---|
| Node.js | Local 24.22.2, image 24.24.0 | 26.15.0, 24.24.0 on LTS 24 | 24.24.0 security release, explicit Bookworm slim base |
| npm | Local 11.19.1, image 11.21.3 | 12.2.3 | 11.21.3 bundled with selected Node LTS, matches local, image and CI |
| React and React DOM | 19.2.7 | 19.3.1 | 19.3.1 together, meets React DOM peer |
| Vite | 7.3.8 | 8.4.2 | 8.4.2, Node 24 meets engine and current Vitest peer |
| Vitest | 3.2.6 | 5.1.2 | 5.1.2, supports Vite 8 and jsdom; development only |
| jsdom | 27.4.0 | 31.2.0 | 31.2.0, Node 24.24 meets minimum 24.15; development only |
| Express, pg | 5.3.0, 8.23.1 | 5.3.0, 8.23.1 | Same versions, now exact manifest pins |
| Prometheus JS client | 0.16.1 | 0.16.1 | Same version, supports Node 24 |
| Prometheus | 3.9.1 | 3.17.0, 3.13.7 on LTS | 3.13.7 LTS through July 2027, existing v3 TSDB and retention configuration |
| Grafana | 12.3.1 | 13.4.0 | 13.4.0 Ubuntu image, SQLite and provisioned dashboard on verified copies |
| PostgreSQL | 17.11 | 19.0, 17.12 on major 17 | 17.12 patch. Preserves the cluster format |
| Nginx | 1.30.6 | 1.30.9 stable, 1.31.11 mainline | 1.30.9 Alpine, stable track with the corresponding security fixes |

Node 24.24.0 includes TLS, crypto and HTTP/2 security fixes. Nginx
1.30.9 includes fixes for CVE-2026-137663, CVE-2026-141128,
CVE-2026-141132 and CVE-2026-141133. PostgreSQL 17.12 needs no dump
and restore within major 17, but its release notes require reviewing
potentially affected indexes. The sample application creates no
application tables or indexes. Grafana's 13.0 and 13.4 upgrade guides
describe dashboard storage and database migrations, which is why the
updated image must use a copy. The Grafana legacy HTTP APIs used for
local checks are deprecated in 13 and were checked separately from
dashboard rendering. The prototype uses no plugin URLs carrying
credentials and no user signup workflow. These features are prerequisites
for the Grafana credential exposure advisory (CVE-2026-111006, medium)
and the invited-role escalation (CVE-2026-88965, high), respectively.
The latter advisory lists Grafana 13.4.0 as fixed. No React Server Components
packages are part of the client build.

Sources include the [Node release](https://nodejs.org/en/blog/release/v24.24.0),
[PostgreSQL patch notes](https://www.postgresql.org/docs/release/17.12/),
[NGINX advisories](https://nginx.org/en/security_advisories.html),
[Prometheus LTS release](https://github.com/prometheus/prometheus/releases/tag/v3.13.7),
[Grafana 13.0 upgrade](https://grafana.com/docs/grafana/latest/upgrade-guide/upgrade-v13/upgrade-v13.0/),
[Grafana 13.4 upgrade](https://grafana.com/docs/grafana/latest/upgrade-guide/upgrade-v13/upgrade-v13.4/),
[Grafana advisories](https://grafana.com/security/),
[Vite migration](https://vite.dev/guide/migration) and
[Vitest migration](https://vitest.dev/guide/migration/).
The backend and frontend lockfile audits reported zero findings in
both all-dependency and production-only scopes. The frontend build and
DOM test tools are development dependencies. The review records contain
the audit output and resolved image identities. Vendor release notes
were used for image-level findings. A separate OS-layer CVE scan was
not performed, and the registry audit does not certify application or
container security.

## Persistent data

The existing project keeps its private credentials. Stop it using the
[observability runbook](prototype-observability.md) before taking backups.
The original project volumes end in `db-data`, `prometheus-data` and
`grafana-data`. The new configuration uses separate volumes with an
additional `-wp4a` suffix. Do not change the old image tags or point older
monitoring binaries at an upgraded database or TSDB.

The migration used stopped, read-only sources. Each compressed tar preserved
numeric ownership, permissions, ACLs and extended attributes. Source and
restored volume inventories, file hashes and archived metadata were compared.
Backups are kept outside Git with directory mode 0700 and file mode 0600.
The review archive contains only checksums and sanitized backup records.

To restore, use an empty project-scoped volume. Verify the chosen archive
against the recorded SHA-256 and run `gzip -t` before extracting. For example,
after setting `archive` to the verified private Prometheus tarball:

```bash
set -o pipefail
volume=health-aware-prototype_prometheus-data-restore
if docker volume inspect "$volume" >/dev/null 2>&1; then
  echo "Restore destination already exists" >&2
  exit 1
fi
docker volume create --label com.docker.compose.project=health-aware-prototype \
  --label com.docker.compose.volume=prometheus-data-restore "$volume"
helper=postgres@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f
gzip -dc "$archive" | docker run --rm --pull never --network none -i --user 0 \
  --entrypoint tar --mount "type=volume,src=$volume,dst=/data" "$helper" \
  -C /data --numeric-owner --same-owner --same-permissions --acls --xattrs -xpf -
gzip -dc "$archive" | docker run --rm --pull never --network none -i --user 0 \
  --entrypoint tar --mount "type=volume,src=$volume,dst=/data,readonly" "$helper" \
  -C /data --numeric-owner --acls --xattrs -df -
```

For a technology rollback, stop the current stack. With the existing
prototype environment exports from the observability runbook, use the
accepted WP3 overlay and original volumes:

```bash
previous=$(mktemp /tmp/prototype-wp3.XXXXXXXX.yaml)
git show b0b677e979b83701c63271891ef603f80cccffbf:compose.prototype.yaml > "$previous"
export COMPOSE_FILE="$PWD/compose.yaml:$previous"
docker compose config --quiet
docker compose config --images
docker compose up -d --no-build --pull never --wait --wait-timeout 120
```

This uses the retained :wp3 app tags, PostgreSQL 17.11 and Nginx 1.30.6
under their prior local tags, Prometheus 3.9.1, and Grafana 12.3.1. Compare
local image IDs with the preservation record before using those tags. If
recovering from backups instead of originals, use the WP3 configuration
with a final local override mapping each volume to its clean restored
copy. The backup represents the pre-modernization state and excludes
observations collected after it.

## Candidate delivery in WP4B

The separate workflow validates PRs and branch pushes with read-only
permissions. A maintainer dispatch from protected `prototype-integration`
in the source repository is required to publish. Configure the branch
protection and make the workflow available for dispatch through the
repository's default branch or GitHub-supported release procedure.
The publication job receives only package-write permission, loads the
saved image from the validation run, and checks its hash, image ID and
OCI revision before tagging and publishing. It uses the same image
tested with real PostgreSQL, UI assets, and metrics. The run summary
records the commit and registry digest. See the [GitHub guidance for
action pinning](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions).

After authorized publication, set `PROTOTYPE_CANDIDATE_DIGEST` to the
real `sha256:<64 lowercase hex digits>` from that run. The SHA in the
image tag identifies source; the registry digest identifies the artifact.
With the normal prototype exports already loaded:

```bash
[[ "$PROTOTYPE_CANDIDATE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
export PROTOTYPE_CANDIDATE_DIGEST
export COMPOSE_FILE="$PWD/compose.yaml:$PWD/compose.prototype.yaml:$PWD/compose.prototype-delivery.yaml"
docker compose config --quiet
docker compose config --images
docker compose pull candidate
docker compose build app
docker compose up -d --no-build --pull never --wait --wait-timeout 120
```

Confirm the running candidate reference, image identity and OCI revision
against the publication run. The overlay removes the candidate build and
keeps the existing versions, ports, profiles and volumes. WP4B owns the
push, hosted run, publication and full promotion/automatic recovery
demonstration. Verify cold and warm UI loads before and after both
traffic switches and inspect Grafana during that demonstration. See the
[frontend runbook](prototype-frontend.md) for manual checks.
