output "knowledge_base_id" {
  value = aws_bedrockagent_knowledge_base.incidents.id
}

output "data_source_id" {
  value = aws_bedrockagent_data_source.incidents.data_source_id
}

output "incident_docs_bucket" {
  value = aws_s3_bucket.incident_docs.bucket
}

output "alb_dns_name" {
  value = aws_lb.app.dns_name
}

output "ecr_repository_url" {
  value = aws_ecr_repository.app.repository_url
}

output "db_endpoint" {
  value = aws_db_instance.primary.address
}

output "db_instance_id" {
  value = aws_db_instance.primary.identifier
}

output "db_secret_arn" {
  value = aws_db_instance.primary.master_user_secret[0].secret_arn
}

output "codebuild_project" {
  value = aws_codebuild_project.app_image.name
}

output "alarm_router_function" {
  value = aws_lambda_function.alarm_router.function_name
}

output "composite_alarm" {
  value = aws_cloudwatch_composite_alarm.read_saturation.alarm_name
}

output "agent_runtime_arn" {
  value = aws_bedrockagentcore_agent_runtime.investigator.agent_runtime_arn
}
