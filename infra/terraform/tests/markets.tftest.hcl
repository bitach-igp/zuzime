# T-0026: staging and prod run one api, jit and worker service per market (Zvi, 2026-10-19), all from the
# same image tag with MARKET set to the service's own market, on per-market hosts behind the existing
# ALBs. The database, KMS keys and secrets stay shared. Providers are mocked, so nothing reaches AWS. A
# mocked plan cannot know the ACM validation records a real plan would, so each root first applies its
# certificate alone (against the mocks), the way a first real apply would converge with -target.

# ARNs are validated at plan time, so the partition, region and account the mocks return must be real-looking.
mock_provider "aws" {
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
}

mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
}

# The SES alias provider (T-1153): ses_enabled is false here, so nothing uses it, but the root declares it and an unmocked alias would
# look for real credentials.
mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
}

# A real plan knows the database's security group from state; a mocked one has to be told.
override_module {
  target = module.rds
  outputs = {
    address                = "zuz.cluster-0000.il-central-1.rds.amazonaws.com"
    port                   = 5432
    database_name          = "club"
    security_group_id      = "sg-0000000000000000d"
    instance_arn           = "arn:aws:rds:il-central-1:111111111111:db:zuz"
    instance_identifier    = "zuz"
    master_user_secret_arn = "arn:aws:secretsmanager:il-central-1:111111111111:secret:rds-master-AbCdEf"
    replica_address        = null
  }
}

# The alarms module is exercised on its own (alarms.tftest.hcl); here only its inputs are checked.
override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn    = "arn:aws:sns:il-central-1:111111111111:zuz-pages"
    tickets_topic_arn  = "arn:aws:sns:il-central-1:111111111111:zuz-tickets"
    kms_key_arn        = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    dashboard_names    = ["zuz-money-path", "zuz-infrastructure"]
    alarm_descriptions = []
  }
}

variables {
  account_id              = "111111111111"
  shared_account_id       = "222222222222"
  hosted_zone_id          = "Z0000000000000000000"
  ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  preview_ecr_registry    = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
  image_tag               = "abc1234"
  locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  temporal_address        = "temporal.zuz.internal:7233"
  temporal_namespace      = "zuz"
  webhook_provider_cidrs  = ["198.51.100.0/24"]
  pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  # T-0088: the images run by digest, from the release record; the tag only names the release.
  image_digests = {
    api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  }
}

run "staging_certificate" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

