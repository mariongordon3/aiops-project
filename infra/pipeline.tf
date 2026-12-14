############################################
# Phase 3: delivery pipeline with an AI code review and a manual approval gate
#   Source (GitHub) -> Review (coding agent, report-only) -> Approve (email) -> Build image -> Deploy to ECS
# The GitHub connection is created PENDING: authorize it once in the console (Developer Tools -> Settings ->
# Connections) before the first run. The pipeline does not start on push, so the demo controls when it runs.
############################################
variable "github_repo_id" {
  description = "owner/name of the GitHub repo the pipeline builds"
  type        = string
  default     = "mariongordon3/aiops-project"
}

variable "approval_email" {
  description = "Email that receives the code review and the approval request. Empty means no subscription."
  type        = string
  default     = ""
}

resource "aws_codeconnections_connection" "github" {
  name          = "aiops-github"
  provider_type = "GitHub"
}

resource "aws_sns_topic" "approvals" {
  name = "aiops-pipeline-approvals"
}

resource "aws_sns_topic_subscription" "approver" {
  count     = var.approval_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.approvals.arn
  protocol  = "email"
  endpoint  = var.approval_email
}

resource "aws_s3_bucket" "pipeline" {
  bucket        = "aiops-pipeline-artifacts-${local.account_id}-${var.region}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "pipeline" {
  bucket                  = aws_s3_bucket.pipeline.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "pipeline" {
  bucket = aws_s3_bucket.pipeline.id
  rule {
    id     = "expire-artifacts"
    status = "Enabled"
    filter {}
    expiration {
      days = 14
    }
  }
}

# ---- the coding agent's CodeBuild project ----
resource "aws_cloudwatch_log_group" "review" {
  name              = "/aiops/codebuild-code-review"
  retention_in_days = 7
}

data "aws_iam_policy_document" "review_access" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.review.arn}:*"]
  }
  statement {
    actions   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = ["arn:aws:bedrock:*::foundation-model/*", "arn:aws:bedrock:${var.region}:${local.account_id}:inference-profile/*"]
  }
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.approvals.arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.pipeline.arn, "${aws_s3_bucket.pipeline.arn}/*"]
  }
}

# CODEBUILD_CLONE_REF makes CodeBuild itself clone through the connection.
data "aws_iam_policy_document" "connection_pull" {
  statement {
    actions   = ["codeconnections:GetConnectionToken", "codeconnections:GetConnection", "codeconnections:UseConnection", "codestar-connections:GetConnectionToken", "codestar-connections:GetConnection", "codestar-connections:UseConnection"]
    resources = [aws_codeconnections_connection.github.arn]
  }
}

resource "aws_iam_role_policy" "review_connection" {
  name   = "github-connection"
  role   = aws_iam_role.review.id
  policy = data.aws_iam_policy_document.connection_pull.json
}

resource "aws_iam_role_policy" "codebuild_connection" {
  name   = "github-connection"
  role   = aws_iam_role.codebuild.id
  policy = data.aws_iam_policy_document.connection_pull.json
}

resource "aws_iam_role" "review" {
  name               = "aiops-codebuild-review"
  assume_role_policy = data.aws_iam_policy_document.codebuild_trust.json
}

resource "aws_iam_role_policy" "review" {
  name   = "review"
  role   = aws_iam_role.review.id
  policy = data.aws_iam_policy_document.review_access.json
}

resource "aws_codebuild_project" "review" {
  name         = "aiops-code-review"
  description  = "Coding agent: reviews app/ before approval (report-only)"
  service_role = aws_iam_role.review.arn

  source {
    type      = "CODEPIPELINE"
    buildspec = "buildspec.review.yml"
  }

  environment {
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"
    type         = "LINUX_CONTAINER"

    environment_variable {
      name  = "SNS_TOPIC_ARN"
      value = aws_sns_topic.approvals.arn
    }
    environment_variable {
      name  = "MODEL_ID"
      value = var.agent_model_id
    }
  }

  artifacts {
    type = "CODEPIPELINE"
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.review.name
    }
  }

  depends_on = [aws_iam_role_policy.review]
}

# ---- the image build inside the pipeline (same role and buildspec as the standalone project) ----
data "aws_iam_policy_document" "codebuild_pipeline" {
  statement {
    actions   = ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.pipeline.arn, "${aws_s3_bucket.pipeline.arn}/*"]
  }
}

resource "aws_iam_role_policy" "codebuild_pipeline" {
  name   = "pipeline-artifacts"
  role   = aws_iam_role.codebuild.id
  policy = data.aws_iam_policy_document.codebuild_pipeline.json
}

