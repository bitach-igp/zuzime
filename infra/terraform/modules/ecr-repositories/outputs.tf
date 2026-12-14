output "release_repository_arns" {
  description = "App to release repository ARN."
  value       = { for app, r in aws_ecr_repository.release : app => r.arn }
}

output "release_repository_urls" {
  description = "App to release repository URL."
  value       = { for app, r in aws_ecr_repository.release : app => r.repository_url }
}

output "release_repository_names" {
  description = "Release repository names, <release_prefix>/<app>."
  value       = sort(values(local.release_repository_names))
}

output "preview_repository_arns" {
  description = "App to preview repository ARN."
  value       = { for app, r in aws_ecr_repository.preview : app => r.arn }
}

output "preview_repository_urls" {
  description = "App to preview repository URL."
  value       = { for app, r in aws_ecr_repository.preview : app => r.repository_url }
}

output "standing_repository_arns" {
  description = "T-1534: app to standing-preview repository ARN."
  value       = { for app, r in aws_ecr_repository.standing : app => r.arn }
}

output "standing_repository_urls" {
  description = "T-1534: app to standing-preview repository URL."
  value       = { for app, r in aws_ecr_repository.standing : app => r.repository_url }
}

# T-1319: each set's rendered policy as structure (Sid, effect, actions, conditions), so a root can compare two instances' policies
# without reading JSON (and a test can, where the JSON is mocked).
output "repository_policy_statements" {
  description = "Set (release, preview, standing) to its policy's statements: sid, effect, sorted actions, principals and conditions."
  value = { for set, d in data.aws_iam_policy_document.repository : set => [
    for s in d.statement : {
      sid        = s.sid
      effect     = s.effect
      actions    = sort(tolist(s.actions))
      principals = sort(flatten([for p in s.principals : [for i in p.identifiers : "${p.type}:${i}"]]))
      conditions = [for c in s.condition : { test = c.test, variable = c.variable, values = sort(tolist(c.values)) }]
    }
  ] }
}