# The dormant path (T-1179): US is built only when the environment asks for it.
run "staging_with_us_enabled_runs_one_service_per_market" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = toset(keys(module.api)) == toset(["il", "us"]) && toset(keys(module.jit)) == toset(["il", "us"]) && toset(keys(module.worker)) == toset(["il", "us"])
    error_message = "staging needs one api, jit and worker service for each of IL and US"
  }

  assert {
    condition     = alltrue([for m in values(module.jit) : startswith(m.environment["DATABASE_URL"], "postgres://club_jit@")]) && alltrue([for m in values(module.api) : startswith(m.environment["DATABASE_URL"], "postgres://club_app@")])
    error_message = "T-0045: the jit service connects as club_jit and the api as club_app"
  }

  assert {
    condition     = alltrue(flatten([for svc in [module.api, module.jit, module.worker] : [for k, m in svc : m.environment["MARKET"] == upper(k)]]))
    error_message = "each service's MARKET must be its own market"
  }

  assert {
    condition     = toset([for m in values(module.api) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) && toset([for m in values(module.jit) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) && toset([for m in values(module.worker) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"])
    error_message = "both markets run the same image, by the release record's digest"
  }

  assert {
    condition     = module.api["il"].environment["DATABASE_URL"] == module.api["us"].environment["DATABASE_URL"] && module.worker["il"].environment["TOKEN_ISSUER"] == module.worker["us"].environment["TOKEN_ISSUER"]
    error_message = "the markets share one database and one token issuer"
  }

  assert {
    condition     = toset(keys(aws_route53_record.alb)) == toset(["api-il.staging.zuz.example", "api-us.staging.zuz.example", "jit-il.staging.zuz.example", "jit-us.staging.zuz.example", "webhooks-il.staging.zuz.example", "webhooks-us.staging.zuz.example"])
    error_message = "the API, JIT and webhook hosts are per market"
  }

  assert {
    condition     = flatten([for c in aws_lb_listener_rule.webhooks["us"].condition : [for h in c.host_header : tolist(h.values)]]) == ["webhooks-us.staging.zuz.example"] && aws_lb_listener_rule.webhooks["us"].priority != aws_lb_listener_rule.webhooks["il"].priority
    error_message = "the US providers' webhooks land on the US host"
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.db_from_services) == 6
    error_message = "every per-market service reaches the one shared database"
  }

  # T-0047: the console runs as a service from its own image. The ALB attachment (host, priority, health path) lives in
  # the ecs-service module's listener rule, which a root test cannot read; only the image and settings are asserted here.
  assert {
    condition     = module.console.image == "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/console@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" && module.console.environment["CONSOLE_ENVIRONMENT"] == "staging" && module.console.environment["CONSOLE_API_URL"] == "https://api-il-internal.staging.zuz.example/v1" && module.console.environment["CONSOLE_API_URL"] != "https://api-il.staging.zuz.example/v1"
    error_message = "T-0047: staging runs the console from zuz/console@<digest> with CONSOLE_ENVIRONMENT=staging and CONSOLE_API_URL on the internal API host, not the public one (T-0069)"
  }

  # T-0069: the host the console calls is served by the internal ALB's own rule, to the IL API service only, and the record is not one of the
  # public API hosts (which resolve to the internet-facing ALB).
  assert {
    condition     = flatten([for c in aws_lb_listener_rule.api_internal.condition : [for h in c.host_header : tolist(h.values)]]) == ["api-il-internal.staging.zuz.example"] && !contains(keys(aws_route53_record.alb), "api-il-internal.staging.zuz.example") && aws_route53_record.api_internal.name == "api-il-internal.staging.zuz.example"
    error_message = "T-0069: the internal API host has its own listener rule and DNS record, apart from the public API hosts"
  }

  # T-0069: the internal ALB admits exactly one security group (the console's, an id unknown at plan time here: module.console is not
  # overridden) and no VPC-wide rule.
  assert {
    condition     = module.internal_alb.security_group_ingress_rule_count == 1 && !module.internal_alb.vpc_cidr_ingress
    error_message = "T-0069: the internal ALB admits the console's security group and not the whole VPC"
  }

  # T-1133: the SSO rate rules are on the public ALB, which the browser reaches, and off on the internal ALB, whose every request comes from a
  # console task's address.
  assert {
    condition     = contains(module.alb.waf_rule_names, "sso-start-rate-limit") && contains(module.alb.waf_rule_names, "sso-rate-limit") && length([for n in module.internal_alb.waf_rule_names : n if startswith(n, "sso-")]) == 0
    error_message = "T-1133: the SSO rate rules are on the public ALB and not on the internal one"
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.from_port == 3000 && aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.to_port == 3000
    error_message = "T-0069: the IL API tasks admit the internal ALB on the container port"
  }
}

run "prod_certificate" {
  command = apply

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

# The dormant path (T-1179): US is built only when the environment asks for it.
run "prod_with_us_enabled_runs_one_service_per_market" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = alltrue([for m in values(module.jit) : startswith(m.environment["DATABASE_URL"], "postgres://club_jit@")]) && alltrue([for m in values(module.api) : startswith(m.environment["DATABASE_URL"], "postgres://club_app@")])
    error_message = "T-0045: the jit service connects as club_jit and the api as club_app"
  }

  assert {
    condition     = toset(keys(module.api)) == toset(["il", "us"]) && toset(keys(module.jit)) == toset(["il", "us"]) && toset(keys(module.worker)) == toset(["il", "us"])
    error_message = "prod needs one api, jit and worker service for each of IL and US"
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.db_from_services) == 6
    error_message = "every per-market service reaches the one shared database"
  }

  # T-0047: as staging.
  assert {
    condition     = module.console.environment["CONSOLE_ENVIRONMENT"] == "production" && module.console.image == "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/console@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" && module.console.environment["CONSOLE_API_URL"] == "https://api-il-internal.zuz.example/v1" && module.console.environment["CONSOLE_API_URL"] != "https://api-il.zuz.example/v1"
    error_message = "T-0047: prod runs the console from zuz/console@<digest> with CONSOLE_ENVIRONMENT=production and CONSOLE_API_URL on the internal API host, not the public one (T-0069)"
  }

  # T-0069: the host the console calls is served by the internal ALB's own rule, to the IL API service only, and the record is not one of the
  # public API hosts (which resolve to the internet-facing ALB).
  assert {
    condition     = flatten([for c in aws_lb_listener_rule.api_internal.condition : [for h in c.host_header : tolist(h.values)]]) == ["api-il-internal.zuz.example"] && !contains(keys(aws_route53_record.alb), "api-il-internal.zuz.example") && aws_route53_record.api_internal.name == "api-il-internal.zuz.example"
    error_message = "T-0069: the internal API host has its own listener rule and DNS record, apart from the public API hosts"
  }

  # T-0069: the internal ALB admits exactly one security group (the console's, an id unknown at plan time here: module.console is not
  # overridden) and no VPC-wide rule.
  assert {
    condition     = module.internal_alb.security_group_ingress_rule_count == 1 && !module.internal_alb.vpc_cidr_ingress
    error_message = "T-0069: the internal ALB admits the console's security group and not the whole VPC"
  }

  # T-1133: the SSO rate rules are on the public ALB, which the browser reaches, and off on the internal ALB, whose every request comes from a
  # console task's address.
  assert {
    condition     = contains(module.alb.waf_rule_names, "sso-start-rate-limit") && contains(module.alb.waf_rule_names, "sso-rate-limit") && length([for n in module.internal_alb.waf_rule_names : n if startswith(n, "sso-")]) == 0
    error_message = "T-1133: the SSO rate rules are on the public ALB and not on the internal one"
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.from_port == 3000 && aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.to_port == 3000
    error_message = "T-0069: the IL API tasks admit the internal ALB on the container port"
  }
}