resource "aws_codebuild_project" "pipeline_build" {
  name         = "aiops-pipeline-build"
  description  = "Pipeline stage: build the orders-api image, push it to ECR"
  service_role = aws_iam_role.codebuild.arn

  source {
    type      = "CODEPIPELINE"
    buildspec = "buildspec.yml"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/amazonlinux-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = true

    environment_variable {
      name  = "ECR_REPO_URL"
      value = aws_ecr_repository.app.repository_url
    }
  }

  artifacts {
    type = "CODEPIPELINE"
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.build.name
    }
  }

  depends_on = [aws_iam_role_policy.codebuild, aws_iam_role_policy.codebuild_pipeline]
}

# ---- the pipeline ----
data "aws_iam_policy_document" "pipeline_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["codepipeline.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "pipeline_access" {
  statement {
    actions   = ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:GetBucketVersioning", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.pipeline.arn, "${aws_s3_bucket.pipeline.arn}/*"]
  }
  statement {
    actions   = ["codeconnections:UseConnection", "codestar-connections:UseConnection"]
    resources = [aws_codeconnections_connection.github.arn]
  }
  statement {
    actions   = ["codebuild:StartBuild", "codebuild:BatchGetBuilds"]
    resources = [aws_codebuild_project.review.arn, aws_codebuild_project.pipeline_build.arn]
  }
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.approvals.arn]
  }
  statement {
    actions = [
      "ecs:DescribeServices", "ecs:DescribeTaskDefinition", "ecs:DescribeTasks", "ecs:ListTasks",
      "ecs:RegisterTaskDefinition", "ecs:UpdateService", "ecs:TagResource",
    ]
    resources = ["*"]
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
}

resource "aws_iam_role" "pipeline" {
  name               = "aiops-pipeline"
  assume_role_policy = data.aws_iam_policy_document.pipeline_trust.json
}

resource "aws_iam_role_policy" "pipeline" {
  name   = "pipeline"
  role   = aws_iam_role.pipeline.id
  policy = data.aws_iam_policy_document.pipeline_access.json
}

resource "aws_codepipeline" "app" {
  name          = "aiops-app"
  role_arn      = aws_iam_role.pipeline.arn
  pipeline_type = "V2"

  artifact_store {
    type     = "S3"
    location = aws_s3_bucket.pipeline.bucket
  }

  stage {
    name = "Source"
    action {
      name             = "GitHub"
      category         = "Source"
      owner            = "AWS"
      provider         = "CodeStarSourceConnection"
      version          = "1"
      output_artifacts = ["source"]
      configuration = {
        ConnectionArn        = aws_codeconnections_connection.github.arn
        FullRepositoryId     = var.github_repo_id
        BranchName           = "main"
        OutputArtifactFormat = "CODEBUILD_CLONE_REF" # full git clone so the reviewer can diff
        DetectChanges        = "true"                # needed for the V2 push trigger below to register
      }
    }
  }

  stage {
    name = "Review"
    action {
      name             = "CodingAgent"
      category         = "Build"
      owner            = "AWS"
      provider         = "CodeBuild"
      version          = "1"
      input_artifacts  = ["source"]
      output_artifacts = ["review"]
      configuration = {
        ProjectName = aws_codebuild_project.review.name
      }
    }
  }

  stage {
    name = "Approval"
    action {
      name     = "HumanApproval"
      category = "Approval"
      owner    = "AWS"
      provider = "Manual"
      version  = "1"
      configuration = {
        NotificationArn = aws_sns_topic.approvals.arn
        CustomData      = "Read the AI code review (sent to this topic by the Review stage), then approve to build and deploy or reject to stop."
      }
    }
  }

  stage {
    name = "Build"
    action {
      name             = "BuildImage"
      category         = "Build"
      owner            = "AWS"
      provider         = "CodeBuild"
      version          = "1"
      input_artifacts  = ["source"]
      output_artifacts = ["built"]
      configuration = {
        ProjectName = aws_codebuild_project.pipeline_build.name
      }
    }
  }

  stage {
    name = "Deploy"
    action {
      name            = "RollOutToEcs"
      category        = "Deploy"
      owner           = "AWS"
      provider        = "ECS"
      version         = "1"
      input_artifacts = ["built"]
      configuration = {
        ClusterName = aws_ecs_cluster.main.name
        ServiceName = aws_ecs_service.app.name
        FileName    = "imagedefinitions.json"
      }
    }
  }

  # Start a run when main changes in the files that make up the deployed app. Docs, Terraform and
  # agent changes do not start one, so they cannot trigger a model review or an approval email.
  # The manual approval stage still gates every deploy.
  trigger {
    provider_type = "CodeStarSourceConnection"
    git_configuration {
      source_action_name = "GitHub"
      push {
        branches {
          includes = ["main"]
        }
        file_paths {
          includes = ["app/**", "buildspec.yml", "buildspec.review.yml"]
        }
      }
    }
  }
}

output "pipeline_name" {
  value = aws_codepipeline.app.name
}

output "github_connection_arn" {
  value = aws_codeconnections_connection.github.arn
}
