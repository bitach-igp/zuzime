# ECR repositories (T-0075): release repositories <release_prefix>/<app>, pull-request preview repositories <preview_prefix>/<app>
# and (T-1534) the standing preview's repositories <standing_prefix>/<app>, each pushable only by the roles it names. Not yet called by any root (T-0086 wires it into envs/shared).
#
# A repository policy, not only the roles' identity policies, decides who can push: an explicit Deny also stops a later, broader
# identity grant. Every repository's policy has
#   PushOnlyByNamedRoles  Deny, principal *, of push, image delete and tag-mutability change, unless aws:PrincipalArn is one of the
#                         set's pusher roles (release: var.release_pusher_role_arns; preview: var.preview_pusher_role_arns; standing: var.standing_pusher_role_arns). The roles
#                         are named in a condition, not a Principal element, so a role need not exist when the policy is created.
#   NoPolicyChangeByZuzRoles  Deny, principal *, of policy, lifecycle and mutability changes and of repository deletion, to every
#                         principal whose ARN is ArnLike var.denied_admin_principal_pattern (in club-shared role/zuz-*: every CI role,
#                         the release role included, and any zuz-* role added later), so no such role can weaken or remove the push
#                         Deny or the retention.
#   Pull                  Allow of image pull to the roots of the set's pull accounts (release: staging and prod; preview: staging
#                         only, so prod can never pull a preview image; standing: the same accounts and patterns as preview), narrowed by ArnLike aws:PrincipalArn to the set's pull
#                         principal patterns (the ECS task execution roles and the prod pipeline's verify role, named by T-0086), so
#                         no other role in those accounts can pull even if its identity policy allows ecr:BatchGetImage.
#   Describe              Release repositories only (T-1282): Allow of ecr:DescribeImages alone to the roots of the accounts that
#                         var.release_describe_principal_patterns name, narrowed by ArnLike aws:PrincipalArn to exactly those patterns
#                         (in envs/shared the prod pipeline's verify role, whose Verify checks that every release image exists). A
#                         separate statement, not an action added to Pull, so the ECS execution roles keep only what pulling needs.
#                         Each pattern must be a release pull pattern and none a preview pull pattern, and none may hold a wildcard.
#
# RULE: the identity that applies the root calling this module (an administrator user or role, or a future apply role) must NEVER be
# named zuz-* (more exactly: must never match var.denied_admin_principal_pattern), or it locks itself out of the repositories it
# manages and only the account root could repair them. The admin Deny is a pattern, not a blanket deny of all but one principal, for
# that reason. A precondition enforces the rule at plan time: the caller's issuing role ARN (aws_iam_session_context of
# aws_caller_identity, the role ARN with its path, as aws:PrincipalArn carries it) must not match the pattern. Account administrators
# and the break-glass role can still change a repository policy (out of scope).
#
# Registry-level actions (replication configuration, pull-through cache rules, the registry policy) are outside any repository policy:
# no zuz-* role may ever be granted them (T-0086), since a replication or pull-through rule could feed images in around the push Deny.
#
# Replica (T-1319): envs/shared calls this module a second time in the replica region, for the release repositories alone (preview_apps = []),
# so replication never creates a repository without these policies. Replication writes as the registry's replication service-linked
# role, which is no pusher, so var.replication_principal_arns is excepted from the push Deny for ecr:ReplicateImage alone (a separate
# statement, ReplicateOnlyByNamedRoles; every other push action stays denied to it). The source instance passes none and keeps one push Deny.
#
# Standing set (T-1534): the standing preview (preview-app.yml, T-1482) runs the image tagged standing-<sha>, and skips its push when
# that tag already exists (a rerun of the commit). ECR's IAM has no image-tag condition (its keys are resource and request tags, not the
# tag of the image pushed), so neither an identity nor a repository policy can deny "push standing-*" to the pull-request role. The
# standing images therefore have repositories of their own, whose push Deny excepts var.standing_pusher_role_arns (zuz-github-preview-app)
# alone, and zuz-github-ci, which every pull-request job holds, is no pusher there: nobody else can pre-plant a standing-<sha> tag.
#
# Tags: preview.yml tags previews pr-<n>-<head sha>, unique per commit, so previews stay IMMUTABLE like releases; a rerun of the same
# commit must skip a push whose tag already exists rather than re-push it (T-0086).
#
# Retention: preview repositories expire pr- tagged images 14 days after push, every other tagged image 14 days after push (so a
# standing- tag planted there ages out) and untagged images after 1 day. Standing repositories keep the newest 5 standing- images by count
# and expire untagged images after 1 day. Release repositories
# have NO lifecycle policy: every released image is kept, because its digest record (T-0087) is never deleted and a rollback to it
# must still find the image (T-0088); an untagged-expiry rule would also delete the SBOM referrers release.yml attaches.

data "aws_partition" "current" {}

data "aws_caller_identity" "current" {}

# The IAM role (with its path) behind the caller's session; for a caller that is not an assumed role, the caller's own ARN.
data "aws_iam_session_context" "current" {
  arn = data.aws_caller_identity.current.arn
}