# T-1179: phase 1 builds only IL. With no `markets` set, staging plans IL services, hosts and alarms and nothing for US.
run "staging_defaults_to_il_only" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = toset(keys(module.api)) == toset(["il"]) && toset(keys(module.jit)) == toset(["il"]) && toset(keys(module.worker)) == toset(["il"])
    error_message = "T-1179: staging builds one api, jit and worker service, for IL only, by default"
  }

  assert {
    condition     = toset(keys(aws_route53_record.alb)) == toset(["api-il.staging.zuz.example", "jit-il.staging.zuz.example", "webhooks-il.staging.zuz.example"])
    error_message = "T-1179: only the IL API, JIT and webhook hosts get records by default"
  }

  assert {
    condition     = toset(keys(aws_lb_listener_rule.webhooks)) == toset(["il"]) && length(aws_vpc_security_group_ingress_rule.db_from_services) == 3
    error_message = "T-1179: no US webhook rule and no US database ingress by default"
  }

  assert {
    condition     = output.market_codes == ["IL"] && toset(keys(output.hosts.markets)) == toset(["il"]) && toset(keys(output.api_urls)) == toset(["il"])
    error_message = "T-1179: the alarms module, the hosts output (deploy.yml reads .markets | keys[]) and the API urls name IL only"
  }

  assert {
    condition     = module.api["il"].environment["TOKEN_ISSUER"] == "https://api.staging.zuz.example" && module.worker["il"].environment["TOKEN_ISSUER"] == "https://api.staging.zuz.example"
    error_message = "T-1179: the member token issuer does not depend on the markets built"
  }

  # The admin app has no US market without ADMIN_API_URL_US (T-1180): the key is absent, not pointed at the IL API.
  assert {
    condition     = module.admin.environment["ADMIN_API_URL_IL"] == "https://api-il.staging.zuz.example/v1" && !contains(keys(module.admin.environment), "ADMIN_API_URL_US")
    error_message = "T-1180: with US off, ADMIN_API_URL_US is not set (no fallback to the IL API)"
  }

  # No external identity provider for the first apply (T-1507, ADR-020): the admin service gets no ADMIN_OIDC_* key and there is no secret container for one.
  assert {
    condition     = length([for k in keys(module.admin.environment) : k if startswith(k, "ADMIN_OIDC_")]) == 0 && length([for k in keys(module.secrets.arns) : k if strcontains(k, "oidc")]) == 0
    error_message = "T-1507: staging's admin service has no ADMIN_OIDC_* key and module.secrets has no OIDC client secret container"
  }
}

