variable "region" {
  description = "AWS region. Must offer Bedrock, S3 Vectors and AgentCore."
  type        = string
  default     = "us-east-1"
}

variable "embedding_model_id" {
  description = "Bedrock embedding model for the knowledge base"
  type        = string
  default     = "amazon.titan-embed-text-v2:0"
}

variable "embedding_dimensions" {
  description = "Embedding vector size; must match the S3 Vectors index"
  type        = number
  default     = 1024
}

variable "incident_docs_dir" {
  description = "Directory of exported incident docs (run `npm run export-incidents` first)"
  type        = string
  default     = "../build/incidents"
}

############################################
# Phase 1: app and database
############################################
variable "db_instance_class" {
  description = "RDS instance class. Small on purpose, so read-heavy load saturates the CPU in the demo."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_name" {
  type    = string
  default = "orders"
}

variable "app_image_tag" {
  description = "Tag of the orders-api image in ECR"
  type        = string
  default     = "latest"
}

variable "app_desired_count" {
  description = "Number of Fargate tasks. Use 0 on the first apply, before an image has been pushed to ECR."
  type        = number
  default     = 2
}

variable "github_repo_url" {
  description = "Public GitHub repo that CodeBuild clones to build the app image"
  type        = string
  default     = "https://github.com/mariongordon3/aiops-project.git"
}

############################################
# Phase 4: alarm thresholds
############################################
variable "alarm_cpu_threshold" {
  description = "RDS CPU percent that counts as saturated (the load test sustains ~99%, idle is ~4%)"
  type        = number
  default     = 80
}

variable "alarm_response_seconds" {
  description = "ALB p95 target response time in seconds that counts as slow (idle ~0.3s, under load 2-4s)"
  type        = number
  default     = 1
}

variable "alarm_write_latency_seconds" {
  description = "RDS write latency in seconds above which writes are no longer 'normal' (observed under load: under 0.01s)"
  type        = number
  default     = 0.05
}

variable "alarm_connections_threshold" {
  description = "RDS connection count that signals connection exhaustion (the app holds ~20 normally)"
  type        = number
  default     = 80
}
