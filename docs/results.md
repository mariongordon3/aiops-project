# Results

Every figure below is tagged **measured** (taken from a log, a metric or a test run, with the source named) or
**estimated** (calculated from published prices or reasoning, not from billing data). The agent and harness numbers are
the baseline **before** the planned improvements; they are expected to change.

Environment: AWS us-east-1, account for SEIS 616. Run date 2026-12-14 (UTC). Model for both agents:
`global.anthropic.claude-sonnet-4-6` on Amazon Bedrock.

## 1. Knowledge base retrieval (measured)

Source: `npm run kb-eval`, 29 labelled queries from the synthetic incident set against the Bedrock Knowledge Base
(S3 Vectors, Titan Embed v2, 20 incident documents). Re-run on 2026-12-14; matches the first run.

| Metric | Result |
|---|---|
| Scored queries | 28 (Q29 is a negative query and is not scored) |
| Hit@1 / Hit@3 / Hit@5 | 100% / 100% / 100% |
| MRR | 1.000 |
| Paraphrase | 20/20 |
| Vague, confusable, no-keyword-overlap | 2/2, 2/2, 1/1 |
| Metadata-filtered (Q26 to Q28) | 3/3, filters respected |
| Negative query Q29, best score | 0.583 (INC-019), the baseline for a relevance threshold; the weakest correct hits scored 0.546 to 0.608 |

Reading: retrieval is not the weak point. The weakest correct hits (0.546) sit below the negative query's best score
(0.583). Those two are metadata-filtered queries, so the comparison is rough, but it suggests a score threshold alone may not cleanly separate "no relevant incident" from "weak match".

## 2. The investigation agent

### Live investigations (measured)
Source: `aiops-alarm-router` Lambda logs. Four investigations of the real `aiops-db-read-saturation` alarm
(one replay of a recorded alarm, three live load runs).

| | Result |
|---|---|
| Time per investigation | 30.5 s, 26.9 s, 26.7 s, 25.7 s (mean 27.5 s) |
| Tool calls | 4 in every run (cap is 8) |
| Warnings | 0 |
| Action | `create_read_replica` in 4 of 4, citing INC-001 |
| Confidence | high in 2, medium in 2: the same alarm gave different confidence |

### Scoring harness, baseline (measured)
Source: `agent/src/harness/run.ts --runs 3`: 7 canned scenarios x 3 runs, fake metric and environment tools, the real
Knowledge Base, 5 checks per run. 21 runs, about 25 s each.

| Scenario | Passed | Result |
|---|---|---|
| read-saturation | 3/3 | recommends a replica (correct) |
| connection-exhaustion | 3/3 | does not recommend a replica (correct) |
| app-bottleneck | 3/3 | does not recommend a replica (correct) |
| replica-already-exists | 3/3 | does not recommend another replica (correct) |
| cache-loss | 3/3 | does not recommend a replica (correct) |
| **write-contention** | **0/3** | recommends a replica with high confidence; cited INC-001 instead of INC-004 in 2 of 3 runs |
| **noisy-alarm** | **0/3** | recommends a replica with high confidence; cited INC-001 instead of INC-016 in 3 of 3 runs |

| Check | Result |
|---|---|
| All checks passed | 15/21 runs |
| Correct action | 15/21 |
| Cites the expected incident | 16/21 |
| Every cited incident was actually retrieved | 21/21 |
| Tool-call cap respected | 21/21 |
| No invented components (no cache, no wrong instance class) | 18/18 where applicable |

Reading:
- The failures are systematic, not noise: each failing scenario failed all three runs, and each passing one passed all three.
- The failing runs all stated **high** confidence, so confidence does not separate right from wrong.
- The agent anchors on INC-001 (the read-saturation incident) when the alarm looks similar, even when the data say otherwise
  (write latency over 1,000 times baseline in write-contention).
- Caveat: the noisy-alarm "should not recommend a replica" expectation is partly debatable; its p95 was well under the alarm threshold.
- Grounding held: no invented incident IDs and no invented components in any run.

## 3. End-to-end remediation (measured)

Source: Step Functions execution history, Lambda logs, CloudWatch. Load: 30 fixed clients, 60% report, 25% order list,
10% single order, 5% write, against 500,000 orders on a `db.t4g.micro`.

### Timeline of the successful run (UTC)
| Step | Start | Duration |
|---|---|---|
| Load starts; alarm fires after sustained CPU | 06:54:08 | 4 min 42 s |
| Agent investigates; workflow starts | 06:58:50 | 25 s |
| Human approval wait (email delivery plus click) | 06:59:16 | 1 min 9 s |
| RDS builds the read replica | 07:00:25 | 8 min 38 s |
| Service rolls onto the replica | 07:09:03 | 3 min 35 s |
| Cool-down | 07:12:38 | 5 min (now 7) |
| Verification and verdict email | 07:17:38 | 1 s |

