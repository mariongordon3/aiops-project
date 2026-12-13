############################################
# Incident docs (S3) -> Bedrock Knowledge Base backed by S3 Vectors
# Run `npm run export-incidents` first: it generates build/incidents/.
############################################
locals {
  account_id      = data.aws_caller_identity.current.account_id
  embed_model_arn = "arn:aws:bedrock:${var.region}::foundation-model/${var.embedding_model_id}"
  incident_files  = fileset(var.incident_docs_dir, "*")
}

resource "aws_s3_bucket" "incident_docs" {
  bucket        = "aiops-incident-docs-${local.account_id}-${var.region}"
  force_destroy = true # demo bucket: terraform destroy removes it even with objects
}

resource "aws_s3_bucket_public_access_block" "incident_docs" {
  bucket                  = aws_s3_bucket.incident_docs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# .md docs and their .md.metadata.json sidecars (Bedrock reads the sidecar for metadata filters).
resource "aws_s3_object" "incident" {
  for_each     = local.incident_files
  bucket       = aws_s3_bucket.incident_docs.id
  key          = "incidents/${each.value}"
  source       = "${var.incident_docs_dir}/${each.value}"
  etag         = filemd5("${var.incident_docs_dir}/${each.value}")
  content_type = endswith(each.value, ".json") ? "application/json" : "text/markdown"
}

resource "aws_s3vectors_vector_bucket" "kb" {
  vector_bucket_name = "aiops-kb-vectors-${local.account_id}-${var.region}"
  force_destroy      = true
}

resource "aws_s3vectors_index" "kb" {
  index_name         = "incidents"
  vector_bucket_name = aws_s3vectors_vector_bucket.kb.vector_bucket_name
  data_type          = "float32"
  dimension          = var.embedding_dimensions
  distance_metric    = "cosine"

  # Bedrock stores the chunk text under this key; it is too large to be filterable.
  metadata_configuration {
    non_filterable_metadata_keys = ["AMAZON_BEDROCK_TEXT"]
  }
}

data "aws_iam_policy_document" "kb_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

data "aws_iam_policy_document" "kb_access" {
  statement {
    actions   = ["bedrock:InvokeModel"]
    resources = [local.embed_model_arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:ListBucket"]
    resources = [aws_s3_bucket.incident_docs.arn, "${aws_s3_bucket.incident_docs.arn}/*"]
  }
  statement {
    actions = [
      "s3vectors:GetIndex", "s3vectors:QueryVectors", "s3vectors:PutVectors",
      "s3vectors:GetVectors", "s3vectors:DeleteVectors", "s3vectors:ListVectors",
    ]
    resources = [aws_s3vectors_index.kb.index_arn]
  }
}

resource "aws_iam_role" "kb" {
  name               = "aiops-kb-role"
  assume_role_policy = data.aws_iam_policy_document.kb_trust.json
}

resource "aws_iam_role_policy" "kb" {
  name   = "kb-access"
  role   = aws_iam_role.kb.id
  policy = data.aws_iam_policy_document.kb_access.json
}

resource "aws_bedrockagent_knowledge_base" "incidents" {
  name        = "aiops-incident-kb"
  description = "Historical incident reports and troubleshooting guidance for the AIOps agent"
  role_arn    = aws_iam_role.kb.arn

  knowledge_base_configuration {
    type = "VECTOR"
    vector_knowledge_base_configuration {
      embedding_model_arn = local.embed_model_arn
      embedding_model_configuration {
        bedrock_embedding_model_configuration {
          dimensions          = var.embedding_dimensions
          embedding_data_type = "FLOAT32"
        }
      }
    }
  }

  storage_configuration {
    type = "S3_VECTORS"
    s3_vectors_configuration {
      index_arn = aws_s3vectors_index.kb.index_arn
    }
  }

  depends_on = [aws_iam_role_policy.kb]
}

resource "aws_bedrockagent_data_source" "incidents" {
  name                 = "incident-docs"
  knowledge_base_id    = aws_bedrockagent_knowledge_base.incidents.id
  data_deletion_policy = "DELETE"

  data_source_configuration {
    type = "S3"
    s3_configuration {
      bucket_arn         = aws_s3_bucket.incident_docs.arn
      inclusion_prefixes = ["incidents/"]
    }
  }

  # One incident = one chunk, so retrieval results map 1:1 to incident IDs.
  vector_ingestion_configuration {
    chunking_configuration {
      chunking_strategy = "NONE"
    }
  }

  depends_on = [aws_s3_object.incident]
}
