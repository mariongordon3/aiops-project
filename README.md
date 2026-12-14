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