run "staging_with_us_enabled_names_both_markets" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = output.market_codes == ["IL", "US"] && toset(keys(output.hosts.markets)) == toset(["il", "us"]) && toset(keys(aws_route53_record.alb)) == toset(["api-il.staging.zuz.example", "api-us.staging.zuz.example", "jit-il.staging.zuz.example", "jit-us.staging.zuz.example", "webhooks-il.staging.zuz.example", "webhooks-us.staging.zuz.example"])
    error_message = "T-1179: markets = [il, us] brings back the US hosts, alarms and hosts output"
  }

  assert {
    condition     = module.admin.environment["ADMIN_API_URL_US"] == "https://api-us.staging.zuz.example/v1" && aws_lb_listener_rule.webhooks["us"].priority != aws_lb_listener_rule.webhooks["il"].priority
    error_message = "T-1179: with US on, ADMIN_API_URL_US is the US API and its webhook rule keeps its own priority"
  }
}

run "staging_refuses_markets_without_il" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["us"]
  }

  expect_failures = [var.markets]
}

run "staging_refuses_an_unknown_market" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "de"]
  }

  expect_failures = [var.markets]
}

# T-1179: phase 1 builds only IL. With no `markets` set, prod plans IL services, hosts and alarms and nothing for US.
run "prod_defaults_to_il_only" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = toset(keys(module.api)) == toset(["il"]) && toset(keys(module.jit)) == toset(["il"]) && toset(keys(module.worker)) == toset(["il"])
    error_message = "T-1179: prod builds one api, jit and worker service, for IL only, by default"
  }

  assert {
    condition     = toset(keys(aws_route53_record.alb)) == toset(["api-il.zuz.example", "jit-il.zuz.example", "webhooks-il.zuz.example"])
    error_message = "T-1179: only the IL API, JIT and webhook hosts get records by default"
  }

  assert {
    condition     = toset(keys(aws_lb_listener_rule.webhooks)) == toset(["il"]) && length(aws_vpc_security_group_ingress_rule.db_from_services) == 3
    error_message = "T-1179: no US webhook rule and no US database ingress by default"
  }

  assert {
    condition     = output.market_codes == ["IL"] && toset(keys(output.hosts.markets)) == toset(["il"]) && toset(keys(output.api_urls)) == toset(["il"])
    error_message = "T-1179: the alarms module, the hosts output (deploy.yml reads .markets | keys[]) and the API urls name IL only"
  }

  assert {
    condition     = module.api["il"].environment["TOKEN_ISSUER"] == "https://api.zuz.example" && module.worker["il"].environment["TOKEN_ISSUER"] == "https://api.zuz.example"
    error_message = "T-1179: the member token issuer does not depend on the markets built"
  }

  # The admin app has no US market without ADMIN_API_URL_US (T-1180): the key is absent, not pointed at the IL API.
  assert {
    condition     = module.admin.environment["ADMIN_API_URL_IL"] == "https://api-il.zuz.example/v1" && !contains(keys(module.admin.environment), "ADMIN_API_URL_US")
    error_message = "T-1180: with US off, ADMIN_API_URL_US is not set (no fallback to the IL API)"
  }
}

