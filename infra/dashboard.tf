############################################
# Phase 7: one dashboard for the before/after story.
# The replica panels are empty until the remediation workflow creates the replica (and again after the reset).
############################################
locals {
  dash_lb      = aws_lb.app.arn_suffix
  dash_primary = aws_db_instance.primary.identifier

  alarm_names = [
    aws_cloudwatch_composite_alarm.read_saturation.alarm_name,
    aws_cloudwatch_metric_alarm.db_cpu_high.alarm_name,
    aws_cloudwatch_metric_alarm.api_response_slow.alarm_name,
    aws_cloudwatch_metric_alarm.db_write_latency_high.alarm_name,
    aws_cloudwatch_metric_alarm.db_connections_high.alarm_name,
  ]
}

resource "aws_cloudwatch_dashboard" "demo" {
  dashboard_name = "aiops-demo"

  dashboard_body = jsonencode({
    start          = "-PT1H"
    periodOverride = "auto"
    widgets = [
      {
        type = "text", x = 0, y = 0, width = 24, height = 3
        properties = {
          markdown = "## AIOps demo: read saturation on the orders database\nRead top to bottom. **CPU** shows the primary saturating, then the read replica taking over after approval. **API response time** shows what users feel. A replica of the same size relieves the primary but does not by itself make reads faster: expect the replica to run hot and p95 to stay about the same. **Write latency** and **connections** show writes and the pool. Replica lines appear only while the replica exists."
        }
      },
      {
        type       = "alarm", x = 0, y = 3, width = 24, height = 3
        properties = { title = "Alarms", alarms = [for n in local.alarm_names : "arn:aws:cloudwatch:${var.region}:${local.account_id}:alarm:${n}"] }
      },
      {
        type = "metric", x = 0, y = 6, width = 12, height = 6
        properties = {
          title       = "Database CPU (%)", region = var.region, view = "timeSeries", stat = "Average", period = 60
          yAxis       = { left = { min = 0, max = 100 } }
          annotations = { horizontal = [{ label = "alarm threshold", value = var.alarm_cpu_threshold, color = "#d62728" }] }
          metrics = [
            ["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", local.dash_primary, { label = "primary" }],
            ["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", local.replica_id, { label = "replica" }],
          ]
        }
      },
      {
        type = "metric", x = 12, y = 6, width = 12, height = 6
        properties = {
          title       = "API response time, p95 (seconds)", region = var.region, view = "timeSeries", stat = "p95", period = 60
          annotations = { horizontal = [{ label = "alarm threshold", value = var.alarm_response_seconds, color = "#d62728" }] }
          metrics     = [["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", local.dash_lb, { label = "p95" }]]
        }
      },
      {
        type = "metric", x = 0, y = 12, width = 12, height = 6
        properties = {
          title   = "Requests per minute", region = var.region, view = "timeSeries", stat = "Sum", period = 60
          metrics = [["AWS/ApplicationELB", "RequestCount", "LoadBalancer", local.dash_lb, { label = "requests" }]]
        }
      },
      {
        type = "metric", x = 12, y = 12, width = 12, height = 6
        properties = {
          title   = "App tier CPU (%): the app is not the bottleneck", region = var.region, view = "timeSeries", stat = "Average", period = 60
          yAxis   = { left = { min = 0, max = 100 } }
          metrics = [["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.app.name, { label = "orders-api" }]]
        }
      },
      {
        type = "metric", x = 0, y = 18, width = 12, height = 6
        properties = {
          title       = "Write latency (seconds)", region = var.region, view = "timeSeries", stat = "Average", period = 60
          annotations = { horizontal = [{ label = "alarm threshold", value = var.alarm_write_latency_seconds, color = "#d62728" }] }
          metrics     = [["AWS/RDS", "WriteLatency", "DBInstanceIdentifier", local.dash_primary, { label = "primary" }]]
        }
      },
      {
        type = "metric", x = 12, y = 18, width = 12, height = 6
        properties = {
          title       = "Database connections", region = var.region, view = "timeSeries", stat = "Average", period = 60
          annotations = { horizontal = [{ label = "alarm threshold", value = var.alarm_connections_threshold, color = "#d62728" }] }
          metrics = [
            ["AWS/RDS", "DatabaseConnections", "DBInstanceIdentifier", local.dash_primary, { label = "primary" }],
            ["AWS/RDS", "DatabaseConnections", "DBInstanceIdentifier", local.replica_id, { label = "replica" }],
          ]
        }
      },
    ]
  })
}

output "dashboard_url" {
  value = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards:name=aiops-demo"
}
