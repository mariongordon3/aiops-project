############################################
# Phase 6: human approval and remediation
#   alarm-router -> Step Functions: ask by email -> (approve) -> create read replica -> wait until available
#   -> point orders-api at it (READ_DB_HOST) -> wait for the rollout -> cool down -> verify with metrics -> email result
# Build first: npm run build:lambda
############################################
data "archive_file" "remediation" {
  type        = "zip"
  source_dir  = "${path.module}/../build/lambda/remediation"
  output_path = "${path.module}/../build/lambda/remediation.zip"
}

locals {
  replica_id = "${aws_db_instance.primary.identifier}-replica"
  rds_arn    = "arn:aws:rds:${var.region}:${local.account_id}"
}

# ---- approval page (Function URL) ----
resource "aws_cloudwatch_log_group" "approval" {
  name              = "/aws/lambda/aiops-approval"
  retention_in_days = 14
}

resource "aws_iam_role" "approval" {
  name               = "aiops-approval"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "approval" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.approval.arn}:*"]
  }
  statement {
    actions   = ["states:SendTaskSuccess", "states:SendTaskFailure"]
    resources = ["*"] # these actions do not support resource-level permissions; the task token is the credential
  }
}

resource "aws_iam_role_policy" "approval" {
  name   = "approve"
  role   = aws_iam_role.approval.id
  policy = data.aws_iam_policy_document.approval.json
}

resource "aws_lambda_function" "approval" {
  function_name    = "aiops-approval"
  role             = aws_iam_role.approval.arn
  runtime          = "nodejs22.x"
  handler          = "approval.handler"
  filename         = data.archive_file.remediation.output_path
  source_code_hash = data.archive_file.remediation.output_base64sha256
  timeout          = 15
  depends_on       = [aws_cloudwatch_log_group.approval, aws_iam_role_policy.approval]
}

# Public URL: anyone holding a valid task token can answer, and a GET only shows a confirmation page.
resource "aws_lambda_function_url" "approval" {
  function_name      = aws_lambda_function.approval.function_name
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "approval_url" {
  statement_id           = "AllowPublicUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.approval.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "approval_url_invoke" {
  statement_id             = "AllowPublicUrlInvoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.approval.function_name
  principal                = "*"
  invoked_via_function_url = true
}

# ---- the workflow's steps ----
resource "aws_cloudwatch_log_group" "remediation_steps" {
  name              = "/aws/lambda/aiops-remediation-steps"
  retention_in_days = 14
}

resource "aws_iam_role" "remediation_steps" {
  name               = "aiops-remediation-steps"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "remediation_steps" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.remediation_steps.arn}:*"]
  }
  statement {
    actions   = ["rds:DescribeDBInstances"]
    resources = [aws_db_instance.primary.arn, "${local.rds_arn}:db:${local.replica_id}"]
  }
  # Only this database can be replicated, and only into the replica name this workflow owns.
  statement {
    actions = ["rds:CreateDBInstanceReadReplica", "rds:AddTagsToResource"]
    resources = [
      aws_db_instance.primary.arn,
      "${local.rds_arn}:db:${local.replica_id}",
      aws_db_subnet_group.main.arn,
      "${local.rds_arn}:pg:*",
      "${local.rds_arn}:og:*",
    ]
  }
  statement {
    actions   = ["ecs:DescribeServices", "ecs:UpdateService"]
    resources = [aws_ecs_service.app.id]
  }
  statement {
    actions   = ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"]
    resources = ["*"] # these actions do not support resource-level permissions
  }
  statement {
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.task_execution.arn, aws_iam_role.task.arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
  statement {
    actions   = ["cloudwatch:GetMetricData"]
    resources = ["*"]
  }
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.approvals.arn]
  }
}

resource "aws_iam_role_policy" "remediation_steps" {
  name   = "remediate"
  role   = aws_iam_role.remediation_steps.id
  policy = data.aws_iam_policy_document.remediation_steps.json
}

resource "aws_lambda_function" "remediation_steps" {
  function_name    = "aiops-remediation-steps"
  role             = aws_iam_role.remediation_steps.arn
  runtime          = "nodejs22.x"
  handler          = "steps.handler"
  filename         = data.archive_file.remediation.output_path
  source_code_hash = data.archive_file.remediation.output_base64sha256
  timeout          = 120
  memory_size      = 256

  environment {
    variables = {
      DB_ID         = aws_db_instance.primary.identifier
      ECS_CLUSTER   = aws_ecs_cluster.main.name
      ECS_SERVICE   = aws_ecs_service.app.name
      LB_DIM        = aws_lb.app.arn_suffix
      ALB_DNS       = aws_lb.app.dns_name
      SNS_TOPIC_ARN = aws_sns_topic.approvals.arn
      APPROVAL_URL  = aws_lambda_function_url.approval.function_url
    }
  }

  depends_on = [aws_cloudwatch_log_group.remediation_steps, aws_iam_role_policy.remediation_steps]
}

