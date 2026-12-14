############################################
# Phase 5: the AIOps agent on AgentCore Runtime (direct code deployment, NODE_22)
# Build the package first: (cd agent && npm run build) -> build/agent
############################################
variable "agent_model_id" {
  description = "Bedrock model (inference profile) the agent reasons with. Must be enabled for the account."
  type        = string
  default     = "global.anthropic.claude-sonnet-4-6"
}

data "archive_file" "agent" {
  type        = "zip"
  source_dir  = "${path.module}/../build/agent"
  output_path = "${path.module}/../build/agent.zip"
}

resource "aws_s3_bucket" "agent_code" {
  bucket        = "aiops-agent-code-${local.account_id}-${var.region}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "agent_code" {
  bucket                  = aws_s3_bucket.agent_code.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# The key includes the zip's hash, so a code change gives the runtime a new object to point at.
resource "aws_s3_object" "agent" {
  bucket      = aws_s3_bucket.agent_code.id
  key         = "agent/aiops-agent-${data.archive_file.agent.output_md5}.zip"
  source      = data.archive_file.agent.output_path
  source_hash = data.archive_file.agent.output_md5
}

data "aws_iam_policy_document" "agent_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock-agentcore.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

data "aws_iam_policy_document" "agent_access" {
  # The model: an inference profile routes to the foundation model in several regions.
  statement {
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = [
      "arn:aws:bedrock:*::foundation-model/*",
      "arn:aws:bedrock:${var.region}:${local.account_id}:inference-profile/*",
    ]
  }
  statement {
    actions   = ["bedrock:Retrieve"]
    resources = [aws_bedrockagent_knowledge_base.incidents.arn]
  }
  # Read-only investigation of the environment.
  statement {
    actions   = ["cloudwatch:GetMetricData"]
    resources = ["*"]
  }
  statement {
    actions   = ["rds:DescribeDBInstances"]
    resources = [aws_db_instance.primary.arn]
  }
  statement {
    actions   = ["ecs:DescribeServices"]
    resources = [aws_ecs_service.app.id]
  }
  statement {
    actions   = ["ecs:DescribeTaskDefinition"]
    resources = ["*"] # this action does not support resource-level permissions
  }
  statement {
    actions = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = [
      "arn:aws:logs:${var.region}:${local.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*",
      "arn:aws:logs:${var.region}:${local.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*",
    ]
  }
  statement {
    actions = [
      "bedrock-agentcore:GetWorkloadAccessToken",
      "bedrock-agentcore:GetWorkloadAccessTokenForJWT",
      "bedrock-agentcore:GetWorkloadAccessTokenForUserId",
    ]
    resources = [
      "arn:aws:bedrock-agentcore:${var.region}:${local.account_id}:workload-identity-directory/default",
      "arn:aws:bedrock-agentcore:${var.region}:${local.account_id}:workload-identity-directory/default/workload-identity/*",
    ]
  }
}

resource "aws_iam_role" "agent" {
  name               = "aiops-agent-runtime"
  assume_role_policy = data.aws_iam_policy_document.agent_trust.json
}

resource "aws_iam_role_policy" "agent" {
  name   = "investigate"
  role   = aws_iam_role.agent.id
  policy = data.aws_iam_policy_document.agent_access.json
}

resource "aws_bedrockagentcore_agent_runtime" "investigator" {
  agent_runtime_name = "aiops_investigator" # letters, digits and underscores only
  description        = "Investigates CloudWatch alarms and proposes remediation"
  role_arn           = aws_iam_role.agent.arn

  agent_runtime_artifact {
    code_configuration {
      runtime     = "NODE_22"
      entry_point = ["app.js"]
      code {
        s3 {
          bucket = aws_s3_bucket.agent_code.id
          prefix = aws_s3_object.agent.key
        }
      }
    }
  }

  network_configuration {
    network_mode = "PUBLIC"
  }

  protocol_configuration {
    server_protocol = "HTTP"
  }

  environment_variables = {
    KB_ID       = aws_bedrockagent_knowledge_base.incidents.id
    DB_ID       = aws_db_instance.primary.identifier
    LB_DIM      = aws_lb.app.arn_suffix
    ECS_CLUSTER = aws_ecs_cluster.main.name
    ECS_SERVICE = aws_ecs_service.app.name
    MODEL_ID    = var.agent_model_id
  }

  depends_on = [aws_iam_role_policy.agent]
}
