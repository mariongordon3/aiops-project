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
