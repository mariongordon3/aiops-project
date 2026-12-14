############################################
# Security groups: internet -> ALB -> tasks -> RDS
############################################
resource "aws_security_group" "alb" {
  name        = "aiops-alb-sg"
  description = "HTTP from the internet to the ALB"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "HTTP from anywhere"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "app" {
  name        = "aiops-app-sg"
  description = "orders-api tasks: port 3000 from the ALB only"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "App port from the ALB"
    from_port       = 3000
    to_port         = 3000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "db" {
  name        = "aiops-db-sg"
  description = "PostgreSQL from the app tasks only"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "PostgreSQL from the app tasks"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }
}

############################################
# RDS PostgreSQL. RDS cannot create a read replica from an instance that uses a managed master password
# (manage_master_user_password), and the Phase 6 remediation needs a replica, so Terraform generates the
# password and stores it in its own Secrets Manager secret. The password is in the (git-ignored) local state.
############################################
resource "random_password" "db" {
  length  = 32
  special = true
  # RDS forbids / @ " and spaces in the master password.
  override_special = "_-."
}

resource "aws_secretsmanager_secret" "db" {
  name                    = "aiops/orders-db-credentials"
  recovery_window_in_days = 0 # demo: delete immediately on destroy so the name can be reused
}

resource "aws_secretsmanager_secret_version" "db" {
  secret_id     = aws_secretsmanager_secret.db.id
  secret_string = jsonencode({ username = aws_db_instance.primary.username, password = random_password.db.result })
}

resource "aws_db_subnet_group" "main" {
  name       = "aiops-db-subnets"
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_instance" "primary" {
  identifier        = "aiops-orders-db"
  engine            = "postgres"
  engine_version    = "16"
  instance_class    = var.db_instance_class
  allocated_storage = 20
  storage_type      = "gp3"

  db_name  = var.db_name
  username = "orders_admin"
  password = random_password.db.result

  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.db.id]
  publicly_accessible    = false
  multi_az               = false

  # Must be >= 1: RDS cannot create a read replica from a source with backups disabled.
  # The Phase 6 remediation depends on this.
  backup_retention_period = 1

  skip_final_snapshot = true # demo database
  apply_immediately   = true
}

############################################
# Container registry, logs, ECS cluster
############################################
resource "aws_ecr_repository" "app" {
  name         = "orders-api"
  force_delete = true # demo: allow terraform destroy with images present
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/aiops/orders-api"
  retention_in_days = 7
}

resource "aws_ecs_cluster" "main" {
  name = "aiops-cluster"
}

############################################
# IAM: execution role (pull image, write logs, read DB secret) and task role (app itself)
############################################
data "aws_iam_policy_document" "ecs_tasks_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "task_execution" {
  name               = "aiops-task-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

resource "aws_iam_role_policy_attachment" "task_execution" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "read_db_secret" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.db.arn]
  }
}

resource "aws_iam_role_policy" "task_execution_secret" {
  name   = "read-db-secret"
  role   = aws_iam_role.task_execution.id
  policy = data.aws_iam_policy_document.read_db_secret.json
}

# The app needs no AWS API access, so the task role has no permissions.
resource "aws_iam_role" "task" {
  name               = "aiops-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

############################################
# ALB
############################################
resource "aws_lb" "app" {
  name               = "aiops-alb"
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.public[*].id
}

resource "aws_lb_target_group" "app" {
  name        = "aiops-app-tg"
  port        = 3000
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id

  deregistration_delay = 30

  health_check {
    path                = "/health"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 15
    timeout             = 5
    matcher             = "200"
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.app.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app.arn
  }
}

############################################
# ECS Fargate service
############################################
resource "aws_ecs_task_definition" "app" {
  family                   = "orders-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name         = "orders-api"
    image        = "${aws_ecr_repository.app.repository_url}:${var.app_image_tag}"
    essential    = true
    portMappings = [{ containerPort = 3000, protocol = "tcp" }]

    environment = [
      { name = "PORT", value = "3000" },
      { name = "DB_HOST", value = aws_db_instance.primary.address },
      { name = "DB_PORT", value = "5432" },
      { name = "DB_NAME", value = var.db_name },
      { name = "POOL_MAX", value = "10" },
      # READ_DB_HOST is deliberately unset: reads go to the primary until the Phase 6
      # remediation adds a read replica and sets it.
    ]

    secrets = [
      { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.db.arn}:username::" },
      { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db.arn}:password::" },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "orders-api"
      }
    }
  }])
}

resource "aws_ecs_service" "app" {
  name            = "orders-api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.app.arn
  desired_count   = var.app_desired_count
  launch_type     = "FARGATE"

  # The first start seeds the database, which can take a minute or two.
  health_check_grace_period_seconds = 180

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app.arn
    container_name   = "orders-api"
    container_port   = 3000
  }

  # The pipeline's deploy stage registers new task definition revisions; do not let Terraform revert them.
  lifecycle {
    ignore_changes = [task_definition]
  }

  depends_on = [aws_lb_listener.http]
}
