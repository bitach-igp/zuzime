# Checks for modules/ecr-repositories (T-0075): release repositories zuz/<app> and preview repositories zuz-preview/<app>, each
# pushable only by the roles it names, with a pattern-based Deny that keeps every zuz-* role from changing a repository's policy,
# lifecycle or mutability. Applied against a mock provider in plan mode, so nothing is created.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  # The default planner is an administrator's SSO session, which the denied pattern does not name.
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "111111111111"
      arn        = "arn:aws:sts::111111111111:assumed-role/AWSReservedSSO_AdministratorAccess_0123456789abcdef/admin@example.com"
    }
  }

  # Its issuing role, with the path IAM Identity Center gives SSO roles.
  mock_data "aws_iam_session_context" {
    defaults = {
      issuer_arn = "arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_AdministratorAccess_0123456789abcdef"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

variables {
  release_apps             = ["api", "worker", "admin", "console", "migrate"]
  preview_apps             = ["api", "worker", "admin"]
  kms_key_arn              = "arn:aws:kms:xx-test-1:111111111111:key/00000000-0000-0000-0000-000000000000"
  release_pull_account_ids = ["222222222222", "333333333333"]
  preview_pull_account_ids = ["222222222222"]
  release_pull_principal_patterns = [
    "arn:aws:iam::222222222222:role/zuz-staging-*-execution",
    "arn:aws:iam::333333333333:role/zuz-prod-*-execution",
    "arn:aws:iam::333333333333:role/zuz-prod-pipeline-verify",
  ]
  release_describe_principal_patterns = ["arn:aws:iam::333333333333:role/zuz-prod-pipeline-verify"]
  preview_pull_principal_patterns     = ["arn:aws:iam::222222222222:role/zuz-preview-*-execution"]
  release_pusher_role_arns            = ["arn:aws:iam::111111111111:role/zuz-github-release"]
  preview_pusher_role_arns            = ["arn:aws:iam::111111111111:role/zuz-github-ci"]
  standing_apps                       = ["api", "worker"]
  standing_pusher_role_arns           = ["arn:aws:iam::111111111111:role/zuz-github-preview-app"]
  denied_admin_principal_pattern      = "arn:aws:iam::111111111111:role/zuz-*"
}

run "repositories_named_immutable_encrypted_scanned" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition     = toset([for r in aws_ecr_repository.release : r.name]) == toset(["zuz/api", "zuz/worker", "zuz/admin", "zuz/console", "zuz/migrate"])
    error_message = "release repositories are exactly zuz/<app> for the five release apps"
  }

  assert {
    condition     = toset([for r in aws_ecr_repository.preview : r.name]) == toset(["zuz-preview/api", "zuz-preview/worker", "zuz-preview/admin"])
    error_message = "preview repositories are exactly zuz-preview/<app> for the three preview apps"
  }

  assert {
    condition = alltrue([for r in concat(values(aws_ecr_repository.release), values(aws_ecr_repository.preview)) : (
      r.image_tag_mutability == "IMMUTABLE" &&
      r.force_delete == false &&
      one(r.encryption_configuration).encryption_type == "KMS" &&
      one(r.encryption_configuration).kms_key == var.kms_key_arn &&
      one(r.image_scanning_configuration).scan_on_push == true
    )])
    error_message = "every repository is IMMUTABLE, force_delete = false, KMS-encrypted with kms_key_arn and scanned on push"
  }

  assert {
    condition     = output.release_repository_names == tolist(["zuz/admin", "zuz/api", "zuz/console", "zuz/migrate", "zuz/worker"])
    error_message = "release_repository_names lists the five release repositories"
  }

  assert {
    condition     = toset(keys(output.release_repository_arns)) == toset(var.release_apps) && toset(keys(output.preview_repository_urls)) == toset(var.preview_apps)
    error_message = "the ARN and URL outputs are keyed by app"
  }
}