run "prod_with_us_enabled_names_both_markets" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = output.market_codes == ["IL", "US"] && toset(keys(output.hosts.markets)) == toset(["il", "us"]) && toset(keys(aws_route53_record.alb)) == toset(["api-il.zuz.example", "api-us.zuz.example", "jit-il.zuz.example", "jit-us.zuz.example", "webhooks-il.zuz.example", "webhooks-us.zuz.example"])
    error_message = "T-1179: markets = [il, us] brings back the US hosts, alarms and hosts output"
  }

  assert {
    condition     = module.admin.environment["ADMIN_API_URL_US"] == "https://api-us.zuz.example/v1" && aws_lb_listener_rule.webhooks["us"].priority != aws_lb_listener_rule.webhooks["il"].priority
    error_message = "T-1179: with US on, ADMIN_API_URL_US is the US API and its webhook rule keeps its own priority"
  }
}

run "prod_refuses_markets_without_il" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets = ["us"]
  }

  expect_failures = [var.markets]
}

run "prod_refuses_an_unknown_market" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets = ["il", "de"]
  }

  expect_failures = [var.markets]
}

# T-1172: ses_enabled without ses_region would create the identity in the stack region while SES_REGION stays unset. The precondition
# on terraform_data.ses_region_required refuses it in both roots, whether the region is unset or empty.
run "staging_refuses_ses_enabled_without_ses_region" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    ses_enabled = true
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "staging_refuses_ses_enabled_with_an_empty_ses_region" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    ses_enabled = true
    ses_region  = ""
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "staging_ses_enabled_with_ses_region_passes_the_same_region_to_the_adapter" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    ses_enabled           = true
    ses_region            = "us-east-1"
    provider_notify_email = "ses"
    ses_from              = "club@staging.zuz.example"
    ses_templates         = "{}"
  }

  assert {
    condition     = length(module.ses) == 1 && module.api["il"].environment["SES_REGION"] == "us-east-1" && module.worker["il"].environment["SES_REGION"] == "us-east-1"
    error_message = "T-1172: the identity is built and the api and worker are told the region it lives in"
  }
}

run "prod_refuses_ses_enabled_without_ses_region" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_enabled = true
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "prod_refuses_ses_enabled_with_an_empty_ses_region" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_enabled = true
    ses_region  = ""
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "prod_ses_enabled_with_ses_region_passes_the_same_region_to_the_adapter" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_enabled           = true
    ses_region            = "us-east-1"
    provider_notify_email = "ses"
    ses_from              = "club@zuz.example"
    ses_templates         = "{}"
  }

  assert {
    condition     = length(module.ses) == 1 && module.api["il"].environment["SES_REGION"] == "us-east-1" && module.worker["il"].environment["SES_REGION"] == "us-east-1"
    error_message = "T-1172: the identity is built and the api and worker are told the region it lives in"
  }
}

# T-1174: api.<domain> is the public API host of the apps and the member token issuer. For phase 1 it is an alias of the IL market: its own
# A record to the public ALB, the IL api rule matching it beside api-il.<domain>, and no other market's rule matching it. The ACM
# certificate's wildcard SAN already covers it. The per-market record keys are asserted unchanged above.
run "staging_api_host_fronts_the_il_api" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = aws_route53_record.api_public.name == "api.staging.zuz.example" && aws_route53_record.api_public.type == "A" && output.hosts.api == "api.staging.zuz.example"
    error_message = "T-1174: api.<domain> has its own A record and is in the hosts output"
  }

  assert {
    condition     = jsonencode(output.api_host_headers) == jsonencode({ il = ["api-il.staging.zuz.example", "api.staging.zuz.example"] }) && output.hosts.markets.il.api == "api-il.staging.zuz.example"
    error_message = "T-1174: the IL api rule matches api-il.<domain> and api.<domain>; the market host stays"
  }

  assert {
    condition     = contains(tolist(aws_acm_certificate.this.subject_alternative_names), "*.staging.zuz.example") && !contains(keys(aws_route53_record.alb), "api.staging.zuz.example")
    error_message = "T-1174: the wildcard certificate covers api.<domain>, and the per-market record set does not carry it"
  }

  assert {
    condition     = module.api["il"].environment["TOKEN_ISSUER"] == "https://${output.hosts.api}"
    error_message = "T-1174: the member token issuer names the host that now exists"
  }
}

run "staging_api_host_is_not_matched_by_the_us_rule" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = jsonencode(output.api_host_headers) == jsonencode({ il = ["api-il.staging.zuz.example", "api.staging.zuz.example"], us = ["api-us.staging.zuz.example"] })
    error_message = "T-1174: only the IL rule also matches api.<domain>; the US rule has its own host only"
  }
}

