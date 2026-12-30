output "arns" {
  description = "Map of logical name to secret ARN."
  value       = { for k, s in aws_secretsmanager_secret.this : k => s.arn }
}

output "read_policy_json" {
  description = "IAM policy document granting read access to these secrets and decrypt on their key."
  value       = data.aws_iam_policy_document.read.json
}

output "events_statements" {
  description = "IAM statements for the api and worker task roles: the calls of the in-house events adapter on its own secrets, and their key through Secrets Manager only. Empty when events_secret_arn is null (T-2186)."
  value       = local.events_statements
}