run "push_denied_to_all_but_the_sets_own_pushers" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition = alltrue([for set, pushers in {
      release = var.release_pusher_role_arns
      preview = var.preview_pusher_role_arns
      } : (
      length([for s in data.aws_iam_policy_document.repository[set].statement : s if s.effect == "Deny" && contains(s.actions, "ecr:PutImage")]) == 1 &&
      alltrue([for s in data.aws_iam_policy_document.repository[set].statement : (
        toset(s.actions) == toset(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:BatchDeleteImage", "ecr:PutImageTagMutability", "ecr:BatchImportUpstreamImage", "ecr:ReplicateImage"]) &&
        one(s.principals).type == "*" && toset(one(s.principals).identifiers) == toset(["*"]) &&
        length(s.condition) == 1 &&
        one(s.condition).test == "ArnNotEquals" && one(s.condition).variable == "aws:PrincipalArn" &&
        toset(one(s.condition).values) == toset(pushers)
      ) if s.sid == "PushOnlyByNamedRoles"])
    )])
    error_message = "each set has one push Deny for principal *, unless aws:PrincipalArn is one of that set's own pushers"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["release"].statement : (
      !contains(one(s.condition).values, "arn:aws:iam::111111111111:role/zuz-github-ci")
    ) if s.sid == "PushOnlyByNamedRoles"])
    error_message = "the preview pusher is not excepted from the release push Deny"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["preview"].statement : (
      !contains(one(s.condition).values, "arn:aws:iam::111111111111:role/zuz-github-release")
    ) if s.sid == "PushOnlyByNamedRoles"])
    error_message = "the release pusher is not excepted from the preview push Deny"
  }

  assert {
    condition = alltrue(concat(
      [for r in aws_ecr_repository_policy.release : r.policy == data.aws_iam_policy_document.repository["release"].json],
      [for r in aws_ecr_repository_policy.preview : r.policy == data.aws_iam_policy_document.repository["preview"].json],
      [toset(keys(aws_ecr_repository_policy.release)) == toset(var.release_apps)],
      [toset(keys(aws_ecr_repository_policy.preview)) == toset(var.preview_apps)],
    ))
    error_message = "every repository carries its own set's policy"
  }
}

run "zuz_roles_may_not_change_policy_lifecycle_or_mutability" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition = alltrue([for set in ["release", "preview"] : (
      length([for s in data.aws_iam_policy_document.repository[set].statement : s if s.sid == "NoPolicyChangeByZuzRoles"]) == 1 &&
      alltrue([for s in data.aws_iam_policy_document.repository[set].statement : (
        s.effect == "Deny" &&
        toset(s.actions) == toset(["ecr:SetRepositoryPolicy", "ecr:DeleteRepositoryPolicy", "ecr:DeleteRepository", "ecr:PutLifecyclePolicy", "ecr:DeleteLifecyclePolicy", "ecr:PutImageTagMutability", "ecr:PutImageScanningConfiguration"]) &&
        one(s.principals).type == "*" && toset(one(s.principals).identifiers) == toset(["*"]) &&
        length(s.condition) == 1 &&
        one(s.condition).test == "ArnLike" && one(s.condition).variable == "aws:PrincipalArn" &&
        toset(one(s.condition).values) == toset([var.denied_admin_principal_pattern])
      ) if s.sid == "NoPolicyChangeByZuzRoles"])
    )])
    error_message = "each set has one admin Deny, ArnLike aws:PrincipalArn on the pattern alone (no role ARN listed)"
  }

  assert {
    condition     = local.denied_admin_regex == "^arn:aws:iam::111111111111:role/zuz-[^:]*$"
    error_message = "the pattern becomes one anchored regex, * to [^:]*"
  }
}

run "regex_escapes_the_literal_parts" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    denied_admin_principal_pattern = "arn:aws:iam::111111111111:role/zuz.ci+*"
    release_pusher_role_arns       = ["arn:aws:iam::111111111111:role/zuz.ci+release"]
    preview_pusher_role_arns       = ["arn:aws:iam::111111111111:role/zuz.ci+preview"]
    standing_pusher_role_arns      = ["arn:aws:iam::111111111111:role/zuz.ci+standing"]
  }

  assert {
    condition     = local.denied_admin_regex == "^arn:aws:iam::111111111111:role/zuz\\.ci\\+[^:]*$"
    error_message = "regex metacharacters in the pattern are escaped"
  }

  assert {
    condition     = !can(regex(local.denied_admin_regex, "arn:aws:iam::111111111111:role/zuzXci+release"))
    error_message = "an escaped . matches only a dot"
  }
}

