terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0" # S3 Vectors and Bedrock KB S3_VECTORS storage need a recent 6.x provider
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = { Project = "aiops" }
  }
}

data "aws_caller_identity" "current" {}