locals {
  partition = data.aws_partition.current.partition

  release_repository_names  = { for app in var.release_apps : app => "${var.release_prefix}/${app}" }
  preview_repository_names  = { for app in var.preview_apps : app => "${var.preview_prefix}/${app}" }
  standing_repository_names = { for app in var.standing_apps : app => "${var.standing_prefix}/${app}" }

  push_actions = [
    "ecr:PutImage",
    "ecr:InitiateLayerUpload",
    "ecr:UploadLayerPart",
    "ecr:CompleteLayerUpload",
    "ecr:BatchDeleteImage",
    "ecr:PutImageTagMutability",
    "ecr:BatchImportUpstreamImage",
    "ecr:ReplicateImage",
  ]

  admin_actions = [
    "ecr:SetRepositoryPolicy",
    "ecr:DeleteRepositoryPolicy",
    "ecr:DeleteRepository",
    "ecr:PutLifecyclePolicy",
    "ecr:DeleteLifecyclePolicy",
    "ecr:PutImageTagMutability",
    "ecr:PutImageScanningConfiguration",
  ]

  pull_actions = [
    "ecr:BatchGetImage",
    "ecr:GetDownloadUrlForLayer",
    "ecr:BatchCheckLayerAvailability",
  ]

  # What the prod pipeline's Verify calls (aws ecr describe-images by tag and by digest), and nothing more (T-1282).
  describe_actions = ["ecr:DescribeImages"]

  # The ArnLike pattern as one anchored regex: each `*` matches within one ARN component ([^:]*), everything else is literal.
  denied_admin_regex = format("^%s$", join("[^:]*", [
    for part in split("*", var.denied_admin_principal_pattern) : replace(part, "/([\\\\.+?()|\\[\\]{}^$])/", "\\$1")
  ]))

  # A pusher outside the pattern could change its own repository's policy, so every pusher must match it.
  release_pushers_outside_pattern  = [for arn in var.release_pusher_role_arns : arn if !can(regex(local.denied_admin_regex, arn))]
  preview_pushers_outside_pattern  = [for arn in var.preview_pusher_role_arns : arn if !can(regex(local.denied_admin_regex, arn))]
  standing_pushers_outside_pattern = [for arn in var.standing_pusher_role_arns : arn if !can(regex(local.denied_admin_regex, arn))]

  # The identity planning this module, as the ARN aws:PrincipalArn would carry: the issuing role ARN, path included.
  caller_principal_arn          = data.aws_iam_session_context.current.issuer_arn
  caller_matches_denied_pattern = can(regex(local.denied_admin_regex, local.caller_principal_arn))

  sets = {
    release = {
      pushers        = var.release_pusher_role_arns
      replicators    = var.replication_principal_arns
      pull_principal = [for id in var.release_pull_account_ids : "arn:${local.partition}:iam::${id}:root"]
      pull_patterns  = var.release_pull_principal_patterns
      # Only the accounts the describe patterns name (prod in envs/shared), not every pull account.
      describe_principal = distinct([for p in var.release_describe_principal_patterns : "arn:${local.partition}:iam::${split(":", p)[4]}:root"])
      describe_patterns  = var.release_describe_principal_patterns
    }
    preview = {
      pushers        = var.preview_pusher_role_arns
      replicators    = []
      pull_principal = [for id in var.preview_pull_account_ids : "arn:${local.partition}:iam::${id}:root"]
      pull_patterns  = var.preview_pull_principal_patterns
      # Previews are never described from another account.
      describe_principal = []
      describe_patterns  = []
    }
    # T-1534: pulled by the same preview execution roles in staging (the standing services are zuz-preview-app-*), pushed by its own roles.
    standing = {
      pushers            = var.standing_pusher_role_arns
      replicators        = []
      pull_principal     = [for id in var.preview_pull_account_ids : "arn:${local.partition}:iam::${id}:root"]
      pull_patterns      = var.preview_pull_principal_patterns
      describe_principal = []
      describe_patterns  = []
    }
  }

  preview_lifecycle_policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Expire pull-request preview images 14 days after push"
        selection    = { tagStatus = "tagged", tagPrefixList = ["pr-"], countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
        action       = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Expire untagged preview images after 1 day"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 1 }
        action       = { type = "expire" }
      },
      # T-1534: every other tagged image (the standing- images are in their own repositories now, so a standing- tag here is not the standing
      # preview's) goes 14 days after push too. A tagStatus "any" rule must have the highest rulePriority number; the untagged rule above
      # takes untagged images first.
      {
        rulePriority = 3
        description  = "Expire every other preview image 14 days after push"
        selection    = { tagStatus = "any", countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
        action       = { type = "expire" }
      },
    ]
  })

  # T-1534: the newest 5 standing- images stay by count (the running image must stay pullable through a quiet fortnight: a task restart
  # pulls it again), and nothing in these repositories expires a tagged image by age.
  standing_lifecycle_policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep the newest 5 standing preview images"
        selection    = { tagStatus = "tagged", tagPrefixList = ["standing-"], countType = "imageCountMoreThan", countNumber = 5 }
        action       = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Expire untagged standing preview images after 1 day"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 1 }
        action       = { type = "expire" }
      },
    ]
  })
}

