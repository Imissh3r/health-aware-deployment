# Historical CI/CD integration and local demo

This document records the `ci-cd-integration` milestone at `813206f`.
For the authenticated final application use the
[prototype delivery procedure](final-prototype.md#delivery-and-branch-roles).

## Earlier delivery model

The [historical workflow](../.github/workflows/ci-cd.yaml) runs on pushes
to `ci-cd-integration`. It runs selected Node.js 24 tests and a sample
application Docker build. After validation, a separate job builds a second
image with OCI source and revision labels. For a push to that exact branch
in `Imissh3r/health-aware-deployment`, it uses the GitHub token to publish
`ghcr.io/imissh3r/health-aware-deployment:sha-<full-commit-sha>` and records
the immutable digest. A new push to that historical branch can still publish.

The later prototype workflow adds a database-backed smoke test and passes
the tested image to the publication job. It requires trusted manual dispatch
on protected `prototype-integration`. Neither workflow deploys to the local
host or runs automatically on a push to `main`.

## Historical environment

The isolated demo used a detached checkout of the published commit,
[compose.yaml](../compose.yaml) followed by
[compose.cicd-demo.yaml](../compose.cicd-demo.yaml), the `routing` profile
and project `health-aware-cicd-demo`. Its ignored `.env.cicd-demo` held the
PostgreSQL settings and `CANDIDATE_IMAGE_DIGEST`. Its app and Nginx ports
were 23000 and 28080 on loopback, with `DEPLOYMENT_PROXY_URL` set to
`http://127.0.0.1:28080/api/work`.

The four services were PostgreSQL, a locally built stable application,
a digest-pinned candidate and Nginx. The host initialized the runtime
directory, compared the pulled candidate with the workflow identity,
verified stable routing and used the [controller](controller-design.md)
for release and monitoring. This environment predates the integrated
observability stack and refined UI.

Retain its checkout, private environment, snapshots, local tags and data.
Use a dedicated environment for future demonstrations. Registry access
depends on package visibility and permissions. See the
[GitHub Container Registry guide](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