run "a_new_zuz_role_is_covered_without_an_input_change" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pusher_role_arns = ["arn:aws:iam::111111111111:role/zuz-something-new"]
  }

  assert {
    condition     = alltrue([for s in data.aws_iam_policy_document.repository["release"].statement : toset(one(s.condition).values) == toset([var.denied_admin_principal_pattern]) if s.sid == "NoPolicyChangeByZuzRoles"])
    error_message = "the admin Deny still names only the pattern"
  }

  assert {
    condition     = can(regex(local.denied_admin_regex, "arn:aws:iam::111111111111:role/zuz-something-new"))
    error_message = "a brand-new zuz-* role matches the denied pattern with no input change"
  }

  assert {
    condition = (
      !can(regex(local.denied_admin_regex, "arn:aws:iam::111111111111:role/other")) &&
      !can(regex(local.denied_admin_regex, "arn:aws:iam::999999999999:role/zuz-github-ci")) &&
      !can(regex(local.denied_admin_regex, "arn:aws:iam::111111111111:role/zuz-x:extra"))
    )
    error_message = "the pattern names no role outside it, in another account, or across an ARN component"
  }
}

run "release_pusher_outside_the_pattern_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pusher_role_arns = ["arn:aws:iam::111111111111:role/other"]
  }

  expect_failures = [aws_ecr_repository.release]
}

run "preview_pusher_outside_the_pattern_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    preview_pusher_role_arns = ["arn:aws:iam::111111111111:role/other"]
  }

  expect_failures = [aws_ecr_repository.preview]
}

run "pusher_in_another_account_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pusher_role_arns = ["arn:aws:iam::999999999999:role/zuz-github-release"]
  }

  expect_failures = [aws_ecr_repository.release]
}

run "pattern_without_trailing_star_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    denied_admin_principal_pattern = "arn:aws:iam::111111111111:role/zuz-github-ci"
  }

  expect_failures = [var.denied_admin_principal_pattern]
}