run "prod_api_host_fronts_the_il_api" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_route53_record.api_public.name == "api.zuz.example" && aws_route53_record.api_public.type == "A" && output.hosts.api == "api.zuz.example"
    error_message = "T-1174: api.<domain> has its own A record and is in the hosts output"
  }

  assert {
    condition     = jsonencode(output.api_host_headers) == jsonencode({ il = ["api-il.zuz.example", "api.zuz.example"] }) && output.hosts.markets.il.api == "api-il.zuz.example"
    error_message = "T-1174: the IL api rule matches api-il.<domain> and api.<domain>; the market host stays"
  }

  assert {
    condition     = contains(tolist(aws_acm_certificate.this.subject_alternative_names), "*.zuz.example") && !contains(keys(aws_route53_record.alb), "api.zuz.example")
    error_message = "T-1174: the wildcard certificate covers api.<domain>, and the per-market record set does not carry it"
  }

  assert {
    condition     = module.api["il"].environment["TOKEN_ISSUER"] == "https://${output.hosts.api}"
    error_message = "T-1174: the member token issuer names the host that now exists"
  }
}

run "prod_api_host_is_not_matched_by_the_us_rule" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = jsonencode(output.api_host_headers) == jsonencode({ il = ["api-il.zuz.example", "api.zuz.example"], us = ["api-us.zuz.example"] })
    error_message = "T-1174: only the IL rule also matches api.<domain>; the US rule has its own host only"
  }
}

# T-1178: Apple and Google fetch /.well-known/apple-app-site-association and assetlinks.json from the apex with no redirect, so the apex
# is an alias of the web distribution (beside app.<domain>), has A and AAAA alias records to it, and the one ACM certificate covers it
# (domain_name is the apex itself, the wildcard SAN covers the subdomains). No redirect: the distribution declares none and the records
# are plain aliases. Compared with jsonencode: a list-valued object does not equal an object literal on type.
run "staging_apex_serves_the_web_distribution" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = output.hosts.apex == "staging.zuz.example" && output.hosts.app == "app.staging.zuz.example"
    error_message = "T-1178: the apex is the environment's domain itself and app. stays"
  }

  assert {
    condition     = jsonencode(module.web.aliases) == jsonencode(["app.staging.zuz.example", "staging.zuz.example"])
    error_message = "T-1178: the web distribution answers on app.<domain> and on the apex"
  }

  assert {
    condition     = aws_acm_certificate.this.domain_name == "staging.zuz.example" && contains(tolist(aws_acm_certificate.this.subject_alternative_names), "*.staging.zuz.example")
    error_message = "T-1178: the certificate's name is the apex and its SAN covers the subdomains, so one certificate covers both aliases"
  }

  assert {
    condition     = toset(keys(aws_route53_record.web_apex)) == toset(["A", "AAAA"]) && alltrue([for t, r in aws_route53_record.web_apex : r.name == "staging.zuz.example" && r.type == t && length(r.alias) == 1])
    error_message = "T-1178: the apex has an A and an AAAA alias record"
  }

  assert {
    condition     = contains(keys(aws_route53_record.web_hosts), "app.staging.zuz.example") && !contains(keys(aws_route53_record.web_hosts), "staging.zuz.example")
    error_message = "T-1178: the app. record keeps its place; the apex has its own resource"
  }
}

