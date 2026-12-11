# Stratum CI executor

Stratum's first-party CI executor ([#415](https://github.com/stratum-eng/stratum/issues/415),
[ADR 012](../docs/adr/012-ci-executor-runtime.md)): a Cloudflare Worker that
runs each job from a project's `.stratum/ci.yaml` in a fresh
[Cloudflare Container](https://developers.cloudflare.com/containers/) and
reports every step back to Stratum as a check run.

It is a **separate Worker from Stratum on purpose**. It runs code from changes
nobody has reviewed yet, so it is deployed with nothing a CI job can reach: no
D1, no KV, no Artifacts binding, and no binding back to Stratum. It holds one
shared secret, one R2 bucket for logs, and its own Durable Object classes.

It also runs **deploy pipelines** ([#416](https://github.com/stratum-eng/stratum/issues/416)):
the `deploy:` section of a project's `.stratum/ci.yaml`, for a commit that has
merged. Those run under a separate profile — their own Durable Object class
(`DeployRunner`), container application and image — and are the only jobs that
can use the deploy credentials this Worker may hold. A credential is a Wrangler
secret named `DEPLOY_CRED_*`, mapped to a project and environment by the
`DEPLOY_TARGETS` variable, and it is attached to a request for one exact host
by an intercept handler, outside the container. A job never holds it, and
Stratum's database never does. An executor with no `DEPLOY_TARGETS` holds none
and refuses every deploy job.

It also runs **agent reviews** (SI-105): an advisory review of a promoted
change by Codex CLI reading the whole repository. Those run under a third
profile, with their own Durable Object class (`ReviewRunner`), container
application and image (`container/Dockerfile.review`). A review job's only
network is the operator's AI Gateway route (`REVIEW_GATEWAY_URL`): the
intercept for it attaches `REVIEW_GATEWAY_TOKEN` outside the container,
refuses any other host, path or model, and counts every call's tokens, read
from the provider's own answer, against the review's budget in the job's
Durable Object. An executor without `REVIEW_GATEWAY_URL` refuses every review
job.

- **Agent reviews** (the policy block, the operator settings):
  [docs/user-guide/code-review.md#the-agent-reviewer-advisory](../docs/user-guide/code-review.md#the-agent-reviewer-advisory)
- **Using it** (the `.stratum/ci.yaml` format, what a job can and cannot do):
  [docs/user-guide/ci.md](../docs/user-guide/ci.md)
- **Deploying it** (every command, secret and binding, in order):
  [docs/user-guide/ci.md#self-hosting-deploy-the-executor](../docs/user-guide/ci.md#self-hosting-deploy-the-executor)
- **Deploy pipelines** (the `deploy:` format, `DEPLOY_TARGETS`, how a
  credential is scoped): [docs/user-guide/deployments.md#deploy-pipelines](../docs/user-guide/deployments.md#deploy-pipelines)

Licensed AGPL-3.0-or-later, like the Stratum server it is part of (see
[LICENSING.md](../LICENSING.md)).

## Layout

| Path | What it is |
|---|---|
| `src/index.ts` | The Worker: `POST /jobs`, `GET /logs/:checkRunId`, `GET /health` |
| `src/signature.ts` | HMAC-SHA256 sign and constant-time verify |
| `src/config.ts` | The operator's limits, and `DEPLOY_TARGETS`: which projects and environments may deploy, with which secrets |
| `src/dispatch.ts` | Validation of a CI or deploy dispatch against this deployment's limits and targets |
| `src/admission.ts`, `src/coordinator.ts` | The concurrency cap and bounded queues (deploy jobs take a freed slot first): pure rules, and the one Durable Object that applies them |
| `src/job.ts`, `src/job-object.ts` | One job's state machine for every profile, and the Durable Object classes (`JobRunner` for CI, `DeployRunner` for deploys, `ReviewRunner` for agent reviews, which also holds a review's token meter) that own a container |
| `src/egress.ts` | The intercept handlers: everything a container can reach, the one place a deploy credential is attached, and the review jobs' metered model route |
| `src/logs.ts`, `src/report.ts` | Serving logs to Stratum; reporting steps and deployments to Stratum |
| `container/` | The job images: `Dockerfile` (CI), `Dockerfile.deploy` and `Dockerfile.review`, the in-container supervisor (`agent.mjs`), the checkout script (`prepare.sh`), and the reviewer (`review.sh`, `repo-notes.mjs`) |

## Working on it

```bash
npm install
npm run typecheck
npm test
npm run lint
```

The suite needs `git` and `bash` on the PATH: `tests/container.test.ts` runs
the real `agent.mjs` and `prepare.sh` against a fixture repository.

To run it locally you need Docker running:

```bash
echo 'CI_EXECUTOR_SECRET=<32+ characters>' > .dev.vars
npx wrangler dev --var STRATUM_ORIGIN:http://localhost:8787
```

Wrangler is pinned to an exact version. The `durable_object` Containers
scheduling policy this Worker depends on is in public beta; upgrade Wrangler
deliberately, and re-run a job under `wrangler dev` when you do.

## What is not tested here

The unit suite runs the job state machine against a fake `ctx.container`
written from Cloudflare's documented API (`tests/helpers/fake-container.ts`),
and the intercept handlers against requests built in the test. That proves the
logic, not the platform. Not covered by any automated test:

- a real container started by a deployed executor, and its limits;
- HTTPS interception as Cloudflare performs it (the trust store, DNS for
  intercepted hosts, the `Host`-versus-SNI behaviour the handlers defend
  against);
- a fetch from a real Artifacts repository through the proxy;
- a deploy job end to end: Wrangler talking to the Cloudflare API through the
  credential intercept, `wrangler d1 migrations apply`, `wrangler rollback`,
  and which hosts besides `api.cloudflare.com` those need allowed;
- R2 and Durable Object behaviour under load, eviction or deploy;
- a review job end to end: the real Codex binary (`tests/review-container.test.ts`
  runs `review.sh` against a stand-in), its TLS through the interception CA
  (it is pointed at the system store with `SSL_CERT_FILE` and
  `CODEX_CA_CERTIFICATE`), Codex's `read-only` sandbox inside a Cloudflare
  container (`REVIEW_CODEX_SANDBOX` relaxes it if the platform refuses it),
  AI Gateway's streamed answers through the metering intercept, and the
  review image build itself.
