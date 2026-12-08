# CI/CD integration and local demo

Pushes to `ci-cd-integration` run isolated Node.js 24 tests and validate the sample-app Docker build on GitHub-hosted Ubuntu. After validation, a separate job builds and checks the exit status of the labeled publication image before logging in to GHCR. It pushes that second build as `ghcr.io/imissh3r/health-aware-deployment:sha-<full-commit-sha>` and records the immutable registry reference in the run summary. The commit tag identifies the source revision, the digest identifies the published image, and Compose sets the candidate's runtime version to `2.0.0`.

This is continuous integration and continuous delivery with locally initiated deployment and automated health-aware release control. Effective Compose configuration is checked locally with synthetic inputs. Image publication, pulls, service startup and the release commands below require live execution.

## Prepare the isolated checkout

After the workflow succeeds, copy the full source SHA and the digest (including `sha256:`) from that run. Use a fresh Bash session on WSL with the local Docker Engine, the Compose version used for validation (v5.7.0), Node.js 24, `flock`, `curl` and `openssl`. Run the commands in order and stop on errors.

```bash
cd ~/projects/health-aware-workflow-comparison
PUBLISHED_COMMIT='<full commit SHA from Actions>'
DIGEST='sha256:<64 lowercase hex characters from the Actions summary>'
[[ "$PUBLISHED_COMMIT" =~ ^[0-9a-f]{40}$ && "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] &&
  git worktree add --detach ../health-aware-cicd-demo "$PUBLISHED_COMMIT" &&
  cd ../health-aware-cicd-demo
```

The following one-time setup creates an ignored, private environment file. The username and database name are demo-specific and the password is generated locally. Keep the file across restarts of the same demo database.

```bash
(
  set -e
  test "$(basename "$PWD")" = health-aware-cicd-demo
  umask 077
  set -o noclobber
  demo_password=$(openssl rand -hex 32)
  printf 'POSTGRES_USER=cicd_demo\nPOSTGRES_DB=cicd_demo\nPOSTGRES_PASSWORD=%s\nCANDIDATE_IMAGE_DIGEST=%s\n' \
    "$demo_password" "$DIGEST" > .env.cicd-demo
)
```

Set these exports in every demo shell, from the demo worktree root. They also apply to Compose subprocesses launched by the controller.

```bash
cd ~/projects/health-aware-cicd-demo
unset POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB CANDIDATE_IMAGE_DIGEST
unset COMPOSE_DISABLE_ENV_FILE
export COMPOSE_FILE="$PWD/compose.yaml:$PWD/compose.cicd-demo.yaml"
export COMPOSE_ENV_FILES="$PWD/.env.cicd-demo"
export COMPOSE_PROJECT_NAME=health-aware-cicd-demo
export COMPOSE_PROFILES=routing
export DEPLOYMENT_PROXY_URL=http://127.0.0.1:28080/api/work
```

## Validate, retrieve and start

On the first run, confirm no resources already use the demo project and neither port has a listener. The configuration command prints service images and keeps database credentials out of terminal output. Check that the candidate line matches the published digest. The stable application has a project-scoped build tag. PostgreSQL and Nginx use separate image variants from the experimental stack. The local daemon can share cached layers, and the missing-only startup policy preserves existing tags.

```bash
docker compose config --quiet
docker compose config --images
docker compose ls --all --filter name=health-aware-cicd-demo
docker volume ls --filter label=com.docker.compose.project=health-aware-cicd-demo
docker network ls --filter label=com.docker.compose.project=health-aware-cicd-demo
ss -ltn '( sport = :23000 or sport = :28080 )'
```

GHCR initially defaults to a private package even for a public source repository. For a local pull, the operator can use an existing authorized GHCR login or separately approve public package visibility. If publication reports a package permission error, check repository access on the package. The hosted workflow uses the built-in token. The Ubuntu runner build targets its native platform, so use a compatible Docker host (normally Linux amd64). [GitHub Container Registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

```bash
docker compose pull candidate &&
  docker compose build app &&
  node tools/controller/init-nginx-runtime.mjs &&
  docker compose up -d --no-build --pull missing --wait --wait-timeout 120 db app candidate nginx
```

The initializer seeds `runtime/nginx/conf.d/default.conf` before Nginx mounts that directory. Routing state, snapshots and `routing.lock` live under `deployments/` in the worktree. Compose creates its own default network and database volume. The candidate has no host port or build configuration. Stable remains running on its own service for rollback.

## Verify and release

Compare the running candidate's configured reference, local image ID and OCI revision with the pulled image and workflow run. Expect the direct candidate workload to return `2.0.0` and the Nginx workload to return `1.0.0`.

```bash
candidate_id=$(docker compose ps -q candidate)
candidate_ref=$(docker inspect --format '{{.Config.Image}}' "$candidate_id")
printf '%s\n' "$candidate_ref"
docker image inspect --format '{{json .RepoDigests}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$candidate_ref"
test "$(docker inspect --format '{{.Image}}' "$candidate_id")" = \
     "$(docker image inspect --format '{{.Id}}' "$candidate_ref")"
docker compose exec -T candidate printenv APP_VERSION
docker compose exec -T app node -e 'const r = await fetch("http://candidate:3000/api/work"); if (!r.ok) process.exit(1); console.log(await r.json())'
curl --noproxy '*' -fsS "$DEPLOYMENT_PROXY_URL"
```

Promotion runs the candidate health, readiness, and workload gate before switching Nginx. Proceed only after `PROMOTED`, and use the returned `deployment_id` to start the monitor.

```bash
node tools/controller/promote.mjs
curl --noproxy '*' -fsS "$DEPLOYMENT_PROXY_URL"  # expect 2.0.0
node tools/controller/monitor.mjs '<deployment_id>'
```

For optional rollback, leave the monitor running and repeat the environment exports in a second demo terminal. Activate the candidate's workload fault. Wait for the monitor to report `ROLLED_BACK` with successful verification, then confirm stable traffic and clear the fault.

```bash
docker compose exec -T candidate touch /tmp/health-aware-workload-fault
# After the monitor reports verified rollback:
curl --noproxy '*' -fsS "$DEPLOYMENT_PROXY_URL"  # expect 1.0.0
docker compose exec -T candidate rm -f /tmp/health-aware-workload-fault
```

Let any recovery finish before shutdown. If the monitor is still observing, stop it with Ctrl-C. From the demo shell, confirm the project and stop only its four services.

```bash
docker compose ps --all
docker compose stop nginx candidate app db
```