run "prod_apex_serves_the_web_distribution" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = output.hosts.apex == "zuz.example" && output.hosts.app == "app.zuz.example"
    error_message = "T-1178: the apex is the environment's domain itself and app. stays"
  }

  assert {
    condition     = jsonencode(module.web.aliases) == jsonencode(["app.zuz.example", "zuz.example"])
    error_message = "T-1178: the web distribution answers on app.<domain> and on the apex"
  }

  assert {
    condition     = aws_acm_certificate.this.domain_name == "zuz.example" && contains(tolist(aws_acm_certificate.this.subject_alternative_names), "*.zuz.example")
    error_message = "T-1178: the certificate's name is the apex and its SAN covers the subdomains, so one certificate covers both aliases"
  }

  assert {
    condition     = toset(keys(aws_route53_record.web_apex)) == toset(["A", "AAAA"]) && alltrue([for t, r in aws_route53_record.web_apex : r.name == "zuz.example" && r.type == t && length(r.alias) == 1])
    error_message = "T-1178: the apex has an A and an AAAA alias record"
  }

  assert {
    condition     = contains(keys(aws_route53_record.web_hosts), "app.zuz.example") && !contains(keys(aws_route53_record.web_hosts), "zuz.example")
    error_message = "T-1178: the app. record keeps its place; the apex has its own resource"
  }
}

# T-1214: staging runs the WebAuthn passkey leg on rpId = the environment's domain. The api and worker containers of every market get the
# three keys (jit none), the origins are the https origin plus one android:apk-key-hash: entry per element of auth_android_apk_key_hashes
# (none by default), and prod passes none of them, so it keeps the simulated auth port and refuses to boot on it.
run "staging_passkey_leg_is_webauthn_on_the_domain" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : alltrue([for k, m in svc : m.environment["PROVIDER_AUTH_PASSKEY"] == "webauthn" && m.environment["AUTH_RP_ID"] == "staging.zuz.example"])])
    error_message = "T-1214: every staging api and worker container runs the webauthn passkey leg with the environment's domain as the rpId"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : alltrue([for k, m in svc : m.environment["AUTH_ORIGINS"] == "https://staging.zuz.example"])])
    error_message = "T-1214: with no Android hashes the origins are the https origin alone (Android cannot complete a passkey yet)"
  }

  assert {
    condition     = alltrue([for k, m in module.jit : !contains(keys(m.environment), "PROVIDER_AUTH_PASSKEY") && !contains(keys(m.environment), "AUTH_RP_ID") && !contains(keys(m.environment), "AUTH_ORIGINS")])
    error_message = "T-1214: the authorisation service has no auth routes and is given none of the passkey keys"
  }
}

run "staging_passkey_origins_add_one_android_entry_per_hash" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    auth_android_apk_key_hashes = ["abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_", "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"]
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : alltrue([for k, m in svc : m.environment["AUTH_ORIGINS"] == "https://staging.zuz.example,android:apk-key-hash:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_,android:apk-key-hash:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"])])
    error_message = "T-1214: the origins are the https origin, then one android:apk-key-hash: entry per hash, in order"
  }

  assert {
    condition     = module.api["il"].environment["AUTH_RP_ID"] == "staging.zuz.example" && module.worker["il"].environment["PROVIDER_AUTH_PASSKEY"] == "webauthn"
    error_message = "T-1214: the hashes change the origins only, not the rpId or the adapter"
  }
}

run "staging_refuses_a_malformed_android_hash" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    auth_android_apk_key_hashes = ["too-short"]
  }

  expect_failures = [var.auth_android_apk_key_hashes]
}

run "staging_refuses_a_repeated_android_hash" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    auth_android_apk_key_hashes = ["abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_"]
  }

  expect_failures = [var.auth_android_apk_key_hashes]
}

run "prod_passes_no_passkey_keys" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.jit, module.worker] : alltrue([for k, m in svc : !contains(keys(m.environment), "PROVIDER_AUTH_PASSKEY") && !contains(keys(m.environment), "AUTH_RP_ID") && !contains(keys(m.environment), "AUTH_ORIGINS")])])
    error_message = "T-1214: prod sets no passkey key, so it keeps the simulated auth port and refuses to boot on it"
  }
}

# ---- T-0088: every image by the release record's digest, never by tag ------------------------------------------------------------
# image_digests is keyed by the image's REPOSITORY, not the service: the jit service runs the api image (with the jit entrypoint), so it
# is zuz/api@<image_digests["api"]> and there is never a "jit" key. The migrate task's image is checked as text in
# tools/release/deploy-workflow.test.mjs: the migrate-task module exposes no image output, and a root test cannot read a child module's
# resources.

