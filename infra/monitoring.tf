############################################
# Phase 4: monitoring and alert routing
#
# Alarms on the primary's CPU, the ALB's response time, write latency and connection
# count. A composite alarm fires only for the read-saturation pattern: CPU high AND
# responses slow AND writes still healthy. EventBridge routes the composite alarm
# (and the connections alarm) to the alarm-router Lambda, which Phase 5 turns into
# the AIOps agent trigger.
#
# RDS ReadLatency is deliberately not used: it measures disk reads, and this table
# fits in memory, so it stays ~1 ms even when the database is saturated.
############################################
locals {
  db_dimensions = { DBInstanceIdentifier = aws_db_instance.primary.identifier }
}

resource "aws_cloudwatch_metric_alarm" "db_cpu_high" {
  alarm_name          = "aiops-db-cpu-high"
  alarm_description   = "RDS CPU on the primary is at or above ${var.alarm_cpu_threshold}%"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = local.db_dimensions
  statistic           = "Average"
  period              = 60
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = var.alarm_cpu_threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "api_response_slow" {
  alarm_name          = "aiops-api-response-slow"
  alarm_description   = "ALB p95 target response time is at or above ${var.alarm_response_seconds}s"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  dimensions          = { LoadBalancer = aws_lb.app.arn_suffix }
  extended_statistic  = "p95"
  period              = 60
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = var.alarm_response_seconds
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching" # no traffic = no data = not a problem
}

resource "aws_cloudwatch_metric_alarm" "db_write_latency_high" {
  alarm_name          = "aiops-db-write-latency-high"
  alarm_description   = "RDS write latency is at or above ${var.alarm_write_latency_seconds}s (used to rule out a general database slowdown)"
  namespace           = "AWS/RDS"
  metric_name         = "WriteLatency"
  dimensions          = local.db_dimensions
  statistic           = "Average"
  period              = 60
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = var.alarm_write_latency_seconds
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "db_connections_high" {
  alarm_name          = "aiops-db-connections-high"
  alarm_description   = "RDS connection count is at or above ${var.alarm_connections_threshold}"
  namespace           = "AWS/RDS"
  metric_name         = "DatabaseConnections"
  dimensions          = local.db_dimensions
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = var.alarm_connections_threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_composite_alarm" "read_saturation" {
  alarm_name        = "aiops-db-read-saturation"
  alarm_description = "Primary DB CPU high and API responses slow while write latency is normal: read-heavy load saturating the primary"

  alarm_rule = join(" AND ", [
    "ALARM(\"${aws_cloudwatch_metric_alarm.db_cpu_high.alarm_name}\")",
    "ALARM(\"${aws_cloudwatch_metric_alarm.api_response_slow.alarm_name}\")",
    "NOT ALARM(\"${aws_cloudwatch_metric_alarm.db_write_latency_high.alarm_name}\")",
  ])
}

############################################
# alarm-router Lambda (build it first: npm run build:lambda)
############################################
data "archive_file" "alarm_router" {
  type        = "zip"
  source_dir  = "${path.module}/../build/lambda/alarm-router"
  output_path = "${path.module}/../build/lambda/alarm-router.zip"
}

resource "aws_cloudwatch_log_group" "alarm_router" {
  name              = "/aws/lambda/aiops-alarm-router"
  retention_in_days = 7
}

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "alarm_router" {
  name               = "aiops-alarm-router"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "alarm_router_logs" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.alarm_router.arn}:*"]
  }
}

data "aws_iam_policy_document" "alarm_router_invoke_agent" {
  statement {
    actions = ["bedrock-agentcore:InvokeAgentRuntime"]
    resources = [
      aws_bedrockagentcore_agent_runtime.investigator.agent_runtime_arn,
      "${aws_bedrockagentcore_agent_runtime.investigator.agent_runtime_arn}/runtime-endpoint/*",
    ]
  }
}

resource "aws_iam_role_policy" "alarm_router" {
  name   = "logs"
  role   = aws_iam_role.alarm_router.id
  policy = data.aws_iam_policy_document.alarm_router_logs.json
}

data "aws_iam_policy_document" "alarm_router_start_workflow" {
  statement {
    actions   = ["states:StartExecution"]
    resources = [aws_sfn_state_machine.remediation.arn]
  }
}

resource "aws_iam_role_policy" "alarm_router_start_workflow" {
  name   = "start-workflow"
  role   = aws_iam_role.alarm_router.id
  policy = data.aws_iam_policy_document.alarm_router_start_workflow.json
}

resource "aws_iam_role_policy" "alarm_router_invoke_agent" {
  name   = "invoke-agent"
  role   = aws_iam_role.alarm_router.id
  policy = data.aws_iam_policy_document.alarm_router_invoke_agent.json
}

# EventBridge invokes the Lambda asynchronously. An investigation is slow and costs model tokens,
# so do not retry automatically: a failure is logged and a human can re-run it.
resource "aws_lambda_function_event_invoke_config" "alarm_router" {
  function_name          = aws_lambda_function.alarm_router.function_name
  maximum_retry_attempts = 0
}

resource "aws_lambda_function" "alarm_router" {
  function_name    = "aiops-alarm-router"
  role             = aws_iam_role.alarm_router.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.alarm_router.output_path
  source_code_hash = data.archive_file.alarm_router.output_base64sha256
  timeout          = 180 # waits for the agent investigation (about 25 s, hard limit 120 s)

  environment {
    variables = {
      AGENT_RUNTIME_ARN = aws_bedrockagentcore_agent_runtime.investigator.agent_runtime_arn
      STATE_MACHINE_ARN = aws_sfn_state_machine.remediation.arn
    }
  }

  depends_on = [aws_cloudwatch_log_group.alarm_router, aws_iam_role_policy.alarm_router, aws_iam_role_policy.alarm_router_invoke_agent, aws_iam_role_policy.alarm_router_start_workflow]
}

############################################
# EventBridge: alarm enters ALARM -> alarm-router
############################################
resource "aws_cloudwatch_event_rule" "alarm_to_router" {
  name        = "aiops-alarm-to-router"
  description = "Route the read-saturation and connection alarms to the AIOps trigger"

  event_pattern = jsonencode({
    source      = ["aws.cloudwatch"]
    detail-type = ["CloudWatch Alarm State Change"]
    detail = {
      alarmName = [
        aws_cloudwatch_composite_alarm.read_saturation.alarm_name,
        aws_cloudwatch_metric_alarm.db_connections_high.alarm_name,
      ]
      state = { value = ["ALARM"] }
    }
  })
}

resource "aws_cloudwatch_event_target" "alarm_router" {
  rule = aws_cloudwatch_event_rule.alarm_to_router.name
  arn  = aws_lambda_function.alarm_router.arn
}

resource "aws_lambda_permission" "events_invoke_router" {
  statement_id  = "AllowEventBridgeInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.alarm_router.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.alarm_to_router.arn
}