resource "aws_ecr_repository" "release" {
  for_each = local.release_repository_names

  name                 = each.value
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false
  tags                 = var.tags

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.kms_key_arn
  }

  lifecycle {
    # Releases are kept forever (see the header); a plan that would destroy a release repository fails.
    prevent_destroy = true

    precondition {
      condition     = length(local.release_pushers_outside_pattern) == 0
      error_message = "Every release pusher must match denied_admin_principal_pattern, or it could change its own repository's policy: ${join(", ", local.release_pushers_outside_pattern)}"
    }
  }
}

resource "aws_ecr_repository" "preview" {
  for_each = local.preview_repository_names

  name                 = each.value
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false
  tags                 = var.tags

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.kms_key_arn
  }

  lifecycle {
    precondition {
      condition     = length(local.preview_pushers_outside_pattern) == 0
      error_message = "Every preview pusher must match denied_admin_principal_pattern, or it could change its own repository's policy: ${join(", ", local.preview_pushers_outside_pattern)}"
    }
  }
}

resource "aws_ecr_repository" "standing" {
  for_each = local.standing_repository_names

  name                 = each.value
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false
  tags                 = var.tags

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.kms_key_arn
  }

  lifecycle {
    precondition {
      condition     = length(local.standing_pushers_outside_pattern) == 0
      error_message = "Every standing pusher must match denied_admin_principal_pattern, or it could change its own repository's policy: ${join(", ", local.standing_pushers_outside_pattern)}"
    }
  }
}

# One policy document per set: every repository of a set has the same policy.
data "aws_iam_policy_document" "repository" {
  for_each = local.sets

  statement {
    sid    = "PushOnlyByNamedRoles"
    effect = "Deny"
    # T-1319: with replicators, ecr:ReplicateImage moves to its own statement below; without, this is the single statement it always was.
    actions = length(each.value.replicators) > 0 ? [for a in local.push_actions : a if a != "ecr:ReplicateImage"] : local.push_actions
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = each.value.pushers
    }
  }

  # T-1319: the replica's registry replicates into it as the replication service-linked role, which is no pusher; it may do that and
  # nothing else (PutImage and the rest stay denied to it by the statement above).
  dynamic "statement" {
    for_each = length(each.value.replicators) > 0 ? [1] : []
    content {
      sid     = "ReplicateOnlyByNamedRoles"
      effect  = "Deny"
      actions = ["ecr:ReplicateImage"]
      principals {
        type        = "*"
        identifiers = ["*"]
      }
      condition {
        test     = "ArnNotEquals"
        variable = "aws:PrincipalArn"
        values   = concat(each.value.pushers, each.value.replicators)
      }
    }
  }

  statement {
    sid     = "NoPolicyChangeByZuzRoles"
    effect  = "Deny"
    actions = local.admin_actions
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values   = [var.denied_admin_principal_pattern]
    }
  }

  dynamic "statement" {
    for_each = length(each.value.pull_principal) > 0 ? [1] : []
    content {
      sid     = "Pull"
      effect  = "Allow"
      actions = local.pull_actions
      principals {
        type        = "AWS"
        identifiers = each.value.pull_principal
      }
      condition {
        test     = "ArnLike"
        variable = "aws:PrincipalArn"
        values   = each.value.pull_patterns
      }
    }
  }

  dynamic "statement" {
    for_each = length(each.value.describe_patterns) > 0 ? [1] : []
    content {
      sid     = "Describe"
      effect  = "Allow"
      actions = local.describe_actions
      principals {
        type        = "AWS"
        identifiers = each.value.describe_principal
      }
      condition {
        test     = "ArnLike"
        variable = "aws:PrincipalArn"
        values   = each.value.describe_patterns
      }
    }
  }

  lifecycle {
    precondition {
      condition     = !local.caller_matches_denied_pattern
      error_message = "The identity applying this module (${local.caller_principal_arn}) matches denied_admin_principal_pattern: it would lock itself out of the repositories. Apply as an identity not named by the pattern."
    }
  }
}

resource "aws_ecr_repository_policy" "release" {
  for_each = aws_ecr_repository.release

  repository = each.value.name
  policy     = data.aws_iam_policy_document.repository["release"].json
}

resource "aws_ecr_repository_policy" "preview" {
  for_each = aws_ecr_repository.preview

  repository = each.value.name
  policy     = data.aws_iam_policy_document.repository["preview"].json
}

# Previews (and, below, the standing set): release repositories deliberately have no lifecycle policy (see the header).
resource "aws_ecr_lifecycle_policy" "preview" {
  for_each = aws_ecr_repository.preview

  repository = each.value.name
  policy     = local.preview_lifecycle_policy
}

resource "aws_ecr_repository_policy" "standing" {
  for_each = aws_ecr_repository.standing

  repository = each.value.name
  policy     = data.aws_iam_policy_document.repository["standing"].json
}

resource "aws_ecr_lifecycle_policy" "standing" {
  for_each = aws_ecr_repository.standing

  repository = each.value.name
  policy     = local.standing_lifecycle_policy
}