run "staging_runs_every_image_by_the_release_digest" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition = (
      toset([for m in values(module.api) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) &&
      toset([for m in values(module.worker) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]) &&
      module.admin.image == "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/admin@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" &&
      module.console.image == "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/console@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    )
    error_message = "T-0088: api, worker, admin and console run <ecr_registry>/zuz/<repo>@<image_digests[repo]>"
  }

  assert {
    condition     = toset([for m in values(module.jit) : m.image]) == toset([for m in values(module.api) : m.image]) && toset([for m in values(module.jit) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"])
    error_message = "T-0088: the jit service runs exactly the api image (zuz/api@<image_digests[\"api\"]>), never a jit repository"
  }

  assert {
    condition = !anytrue([
      for i in concat([for m in values(module.api) : m.image], [for m in values(module.jit) : m.image], [for m in values(module.worker) : m.image], [module.admin.image, module.console.image]) :
      strcontains(i, ":${var.image_tag}") || !strcontains(i, "@sha256:")
    ])
    error_message = "T-0088: no image is chosen by tag"
  }

  # The tag still names the release: the API reports it (T-0095) and the smoke and the deploy records use it.
  assert {
    condition     = alltrue([for m in values(module.api) : m.environment["IMAGE_TAG"] == "abc1234"])
    error_message = "T-0095: IMAGE_TAG stays var.image_tag"
  }
}

run "staging_refuses_image_digests_without_a_repository" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    image_digests = {
      api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    }
  }

  expect_failures = [var.image_digests]
}

run "staging_refuses_a_jit_key_in_image_digests" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    image_digests = {
      api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      jit     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
      migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    }
  }

  expect_failures = [var.image_digests]
}

run "staging_refuses_a_digest_that_is_not_sha256_hex" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    image_digests = {
      api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
      migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    }
  }

  expect_failures = [var.image_digests]
}

run "staging_refuses_a_tag_in_place_of_a_digest" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    image_digests = {
      api     = "sha-0123456789ab"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
      migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    }
  }

  expect_failures = [var.image_digests]
}

run "prod_runs_every_image_by_the_release_digest" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition = (
      toset([for m in values(module.api) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) &&
      toset([for m in values(module.worker) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]) &&
      module.admin.image == "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/admin@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" &&
      module.console.image == "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/console@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    )
    error_message = "T-0088: api, worker, admin and console run <ecr_registry>/zuz/<repo>@<image_digests[repo]>"
  }

  assert {
    condition     = toset([for m in values(module.jit) : m.image]) == toset([for m in values(module.api) : m.image]) && toset([for m in values(module.jit) : m.image]) == toset(["222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"])
    error_message = "T-0088: the jit service runs exactly the api image (zuz/api@<image_digests[\"api\"]>), never a jit repository"
  }

  assert {
    condition = !anytrue([
      for i in concat([for m in values(module.api) : m.image], [for m in values(module.jit) : m.image], [for m in values(module.worker) : m.image], [module.admin.image, module.console.image]) :
      strcontains(i, ":${var.image_tag}") || !strcontains(i, "@sha256:")
    ])
    error_message = "T-0088: no image is chosen by tag"
  }

  # The tag still names the release: the API reports it (T-0095) and the smoke and the deploy records use it.
  assert {
    condition     = alltrue([for m in values(module.api) : m.environment["IMAGE_TAG"] == "abc1234"])
    error_message = "T-0095: IMAGE_TAG stays var.image_tag"
  }
}

run "prod_refuses_image_digests_without_a_repository" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    image_digests = {
      api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    }
  }

  expect_failures = [var.image_digests]
}

run "prod_refuses_a_jit_key_in_image_digests" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    image_digests = {
      api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      jit     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
      migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    }
  }

  expect_failures = [var.image_digests]
}

run "prod_refuses_a_digest_that_is_not_sha256_hex" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    image_digests = {
      api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
      migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    }
  }

  expect_failures = [var.image_digests]
}

run "prod_refuses_a_tag_in_place_of_a_digest" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    image_digests = {
      api     = "sha-0123456789ab"
      worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
      migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    }
  }

  expect_failures = [var.image_digests]
}
