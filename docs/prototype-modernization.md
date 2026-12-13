# Prototype modernization and delivery

This is the historical WP4A selection and migration record at `3fb94ad`.
Use the [final guide](final-prototype.md) for current setup. The release
comparisons below reflect the selection date.

Selections were checked on 12 December 2026. The application uses exact
direct pins and locked installations. Use `nvm install` and `nvm use` in
the worktree to select the same Node.js version as the image and workflow.

| Component | WP3 | Latest release checked | WP4A and rationale |
|---|---|---|---|
| Node.js | Local 24.22.2, image 24.24.0 | 26.15.0, 24.24.0 on LTS 24 | 24.24.0 security release, explicit Bookworm slim base |
| npm | Local 11.19.1, image 11.21.3 | 12.2.3 | 11.21.3 bundled with selected Node LTS, matches local, image and CI |
| React and React DOM | 19.2.7 | 19.3.1 | 19.3.1 together, meets React DOM peer |
| Vite | 7.3.8 | 8.4.2 | 8.4.2, Node 24 meets engine and current Vitest peer |
| Vitest | 3.2.6 | 5.1.2 | 5.1.2, supports Vite 8 and jsdom (development only) |
| jsdom | 27.4.0 | 31.2.0 | 31.2.0, Node 24.24 meets minimum 24.15 (development only) |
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

The original project is stopped. Preserve its credentials, images and
volumes. Use only stopped sources for the recorded backup procedure.
The original project volumes end in `db-data`, `prometheus-data` and
`grafana-data`. The new configuration uses separate volumes with an
additional `-wp4a` suffix. Do not change the old image tags or point older
monitoring binaries at an upgraded database or TSDB.

The migration used stopped, read-only sources. Each compressed tar preserved
numeric ownership, permissions, ACLs and extended attributes. Source and
restored volume inventories, file hashes and archived metadata were compared.
Backups are kept outside Git with directory mode 0700 and file mode 0600.
The review archive contains only checksums and sanitized backup records.

The archived recovery procedure used a retained PostgreSQL helper with
GNU tar, numeric owners, permissions, ACLs and extended attributes. Verify
the archive digest and gzip integrity before restoring to an empty, separate
volume. Compare the restored tree with the source and mount sources read-only.
Copy the entire Grafana data directory. Keep old data with its matching
software versions and preserve original image identities.

The WP3 fallback used the overlay from `b0b677e` with the original volumes
and retained WP3 tags. Those backups predate subsequent observations.
The WP4B stack instead used the migrated volumes and a locally built
stable `:wp4a` image with a digest-pinned candidate. The refined functional
project had independent writable stores. It used three verified
copies of the migrated data.

## Accepted delivery

The [prototype workflow](../.github/workflows/prototype-delivery.yaml)
validates a combined image against real PostgreSQL, UI assets and metrics.
Trusted manual dispatch packages that image with checksums and its Docker
identity. The package-writing job loads and verifies the saved image before
publishing it. Artifact retention is three days. Keep authenticated receipts
privately beyond that window.

| Milestone | Source | Delivery run |
|---|---|---|
| Integrated controller demonstrations | `3fb94ad` | [48972844692](https://github.com/Imissh3r/health-aware-deployment/actions/runs/48972844692) |
| Refined presentation | `dd3a6ab` | [49015845976](https://github.com/Imissh3r/health-aware-deployment/actions/runs/49015845976) |

The [final image record](final-prototype.md#delivery-and-branch-roles)
separates the source commit, registry digest and configuration digest.
The delivery overlay sets only the candidate image. Rebuilding the stable
service under the original project could overwrite a retained tag. Follow
the isolated two-slot requirements in the final guide instead.
