# Health-Aware Deployment and Recovery for Containerized Web Applications

An M.Tech dissertation project on deciding when to route traffic to a new
application version and when to restore its predecessor.

A process can respond to a liveness probe and reach its database while its
workload returns HTTP 500. This project tests the candidate's workload before
switching Nginx, then monitors requests through the same proxy clients use.
The controller verifies the serving version after each traffic switch.

## System architecture

```mermaid
flowchart LR
    Browser["Browser or experiment driver"] --> Proxy["Nginx"]
    Proxy -->|stable route| Stable["Express 1.0.0"]
    Proxy -->|candidate route| Candidate["Express 2.0.0"]
    Stable --> DB["PostgreSQL"]
    Candidate --> DB
    Controller["Host controller"] -->|validate via app| Candidate
    Controller -->|configure and probe| Proxy
    Prom["Prometheus"] -->|scrape| Stable
    Prom -->|scrape| Candidate
    Graf["Grafana"] -->|query| Prom
```

The stable service remains available during promotion. A supervised monitor checks for consecutive failures from
the promoted version, confirms ownership under a lock and restores the saved
route. Prometheus and Grafana expose what happened. The controller uses its
own probes for decisions. Only one of the two proxy routes is active.

## Try the application

For a local source build, use a fresh checkout, Bash, Docker Engine with
Compose and an unused loopback port 3000. Use a clean shell without inherited
Compose, application or database overrides. Check that the example project name is unused.
From the repository root, create a private file once, then edit the database
values in it. Use a unique local password and keep the file out of Git.

```bash
(umask 077 && set -C && cat .env.example > .env)
```

Stop if the file already exists. After editing it, start the two-service example.

```bash
docker compose -p health-aware-quickstart -f compose.yaml config --quiet
docker compose -p health-aware-quickstart -f compose.yaml up -d --build --wait db app
```

Open [Workload check](http://127.0.0.1:3000/ui/) and select **Run workload**.
To check database readiness, open [/ready](http://127.0.0.1:3000/ready).
Compare the workload version and counter with the response body. The browser
counts attempts on this page. The application counts requests from all
sources handled by its process.

This example uses the base Compose file and a local build. For the six-service
system, authenticated image, ports and safety checks, see the
[final prototype guide](docs/final-prototype.md).

Stop the example and retain its containers and database volume.

```bash
docker compose -p health-aware-quickstart -f compose.yaml stop app db
```

## Code and tools

| Location | Responsibility |
|---|---|
| [Application](apps/sample-app/) | JavaScript, Node.js 24.24.0, Express 5.3.0, PostgreSQL client and request metrics |
| [Frontend](apps/sample-app/ui/) | React 19.3.1, JSX and Vite 8.4.2 |
| [Compose](compose.prototype.yaml) and [infrastructure](infra/) | PostgreSQL 17.12, Nginx 1.30.9, Prometheus 3.13.7 and Grafana 13.4.0 in the integrated prototype |
| [Controllers](tools/controller/) | Validation, promotion, ownership, recovery and conventional release |
| [Driver](tools/driver/) and [experiment tools](tools/experiments/) | Fixed-rate client, scenario runners, evidence checks and paired analysis |
| [Workflows](.github/workflows/) | Hosted validation, smoke tests and delivery to GitHub Container Registry |

The [test instructions](docs/final-prototype.md#automated-tests) cover the
backend, frontend, combined build, driver and controllers. The
[delivery workflow](.github/workflows/prototype-delivery.yaml) publishes
the smoke-tested image only on trusted manual dispatch. Deployment is
initiated locally. A push to `main` triggers neither validation nor publication.

## Comparative evaluation

The closed single-host study compared health-aware and conventional workflows
for healthy releases, faulty candidates and post-rollout degradation. Of 24
planned pairs, 22 were authenticated for descriptive comparison. Two healthy
release pairs had historical provenance shortfalls. The fault scenarios used
controlled workload HTTP 500 responses and a scripted delay before conventional
restoration. The findings apply to the tested conditions and do not estimate
human response time or establish production guarantees.

See the [study scope and evidence boundaries](docs/final-prototype.md#research-evidence),
[collection methodology](docs/workflow-comparison-collection.md) and
[analysis rules](docs/workflow-comparison-analysis.md). Private trial records
and database contents stay outside the repository.

## Demonstration record

- [Controller behaviour](docs/controller-design.md) was demonstrated at
  `3fb94ad` through rejection, healthy promotion and automatic rollback.
- The [refined UI](docs/prototype-frontend.md) and
  [observability stack](docs/prototype-observability.md) were checked at
  `dd3a6ab` with a static stable route. That setup cannot exercise route changes.
- [Modernization and delivery](docs/prototype-modernization.md) records the
  selected versions and preservation decisions. The
  [earlier CI/CD demo](docs/ci-cd-integration.md) is a separate milestone.