# ---- the state machine ----
locals {
  step_fn = aws_lambda_function.remediation_steps.arn

  lambda_retry = [{
    ErrorEquals     = ["Lambda.ServiceException", "Lambda.AWSLambdaException", "Lambda.SdkClientException", "Lambda.TooManyRequestsException"]
    IntervalSeconds = 2
    MaxAttempts     = 3
    BackoffRate     = 2
  }]
  to_failed = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "NotifyFailed" }]
}

resource "aws_sfn_state_machine" "remediation" {
  name     = "aiops-remediation"
  role_arn = aws_iam_role.remediation_workflow.arn

  definition = jsonencode({
    Comment        = "Human-approved remediation of a read-saturated database"
    StartAt        = "ChooseAction"
    TimeoutSeconds = 172800
    States = {
      ChooseAction = {
        Type    = "Choice"
        Choices = [{ Variable = "$.proposal.recommendation.action", StringEquals = "create_read_replica", Next = "Preflight" }]
        Default = "NotifyNoAction"
      }

      # Fail early, before a human is asked to approve something RDS cannot do.
      Preflight = {
        Type           = "Task"
        Resource       = "arn:aws:states:::lambda:invoke"
        Parameters     = { FunctionName = local.step_fn, Payload = { op = "preflight" } }
        ResultSelector = { "ok.$" = "$.Payload.ok", "summary.$" = "$.Payload.summary" }
        ResultPath     = "$.preflight"
        Retry          = local.lambda_retry
        Catch          = local.to_failed
        Next           = "PreflightOk"
      }
      PreflightOk = {
        Type    = "Choice"
        Choices = [{ Variable = "$.preflight.ok", BooleanEquals = true, Next = "RequestApproval" }]
        Default = "NotifyBlocked"
      }
      NotifyBlocked = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload = {
            op         = "notify"
            kind       = "blocked"
            "alarm.$"  = "$.alarm"
            "detail.$" = "States.Format('The agent recommended a read replica, but it cannot be created: {}. Nothing was changed and no approval was requested.', $.preflight.summary)"
          }
        }
        ResultPath = null
        Retry      = local.lambda_retry
        Next       = "FixBlocked"
      }
      FixBlocked = { Type = "Succeed" }

      NotifyNoAction = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload = {
            op         = "notify"
            kind       = "no_action"
            "alarm.$"  = "$.alarm"
            "detail.$" = "States.Format('The agent recommended: {}. {}', $.proposal.recommendation.action, $.proposal.recommendation.rationale)"
          }
        }
        ResultPath = null
        Retry      = local.lambda_retry
        Next       = "NoActionNeeded"
      }
      NoActionNeeded = { Type = "Succeed" }

      RequestApproval = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke.waitForTaskToken"
        Parameters = {
          FunctionName = local.step_fn
          Payload = {
            op           = "requestApproval"
            "token.$"    = "$$.Task.Token"
            "alarm.$"    = "$.alarm"
            "proposal.$" = "$.proposal"
          }
        }
        TimeoutSeconds = 86400
        ResultPath     = "$.approval"
        Retry          = local.lambda_retry
        Catch = [
          { ErrorEquals = ["Rejected"], ResultPath = "$.error", Next = "NotifyRejected" },
          { ErrorEquals = ["States.Timeout"], ResultPath = "$.error", Next = "NotifyExpired" },
          { ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "NotifyFailed" },
        ]
        Next = "CreateReplica"
      }

      NotifyRejected = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload      = { op = "notify", kind = "rejected", "alarm.$" = "$.alarm", detail = "A reviewer rejected the proposal. Nothing was changed." }
        }
        ResultPath = null
        Next       = "RejectedByHuman"
      }
      RejectedByHuman = { Type = "Succeed" }

      NotifyExpired = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload      = { op = "notify", kind = "expired", "alarm.$" = "$.alarm", detail = "Nobody answered within 24 hours. Nothing was changed." }
        }
        ResultPath = null
        Next       = "ApprovalExpired"
      }
      ApprovalExpired = { Type = "Succeed" }

      CreateReplica = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload      = { op = "createReplica" }
        }
        ResultSelector = { "replicaId.$" = "$.Payload.replicaId", "created.$" = "$.Payload.created" }
        ResultPath     = "$.replica"
        Retry          = local.lambda_retry
        Catch          = local.to_failed
        Next           = "WaitReplica"
      }
      WaitReplica = { Type = "Wait", Seconds = 30, Next = "ReplicaStatus" }
      ReplicaStatus = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload      = { op = "replicaStatus" }
        }
        ResultSelector = { "outcome.$" = "$.Payload.outcome", "status.$" = "$.Payload.status" }
        ResultPath     = "$.replicaState"
        Retry          = local.lambda_retry
        Catch          = local.to_failed
        Next           = "ReplicaReady"
      }
      ReplicaReady = {
        Type = "Choice"
        Choices = [
          { Variable = "$.replicaState.outcome", StringEquals = "ready", Next = "ApplyReadHost" },
          { Variable = "$.replicaState.outcome", StringEquals = "failed", Next = "ReplicaFailed" },
        ]
        Default = "WaitReplica"
      }
      ReplicaFailed = {
        Type = "Pass"
        Parameters = {
          "alarm.$" = "$.alarm"
          error     = { Error = "ReplicaFailed", "Cause.$" = "States.Format('replica status: {}', $.replicaState.status)" }
        }
        Next = "NotifyFailed"
      }

      ApplyReadHost = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload      = { op = "applyReadHost" }
        }
        ResultSelector = {
          "readHost.$"               = "$.Payload.readHost"
          "taskDefinition.$"         = "$.Payload.taskDefinition"
          "previousTaskDefinition.$" = "$.Payload.previousTaskDefinition"
          "changedAt.$"              = "$.Payload.changedAt"
        }
        ResultPath = "$.deploy"
        Retry      = local.lambda_retry
        Catch      = local.to_failed
        Next       = "WaitDeploy"
      }
      WaitDeploy = { Type = "Wait", Seconds = 30, Next = "ServiceStatus" }
      ServiceStatus = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload      = { op = "serviceStatus", "taskDefinition.$" = "$.deploy.taskDefinition" }
        }
        ResultSelector = { "outcome.$" = "$.Payload.outcome", "detail.$" = "$.Payload.detail", "observedAt.$" = "$.Payload.observedAt" }
        ResultPath     = "$.deployState"
        Retry          = local.lambda_retry
        Catch          = local.to_failed
        Next           = "DeployDone"
      }
      DeployDone = {
        Type = "Choice"
        Choices = [
          { Variable = "$.deployState.outcome", StringEquals = "stable", Next = "CoolDown" },
          { Variable = "$.deployState.outcome", StringEquals = "failed", Next = "RollBack" },
        ]
        Default = "WaitDeploy"
      }
      RollBack = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload      = { op = "rollback", "previousTaskDefinition.$" = "$.deploy.previousTaskDefinition" }
        }
        ResultPath = null
        Catch      = local.to_failed
        Next       = "DeployFailed"
      }
      DeployFailed = {
        Type = "Pass"
        Parameters = {
          "alarm.$" = "$.alarm"
          error     = { Error = "DeployFailed", "Cause.$" = "States.Format('rollout failed and was rolled back: {}', $.deployState.detail)" }
        }
        Next = "NotifyFailed"
      }

      CoolDown = { Type = "Wait", Seconds = 420, Next = "Verify" }
      Verify = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload = {
            op                         = "verify"
            "alarm.$"                  = "$.alarm"
            "taskDefinition.$"         = "$.deploy.taskDefinition"
            "previousTaskDefinition.$" = "$.deploy.previousTaskDefinition"
            "changedAt.$"              = "$.deploy.changedAt"
            "stableAt.$"               = "$.deployState.observedAt"
          }
        }
        ResultSelector = { "verdict.$" = "$.Payload.verdict", "reason.$" = "$.Payload.reason" }
        ResultPath     = "$.result"
        Retry          = local.lambda_retry
        Catch          = local.to_failed
        Next           = "Finished"
      }
      Finished = { Type = "Succeed" }

      NotifyFailed = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = local.step_fn
          Payload = {
            op         = "notify"
            kind       = "failed"
            "alarm.$"  = "$.alarm"
            "detail.$" = "States.Format('{}: {}', $.error.Error, $.error.Cause)"
          }
        }
        ResultPath = null
        Next       = "Failed"
      }
      Failed = { Type = "Fail", Error = "RemediationFailed", Cause = "See the notification email and the execution history" }
    }
  })
}

data "aws_iam_policy_document" "workflow_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "workflow" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.remediation_steps.arn, "${aws_lambda_function.remediation_steps.arn}:*"]
  }
}

resource "aws_iam_role" "remediation_workflow" {
  name               = "aiops-remediation-workflow"
  assume_role_policy = data.aws_iam_policy_document.workflow_trust.json
}

resource "aws_iam_role_policy" "remediation_workflow" {
  name   = "invoke-steps"
  role   = aws_iam_role.remediation_workflow.id
  policy = data.aws_iam_policy_document.workflow.json
}

output "remediation_state_machine_arn" {
  value = aws_sfn_state_machine.remediation.arn
}

output "approval_url" {
  value = aws_lambda_function_url.approval.function_url
}