run "pattern_matching_every_role_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    denied_admin_principal_pattern = "arn:aws:iam::111111111111:role/*"
  }

  expect_failures = [var.denied_admin_principal_pattern]
}

run "pattern_with_wildcard_account_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    denied_admin_principal_pattern = "arn:aws:iam::*:role/zuz-*"
  }

  expect_failures = [var.denied_admin_principal_pattern]
}

run "pull_release_staging_and_prod_preview_staging_only" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["release"].statement : (
      s.effect == "Allow" &&
      toset(s.actions) == toset(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]) &&
      one(s.principals).type == "AWS" &&
      toset(one(s.principals).identifiers) == toset(["arn:aws:iam::222222222222:root", "arn:aws:iam::333333333333:root"]) &&
      length(s.condition) == 1 &&
      one(s.condition).test == "ArnLike" && one(s.condition).variable == "aws:PrincipalArn" &&
      toset(one(s.condition).values) == toset(var.release_pull_principal_patterns)
    ) if s.sid == "Pull"]) && length([for s in data.aws_iam_policy_document.repository["release"].statement : s if s.sid == "Pull"]) == 1
    error_message = "release repositories allow pull to the staging and prod roots, narrowed to the named role patterns"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["preview"].statement : (
      s.effect == "Allow" &&
      toset(s.actions) == toset(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]) &&
      one(s.principals).type == "AWS" &&
      toset(one(s.principals).identifiers) == toset(["arn:aws:iam::222222222222:root"]) &&
      length(s.condition) == 1 &&
      one(s.condition).test == "ArnLike" && one(s.condition).variable == "aws:PrincipalArn" &&
      toset(one(s.condition).values) == toset(["arn:aws:iam::222222222222:role/zuz-preview-*-execution"])
    ) if s.sid == "Pull"]) && length([for s in data.aws_iam_policy_document.repository["preview"].statement : s if s.sid == "Pull"]) == 1
    error_message = "preview repositories allow pull to the staging root only, narrowed to the preview execution roles: prod can never pull a preview image"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.repository["release"].statement : contains(["Pull", "Describe"], s.sid) if s.effect == "Allow"
    ])
    error_message = "pull and describe are the only Allows on a release repository"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.repository["preview"].statement : s.sid == "Pull" if s.effect == "Allow"
    ])
    error_message = "pull is the only Allow on a preview repository"
  }
}

# T-1282: the prod pipeline's verify build (T-0096's Verify: "all five images exist") calls ecr:DescribeImages cross-account. Its own
# identity policy allows it (modules/prod-pipeline, statement Images), so the repository policy must too, and only for that role.
run "release_describe_to_the_verify_role_alone" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.repository["release"].statement : s if s.sid == "Describe"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.repository["release"].statement : (
        s.effect == "Allow" &&
        toset(s.actions) == toset(["ecr:DescribeImages"]) &&
        s.not_actions == null &&
        one(s.principals).type == "AWS" &&
        toset(one(s.principals).identifiers) == toset(["arn:aws:iam::333333333333:root"]) &&
        length(coalesce(s.not_principals, [])) == 0 &&
        length(s.condition) == 1 &&
        one(s.condition).test == "ArnLike" && one(s.condition).variable == "aws:PrincipalArn" &&
        toset(one(s.condition).values) == toset(["arn:aws:iam::333333333333:role/zuz-prod-pipeline-verify"])
      ) if s.sid == "Describe"
    ])
    error_message = "each release repository allows ecr:DescribeImages alone, to the verify role's account root, narrowed to the verify role alone"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["release"].statement : alltrue([
      for p in ["arn:aws:iam::222222222222:role/zuz-staging-*-execution", "arn:aws:iam::333333333333:role/zuz-prod-*-execution"] :
      !contains(one(s.condition).values, p)
    ]) if s.sid == "Describe"])
    error_message = "the ECS execution roles only pull: they never get ecr:DescribeImages"
  }

  assert {
    condition = alltrue([for set in ["release", "preview"] : alltrue([
      for s in data.aws_iam_policy_document.repository[set].statement : !contains(s.actions, "ecr:DescribeImages") if s.sid != "Describe"
    ])])
    error_message = "no other statement grants ecr:DescribeImages"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.repository["preview"].statement : s if s.sid == "Describe"]) == 0
    error_message = "no preview repository gets the describe statement"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["release"].statement : (
      toset(s.actions) == toset(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]) &&
      toset(one(s.condition).values) == toset(var.release_pull_principal_patterns)
    ) if s.sid == "Pull"])
    error_message = "the release pull Allow keeps exactly the three pull actions and the pull patterns"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["release"].statement : (
      length(setintersection(toset(s.actions), toset([
        "ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:BatchDeleteImage",
        "ecr:PutImageTagMutability", "ecr:BatchImportUpstreamImage", "ecr:ReplicateImage", "ecr:SetRepositoryPolicy",
        "ecr:DeleteRepositoryPolicy", "ecr:DeleteRepository", "ecr:PutLifecyclePolicy", "ecr:DeleteLifecyclePolicy",
        "ecr:PutImageScanningConfiguration",
      ]))) == 0
    ) if s.effect == "Allow"])
    error_message = "no Allow on a release repository grants a push, delete or admin action"
  }

  assert {
    condition = (
      length([for s in data.aws_iam_policy_document.repository["release"].statement : s if s.effect == "Deny"]) == 2 &&
      toset([for s in data.aws_iam_policy_document.repository["release"].statement : s.sid if s.effect == "Deny"]) == toset(["PushOnlyByNamedRoles", "NoPolicyChangeByZuzRoles"])
    )
    error_message = "the release repositories keep exactly their two Denies (push and admin, asserted in full by the runs above)"
  }
}

run "release_describe_defaults_to_none" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_describe_principal_patterns = []
  }

  assert {
    condition     = alltrue([for set in ["release", "preview"] : length([for s in data.aws_iam_policy_document.repository[set].statement : s if s.sid == "Describe"]) == 0])
    error_message = "without describe patterns there is no describe statement"
  }
}

run "describe_pattern_not_a_release_pull_pattern_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pull_principal_patterns = [
      "arn:aws:iam::222222222222:role/zuz-staging-*-execution",
      "arn:aws:iam::333333333333:role/zuz-prod-*-execution",
    ]
  }

  expect_failures = [var.release_describe_principal_patterns]
}

run "describe_pattern_that_is_a_preview_pull_pattern_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  # One exact role (no wildcard) that is a release pull pattern and also a preview pull pattern: the format and the release-pull
  # validations pass, so only the "not a preview pull pattern" validation can refuse it.
  variables {
    release_pull_principal_patterns = [
      "arn:aws:iam::222222222222:role/zuz-staging-*-execution",
      "arn:aws:iam::222222222222:role/zuz-staging-shared-execution",
    ]
    preview_pull_principal_patterns = [
      "arn:aws:iam::222222222222:role/zuz-preview-*-execution",
      "arn:aws:iam::222222222222:role/zuz-staging-shared-execution",
    ]
    release_describe_principal_patterns = ["arn:aws:iam::222222222222:role/zuz-staging-shared-execution"]
  }

  expect_failures = [var.release_describe_principal_patterns]
}

run "describe_pattern_with_a_wildcard_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_describe_principal_patterns = ["arn:aws:iam::333333333333:role/zuz-prod-*-execution"]
  }

  expect_failures = [var.release_describe_principal_patterns]
}

# T-1534 SP3: the standing images have their own lifecycle (keep the newest 5 standing-, untagged after 1 day); the preview set has no
# standing- keep rule and expires every tagged image 14 days after push, so a planted standing- tag there ages out.
run "lifecycle_on_previews_and_standing_only" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition     = toset([for l in aws_ecr_lifecycle_policy.preview : l.repository]) == toset(["zuz-preview/api", "zuz-preview/worker", "zuz-preview/admin"])
    error_message = "the preview repositories have a lifecycle policy"
  }

  assert {
    condition     = toset([for l in aws_ecr_lifecycle_policy.standing : l.repository]) == toset(["zuz-preview-standing/api", "zuz-preview-standing/worker"])
    error_message = "the standing repositories have a lifecycle policy"
  }

  assert {
    condition = alltrue([for l in aws_ecr_lifecycle_policy.standing : (
      length(jsondecode(l.policy).rules) == 2 &&
      jsondecode(l.policy).rules[0] == {
        rulePriority = 1
        description  = "Keep the newest 5 standing preview images"
        selection    = { tagStatus = "tagged", tagPrefixList = ["standing-"], countType = "imageCountMoreThan", countNumber = 5 }
        action       = { type = "expire" }
      } &&
      jsondecode(l.policy).rules[1] == {
        rulePriority = 2
        description  = "Expire untagged standing preview images after 1 day"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 1 }
        action       = { type = "expire" }
      }
    )])
    error_message = "standing repositories keep the newest 5 standing- images by count and expire untagged images after 1 day"
  }

  assert {
    condition = alltrue([for l in aws_ecr_lifecycle_policy.preview : (
      length(jsondecode(l.policy).rules) == 3 &&
      jsondecode(l.policy).rules[0] == {
        rulePriority = 1
        description  = "Expire pull-request preview images 14 days after push"
        selection    = { tagStatus = "tagged", tagPrefixList = ["pr-"], countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
        action       = { type = "expire" }
      } &&
      jsondecode(l.policy).rules[1] == {
        rulePriority = 2
        description  = "Expire untagged preview images after 1 day"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 1 }
        action       = { type = "expire" }
      } &&
      jsondecode(l.policy).rules[2] == {
        rulePriority = 3
        description  = "Expire every other preview image 14 days after push"
        selection    = { tagStatus = "any", countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
        action       = { type = "expire" }
      }
    )])
    error_message = "previews expire pr- images 14 days and untagged images 1 day after push, and every other image 14 days after push"
  }

  # No standing- keep rule on the preview set, and every rule that can match a tagged image expires by age, never by count.
  assert {
    condition = alltrue([for l in aws_ecr_lifecycle_policy.preview : alltrue([
      for r in jsondecode(l.policy).rules : r.selection.countType == "sinceImagePushed" && !contains(try(r.selection.tagPrefixList, []), "standing-")
    ])])
    error_message = "the preview set has no standing- keep rule and nothing there is kept by count"
  }

  assert {
    condition = alltrue([for l in aws_ecr_lifecycle_policy.preview : (
      length(distinct([for r in jsondecode(l.policy).rules : r.rulePriority])) == 3 &&
      max([for r in jsondecode(l.policy).rules : r.rulePriority]...) == [for r in jsondecode(l.policy).rules : r.rulePriority if r.selection.tagStatus == "any"][0]
    )])
    error_message = "three distinct priorities, and the tagStatus any rule is the last (ECR requires it)"
  }
}

# T-1534 SP2: envs/shared passes the CI role alone as the preview pusher, so the preview set's push Deny no longer excepts the
# preview-app role (T-1482 had excepted both), and the standing set's Deny excepts the preview-app role alone, never the CI role.
run "preview_push_deny_excepts_the_ci_role_and_standing_deny_the_preview_app_role" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.repository["preview"].statement : s if s.sid == "PushOnlyByNamedRoles"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.repository["preview"].statement : (
        s.effect == "Deny" && length(s.condition) == 1 &&
        one(s.condition).test == "ArnNotEquals" && one(s.condition).variable == "aws:PrincipalArn" &&
        toset(one(s.condition).values) == toset(["arn:aws:iam::111111111111:role/zuz-github-ci"])
      ) if s.sid == "PushOnlyByNamedRoles"
    ])
    error_message = "the preview push Deny excepts zuz-github-ci alone, not zuz-github-preview-app"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.repository["standing"].statement : (
        !contains(one(s.condition).values, "arn:aws:iam::111111111111:role/zuz-github-ci") &&
        !contains(one(s.condition).values, "arn:aws:iam::111111111111:role/zuz-github-release")
      ) if s.sid == "PushOnlyByNamedRoles"
    ])
    error_message = "neither the CI role nor the release role is excepted from the standing push Deny"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.repository["release"].statement : (
        toset(one(s.condition).values) == toset(["arn:aws:iam::111111111111:role/zuz-github-release"])
      ) if s.sid == "PushOnlyByNamedRoles"
    ])
    error_message = "the release push Deny still excepts the release role alone"
  }
}

# T-1534 SP1: the standing set.
run "standing_repositories_named_immutable_encrypted" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition     = toset([for r in aws_ecr_repository.standing : r.name]) == toset(["zuz-preview-standing/api", "zuz-preview-standing/worker"])
    error_message = "standing repositories are exactly zuz-preview-standing/<app> for the standing apps"
  }

  assert {
    condition = alltrue([for r in values(aws_ecr_repository.standing) : (
      r.image_tag_mutability == "IMMUTABLE" &&
      r.force_delete == false &&
      one(r.encryption_configuration).encryption_type == "KMS" &&
      one(r.encryption_configuration).kms_key == var.kms_key_arn &&
      one(r.image_scanning_configuration).scan_on_push == true
    )])
    error_message = "standing repositories are IMMUTABLE, force_delete = false, KMS-encrypted with kms_key_arn and scanned on push"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.repository["standing"].statement : s if s.sid == "PushOnlyByNamedRoles"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.repository["standing"].statement : (
        s.effect == "Deny" &&
        toset(s.actions) == toset(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:BatchDeleteImage", "ecr:PutImageTagMutability", "ecr:BatchImportUpstreamImage", "ecr:ReplicateImage"]) &&
        one(s.principals).type == "*" && toset(one(s.principals).identifiers) == toset(["*"]) &&
        length(s.condition) == 1 &&
        one(s.condition).test == "ArnNotEquals" && one(s.condition).variable == "aws:PrincipalArn" &&
        toset(one(s.condition).values) == toset(var.standing_pusher_role_arns)
      ) if s.sid == "PushOnlyByNamedRoles"
    ])
    error_message = "the standing push Deny is for principal *, unless aws:PrincipalArn is exactly standing_pusher_role_arns"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.repository["standing"].statement : s if s.sid == "NoPolicyChangeByZuzRoles" && s.effect == "Deny" && one(s.condition).test == "ArnLike" && toset(one(s.condition).values) == toset([var.denied_admin_principal_pattern])]) == 1
    error_message = "the standing set has the admin Deny on the zuz-* pattern"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.repository["standing"].statement : (
      s.effect == "Allow" &&
      toset(s.actions) == toset(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]) &&
      toset(one(s.principals).identifiers) == toset(["arn:aws:iam::222222222222:root"]) &&
      toset(one(s.condition).values) == toset(["arn:aws:iam::222222222222:role/zuz-preview-*-execution"])
    ) if s.sid == "Pull"]) && length([for s in data.aws_iam_policy_document.repository["standing"].statement : s if s.sid == "Pull"]) == 1
    error_message = "standing images are pulled by the preview execution roles in staging only"
  }

  assert {
    condition = alltrue(concat(
      [for r in aws_ecr_repository_policy.standing : r.policy == data.aws_iam_policy_document.repository["standing"].json],
      [toset(keys(aws_ecr_repository_policy.standing)) == toset(var.standing_apps)],
    ))
    error_message = "every standing repository carries the standing set's policy"
  }

  assert {
    condition     = toset(keys(output.standing_repository_arns)) == toset(var.standing_apps)
    error_message = "standing_repository_arns is keyed by app"
  }
}

run "standing_pusher_also_preview_pusher_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    standing_pusher_role_arns = ["arn:aws:iam::111111111111:role/zuz-github-ci"]
  }

  expect_failures = [var.standing_pusher_role_arns]
}

run "empty_standing_pushers_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    standing_pusher_role_arns = []
  }

  expect_failures = [var.standing_pusher_role_arns]
}

run "standing_pusher_outside_the_pattern_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    standing_pusher_role_arns = ["arn:aws:iam::111111111111:role/other"]
  }

  expect_failures = [aws_ecr_repository.standing]
}

run "release_pusher_also_preview_pusher_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    preview_pusher_role_arns = ["arn:aws:iam::111111111111:role/zuz-github-ci", "arn:aws:iam::111111111111:role/zuz-github-release"]
  }

  expect_failures = [var.preview_pusher_role_arns]
}

run "empty_release_pushers_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pusher_role_arns = []
  }

  expect_failures = [var.release_pusher_role_arns]
}

run "empty_preview_pushers_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    preview_pusher_role_arns = []
  }

  expect_failures = [var.preview_pusher_role_arns]
}

run "pusher_not_a_role_arn_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pusher_role_arns = ["arn:aws:iam::111111111111:user/zuz-release"]
  }

  expect_failures = [var.release_pusher_role_arns]
}

run "preview_pusher_not_a_role_arn_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    preview_pusher_role_arns = ["zuz-github-ci"]
  }

  expect_failures = [var.preview_pusher_role_arns]
}

run "release_pull_account_not_12_digits_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pull_account_ids = ["22222222222"]
  }

  expect_failures = [var.release_pull_account_ids]
}

run "preview_pull_account_not_12_digits_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    preview_pull_account_ids = ["staging"]
  }

  expect_failures = [var.preview_pull_account_ids]
}

run "planner_outside_the_pattern_is_allowed" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition     = local.caller_principal_arn == "arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_AdministratorAccess_0123456789abcdef"
    error_message = "the caller is checked as its issuing role ARN, path included"
  }

  assert {
    condition     = !local.caller_matches_denied_pattern
    error_message = "an administrator role outside the pattern may plan"
  }
}

run "planner_iam_user_named_zuz_is_not_a_role" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = {
      account_id = "111111111111"
      arn        = "arn:aws:iam::111111111111:user/zuz-admin"
    }
  }

  override_data {
    target = data.aws_iam_session_context.current
    values = {
      issuer_arn = "arn:aws:iam::111111111111:user/zuz-admin"
    }
  }

  assert {
    condition     = local.caller_principal_arn == "arn:aws:iam::111111111111:user/zuz-admin" && !local.caller_matches_denied_pattern
    error_message = "a non-session ARN is checked as is, and a user is not a role the pattern names"
  }
}

run "planner_matching_the_pattern_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = {
      account_id = "111111111111"
      arn        = "arn:aws:sts::111111111111:assumed-role/zuz-github-ci/GitHubActions"
    }
  }

  override_data {
    target = data.aws_iam_session_context.current
    values = {
      issuer_arn = "arn:aws:iam::111111111111:role/zuz-github-ci"
    }
  }

  expect_failures = [data.aws_iam_policy_document.repository]
}

run "planner_new_zuz_role_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = {
      account_id = "111111111111"
      arn        = "arn:aws:sts::111111111111:assumed-role/zuz-terraform-apply/session"
    }
  }

  override_data {
    target = data.aws_iam_session_context.current
    values = {
      issuer_arn = "arn:aws:iam::111111111111:role/zuz-terraform-apply"
    }
  }

  expect_failures = [data.aws_iam_policy_document.repository]
}

run "preview_pull_pattern_in_prod_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    preview_pull_principal_patterns = ["arn:aws:iam::333333333333:role/zuz-prod-*-execution"]
  }

  expect_failures = [var.preview_pull_principal_patterns]
}

run "pull_pattern_for_every_role_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pull_principal_patterns = ["arn:aws:iam::222222222222:role/*"]
  }

  expect_failures = [var.release_pull_principal_patterns]
}

run "pull_accounts_without_patterns_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pull_principal_patterns = []
  }

  expect_failures = [var.release_pull_principal_patterns]
}

run "planner_zuz_role_under_a_path_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = {
      account_id = "111111111111"
      arn        = "arn:aws:sts::111111111111:assumed-role/zuz-apply/session"
    }
  }

  override_data {
    target = data.aws_iam_session_context.current
    values = {
      issuer_arn = "arn:aws:iam::111111111111:role/zuz-ops/zuz-apply"
    }
  }

  expect_failures = [data.aws_iam_policy_document.repository]
}

run "planner_role_path_is_matched_as_aws_principal_arn" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = {
      account_id = "111111111111"
      arn        = "arn:aws:sts::111111111111:assumed-role/zuz-apply/session"
    }
  }

  override_data {
    target = data.aws_iam_session_context.current
    values = {
      issuer_arn = "arn:aws:iam::111111111111:role/ops/zuz-apply"
    }
  }

  assert {
    condition     = local.caller_principal_arn == "arn:aws:iam::111111111111:role/ops/zuz-apply" && !local.caller_matches_denied_pattern
    error_message = "the check uses the role ARN with its path, exactly as ArnLike on aws:PrincipalArn sees it (role/ops/zuz-apply is not role/zuz-*)"
  }
}

# T-1319: the source instance (no replication principals) keeps the single push Deny, exactly as before.
run "source_policy_has_no_replication_exception" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  assert {
    condition = alltrue([for set in ["release", "preview"] : (
      [for s in output.repository_policy_statements[set] : s.sid if s.effect == "Deny"] == ["PushOnlyByNamedRoles", "NoPolicyChangeByZuzRoles"] &&
      contains(one([for s in output.repository_policy_statements[set] : s if s.sid == "PushOnlyByNamedRoles"]).actions, "ecr:ReplicateImage")
    )])
    error_message = "without replication principals each set has the two Denies and ecr:ReplicateImage sits in the push Deny"
  }
}

# The replica: the replication role is excepted for ecr:ReplicateImage alone; every other push action stays denied to it, the pusher check
# is untouched, and a repository set with no previews needs no preview pusher.
run "replica_excepts_the_replication_role_for_replicate_image_alone" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    preview_apps                    = []
    standing_apps                   = []
    standing_pusher_role_arns       = []
    preview_pusher_role_arns        = []
    preview_pull_account_ids        = []
    preview_pull_principal_patterns = []
    replication_principal_arns      = ["arn:aws:iam::111111111111:role/aws-service-role/replication.ecr.amazonaws.com/AWSServiceRoleForECRReplication"]
  }

  assert {
    condition     = length(aws_ecr_repository.preview) == 0 && length(aws_ecr_repository.release) == 5
    error_message = "the replica has release repositories only"
  }

  assert {
    condition = (
      one([for s in output.repository_policy_statements["release"] : s if s.sid == "PushOnlyByNamedRoles"]).actions == sort(tolist(setsubtract(local.push_actions, ["ecr:ReplicateImage"]))) &&
      jsonencode(one(one([for s in output.repository_policy_statements["release"] : s if s.sid == "PushOnlyByNamedRoles"]).conditions).values) == jsonencode(["arn:aws:iam::111111111111:role/zuz-github-release"])
    )
    error_message = "the replication role is denied every push action but ecr:ReplicateImage: the push Deny still excepts the release pusher alone"
  }

  assert {
    condition = (
      one([for s in output.repository_policy_statements["release"] : s if s.sid == "ReplicateOnlyByNamedRoles"]).actions == tolist(["ecr:ReplicateImage"]) &&
      jsonencode(one(one([for s in output.repository_policy_statements["release"] : s if s.sid == "ReplicateOnlyByNamedRoles"]).conditions).values) == jsonencode(sort(["arn:aws:iam::111111111111:role/zuz-github-release", "arn:aws:iam::111111111111:role/aws-service-role/replication.ecr.amazonaws.com/AWSServiceRoleForECRReplication"]))
    )
    error_message = "ecr:ReplicateImage is excepted for the release pusher and the replication role"
  }
}

# Broken version: a pusher list is not the place for the replication role (it is outside role/zuz-*): the check stays strict.
run "replication_role_as_a_pusher_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    release_pusher_role_arns = ["arn:aws:iam::111111111111:role/zuz-github-release", "arn:aws:iam::111111111111:role/aws-service-role/replication.ecr.amazonaws.com/AWSServiceRoleForECRReplication"]
  }

  expect_failures = [aws_ecr_repository.release]
}

run "replication_principal_that_is_a_pusher_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    replication_principal_arns = ["arn:aws:iam::111111111111:role/zuz-github-release"]
  }

  expect_failures = [var.replication_principal_arns]
}

# Only the replication service-linked role may be a replication principal, not any other role (nor a zuz-* one).
run "replication_principal_that_is_not_the_replication_role_refused" {
  command = plan

  module {
    source = "./modules/ecr-repositories"
  }

  variables {
    replication_principal_arns = ["arn:aws:iam::111111111111:role/aws-service-role/other.amazonaws.com/AWSServiceRoleForOther"]
  }

  expect_failures = [var.replication_principal_arns]
}