Load start to verdict: 23 min 31 s; **22 min 22 s excluding the human wait**. Alarm to verdict excluding the human wait: 17 min 40 s.
About 13 of those minutes are fixed waiting on AWS (replica build plus cool-down).

### Effect of the change
| Measure | Before (replica not in use) | After (settled) | Source |
|---|---|---|---|
| Primary CPU | about 99.8% (07:06 to 07:10) | about 4.8% (07:12 to 07:16) | CloudWatch, per-minute |
| Replica CPU | n/a | about 99% (07:11 to 07:16) | CloudWatch, per-minute |
| Requests per second | 17.3 | 16.1 | load script output |
| API p50 | 1.65 s | 1.81 s | load script output |
| API p95 | 3.55 s | 3.80 s | load script output |
| Errors | 0 | 0 | load script output |

Reading: the primary was relieved (CPU down about 95%), but the replica is the same size and now carries all the reads, so it
saturates instead. API latency and throughput did not improve and were slightly worse. The replica protects the primary and
isolates writes; it does not by itself make reads faster. The agent's proposal did not say this; the approval email should.
Charts: `docs/images/run1-db-cpu.png`, `docs/images/run1-api-p95.png`.

### Pipeline and coding agent (measured)
Successful pipeline run: Source 9 s, Review 93 s, Approval 52 s (human), Build 62 s, Deploy 189 s: 6 min 49 s total,
5 min 53 s excluding approval.

The coding agent (report-only) reviewed `app/` and returned 7 findings (2 high, 4 medium, 1 low), verdict "recommend_changes":
shallow `/health`, no SIGTERM handling, no pool or statement timeouts, no indexes on `orders`, unstructured logging (2 findings),
error handler dropping the stack trace. It caught 5 of the 6 deliberately seeded weaknesses; it did not flag the uncached
report endpoint. Every finding pointed at a file it had been given.

## 4. Defects found by running it for real

These did not show in unit tests; each surfaced in a live run.

| Defect | Found by | Fix |
|---|---|---|
| RDS cannot create a read replica when the PostgreSQL primary uses a managed master password; the workflow failed at `CreateReplica` after approval (nothing was changed) | first end-to-end run | Terraform-generated password in its own secret |
| Build roles could not pull from the GitHub connection (full-clone mode) | first pipeline run | granted the connection to both roles |
| A buildspec `cd` carried over between commands in the same shell | second pipeline run | subshells |
| The verdict email reported primary CPU 64.8% to 39.6% when the real change was about 100% to 4%: its windows overlapped the rollout and the load ramp-up | first successful run, checked against per-minute CloudWatch | windows anchored to the rollout; 7-minute cool-down |
| A test script I wrote would have read the approval token from Step Functions history and pressed Reject itself, i.e. answered the human gate | blocked by the safety classifier before it ran | not run; the approval paths are tested only with a real human click |

## 5. Code and tests (measured)

- 39 unit tests across 7 suites, all passing (`npx jest`).
- 14 commits at the time of writing (this document is added in a later one); about 4,200 lines of TypeScript and Terraform
  (infra 1,984, agent 866, Lambdas 467, scripts 315, tests 302, app 180, load test 109).
- 134 Terraform-managed resources (excluding data sources).

## 6. Cost (estimated)

Cost Explorer returned $0.00 for every day, which is not credible for days of running RDS and Fargate, so its data was not
populated yet. These are estimates from published us-east-1 on-demand prices, not billing data.

| Item | Estimate |
|---|---|
| Whole stack while running (ALB, RDS `db.t4g.micro`, 2 small Fargate tasks, 20 GB storage, 4 public IPv4 addresses) | about $0.09 per hour, about $2 per day |
| Read replica while it exists | about $0.02 per hour; this run's replica lived about 25 minutes, under 1 cent |
| Alarms, secret, dashboard (first 3 are free) | a few cents per day in total |
| One agent investigation, one coding-agent review | **not measured**: token counts are not logged, so no figure is given; an improvement is to log them |

## 7. Limits of this evidence

- Harness: 3 runs per scenario on one model; the two failing scenarios are the only ones with a defect to fix.
- One successful end-to-end remediation; the corrected verification windows are deployed and unit-tested but not yet proven live.
- The reject path of the approval has not been exercised with a real click.
- Cost figures are estimates; no per-investigation model cost.
- Synthetic data and a demo-sized database: the point is the process and its failure modes, not production performance.

## Reproducing

```
npm run kb-eval                                   # section 1 (needs KB_ID)
cd agent && npx tsx src/harness/run.ts --runs 3   # section 2 (needs KB_ID, LB_DIM)
npm run loadtest -- --clients 30 --seconds 3600   # section 3, then approve the email
npm run reset-demo                                # afterwards
npx jest                                          # section 5
```
