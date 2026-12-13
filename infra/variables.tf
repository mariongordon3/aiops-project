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
