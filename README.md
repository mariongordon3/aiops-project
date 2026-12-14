# AIOps on AWS

Phase 0 (scaffold), Phase 1 (app + infra) and Phase 2 (incident knowledge base). Plan: see the project proposal.

## Layout
- `app/` orders-api (TypeScript, Express, `pg`), built into a container.
- `infra/` Terraform: `knowledge.tf` (Bedrock KB + S3 Vectors), `network.tf`, `app.tf` (RDS, ECR, ECS Fargate, ALB).
- `scripts/` incident export, KB ingestion and retrieval eval. `data/` synthetic incidents and eval queries.

## Deploy order (Phase 1)
The ECS service needs an image in ECR before its tasks can start.
```
cd infra
terraform apply -target=aws_ecr_repository.app          # 1. create the registry only
ECR=$(terraform output -raw ecr_repository_url)
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin ${ECR%%/*}
docker build --platform linux/amd64 -t $ECR:latest ../app && docker push $ECR:latest   # 2. push the image
terraform apply                                          # 3. everything else
curl http://$(terraform output -raw alb_dns_name)/health
```
Run `terraform destroy` when you are done: the ALB and RDS cost money while they exist.

## Endpoints
`GET /health`, `GET /config`, `GET /orders?customer_id=N`, `GET /orders/:id`, `POST /orders`,
`GET /reports/top-customers?days=N` (deliberately heavy read).

## Deliberate weaknesses (for the Phase 3 coding agent to find)
- `orders` has no index on `customer_id` or `created_at`, so reads are sequential scans.
- `/health` is shallow: it does not check the database.
- Logging is plain `console.log` strings: no request logging, no structure, no latency.
- No graceful shutdown on SIGTERM and no `statement_timeout` on queries.
- No caching of the report endpoint.
The app already splits reads (`readPool`) from writes (`writePool`), controlled by `READ_DB_HOST`.

## Phase 4: monitoring and alert routing
`infra/monitoring.tf`: alarms on RDS CPU, ALB p95 response time, RDS write latency and connection count, plus a
composite alarm `aiops-db-read-saturation` = CPU high AND responses slow AND NOT write latency high.
EventBridge routes that alarm (and the connections alarm) entering ALARM to the `aiops-alarm-router` Lambda
(`lambda/alarm-router.ts`), which currently logs the event; Phase 5 makes it start the agent.
`RDS ReadLatency` is not used: it measures disk reads and stays ~1 ms because the table fits in memory.
Build the Lambda before `terraform apply`: `npm run build:lambda`.
Test it: `BASE_URL=http://<alb-dns> caffeinate -i -s npm run loadtest -- --clients 30 --seconds 300`.
The alarms need 2 consecutive minutes over threshold, so the load has to be sustained (don't let the laptop sleep).

## Phase 5: the AIOps agent
`agent/` is a Strands (TypeScript) agent deployed to **AgentCore Runtime** as a `NODE_22` code package (`infra/agent.tf`).
`npm run build` in `agent/` bundles it to `build/agent` (the zip Terraform uploads); `bedrock-agentcore` and `zod` stay
outside the bundle because the runtime loads `@fastify/*` plugins dynamically.
Flow: alarm -> EventBridge -> `aiops-alarm-router` Lambda -> `InvokeAgentRuntime` -> structured proposal (logged).
The agent reads the environment, compares metrics to a baseline, searches the incident knowledge base, and must return a
Zod-validated proposal; tool calls are capped at 8 and cited incident IDs are verified against what was retrieved.
Run it locally: `cd agent && KB_ID=... LB_DIM=app/aiops-alb/... npx tsx src/run-local.ts`.

### Scoring harness
`cd agent && KB_ID=... npx tsx src/harness/run.ts --runs 3` replays 7 canned scenarios (read saturation, connection
exhaustion, write contention, app bottleneck, replica already exists, cache loss, noisy alarm) with fake metrics/environment
tools and the real knowledge base, and grades action, cited incident, citation verification, tool cap and invented components.
First result on Claude Sonnet 4.6: 5/7. It recommended a replica with high confidence for write contention and for a
noisy alarm, so the model alone must not be trusted to gate the remediation.

### Known issues to improve
- Over-recommends `create_read_replica` and is overconfident when write latency is elevated or the alarm premise is false.
- No deterministic precondition check between the proposal and Phase 6 remediation yet.
- The alarm takes ~5 minutes of sustained load to fire (2 evaluation minutes plus metric lag).

## Phase 3: delivery pipeline and coding agent
`infra/pipeline.tf`: CodePipeline `aiops-app` = Source (GitHub via CodeConnections) -> Review (coding agent) ->
Manual approval (SNS email) -> Build image (CodeBuild) -> Deploy (ECS rolling update). It runs on demand, not on push.
The coding agent (`agent/src/review/`, run by `buildspec.review.yml`) reviews `app/` against a checklist with Bedrock and
emails a findings report before the approval request. It is report-only. Verified locally: it finds the seeded weaknesses
(shallow health check, no pool/statement timeouts, no SIGTERM handling, no indexes, unstructured logs).
One-time setup: authorize the `aiops-github` connection in the AWS console (Developer Tools -> Settings -> Connections),
and set `approval_email` so the review and approval mails arrive. The ECS service ignores task-definition changes
in Terraform because the pipeline registers new revisions.

## Phase 6: human approval and remediation
`infra/remediation.tf` + `lambda/remediation/`. After the agent's proposal, `aiops-alarm-router` starts the Step Functions
workflow `aiops-remediation`: email the proposal with Approve/Reject links -> wait for a human (up to 24 h) -> create the
read replica `aiops-orders-db-replica` -> wait until available -> register a task definition with `READ_DB_HOST` and roll
the `orders-api` service -> wait for a stable rollout (rolls back if it fails) -> cool down 5 min -> compare metrics before and
after and email the verdict (improved / partial / not improved / inconclusive).
- The links open a confirmation page; only the POST from its button records the decision (mail scanners fetch GET links).
  The Function URL is public, and the Step Functions task token in the link is the credential.
- Only `create_read_replica` proposals are routed to approval; anything else just sends an informational email.
- The replica is created by the workflow, not Terraform. Before `terraform destroy`, delete it:
  `aws rds delete-db-instance --db-instance-identifier aiops-orders-db-replica --skip-final-snapshot`.
- RDS cannot replicate a PostgreSQL instance that uses a managed master password (`manage_master_user_password`).
  The first real run of this workflow failed on that at CreateReplica (nothing was changed). The database now uses a
  Terraform-generated password stored in its own secret (`aiops/orders-db-credentials`); the password is in the local state.
- A replica the same size as the primary relieves the primary but does not by itself speed up reads, so the verdict
  reports primary CPU, replica CPU and API p95 separately.

## Resetting the demo
`npm run reset-demo -- --dry-run` shows the plan; `npm run reset-demo` runs it: roll the service back to read from the
primary, then delete the remediation replica (only if it carries the `aiops-remediation` tag), stop any workflow still waiting
for approval, and check that no alarm is firing and `/config` reports `readReplicaInUse: false`.
Run it after every demo run and before a full `terraform destroy`.

## Phase 7: the dashboard
`infra/dashboard.tf` creates the CloudWatch dashboard `aiops-demo` (URL in `terraform output dashboard_url`): alarm
states, primary and replica CPU, API p95, request rate, app-tier CPU, write latency and connections. Replica lines appear
only while the replica exists.

First real run (2026-12-14, 06:54-07:17 UTC): the primary sat at about 99% CPU until the replica took over reads at 07:11
(primary about 4%, replica about 99%), while API p95 stayed at about 3.5 s: the primary was relieved, reads were not faster.
See `docs/images/`.
