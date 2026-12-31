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
  member_app_url          = "https://app.zuz.example"
  ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  preview_ecr_registry    = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
  image_tag               = "abc1234"
  locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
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

  # T-0069, T-1497: the internal ALB admits exactly two security groups (the console's and the admin service's, ids unknown at plan time here:
  # neither module is overridden; envs/*/main.tf is checked as text for which two, apps/admin/src/infra-contract.test.ts) and no VPC-wide rule.
  assert {
    condition     = module.internal_alb.security_group_ingress_rule_count == 2 && !module.internal_alb.vpc_cidr_ingress
    error_message = "T-1497: the internal ALB admits the console's and the admin service's security groups and not the whole VPC"
  }

  # T-1497: the admin console reaches the IL API through the internal ALB (no NAT gateway hop), under /v1.
  assert {
    condition     = module.admin.environment["ADMIN_API_URL_IL"] == "https://api-il-internal.staging.zuz.example/v1"
    error_message = "T-1497: the admin console calls the IL API at the internal host, not the public one"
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

  # T-0069, T-1497: the internal ALB admits exactly two security groups (the console's and the admin service's, ids unknown at plan time here:
  # neither module is overridden; envs/*/main.tf is checked as text for which two, apps/admin/src/infra-contract.test.ts) and no VPC-wide rule.
  assert {
    condition     = module.internal_alb.security_group_ingress_rule_count == 2 && !module.internal_alb.vpc_cidr_ingress
    error_message = "T-1497: the internal ALB admits the console's and the admin service's security groups and not the whole VPC"
  }

  # T-1497: the admin console reaches the IL API through the internal ALB (no NAT gateway hop), under /v1.
  assert {
    condition     = module.admin.environment["ADMIN_API_URL_IL"] == "https://api-il-internal.zuz.example/v1"
    error_message = "T-1497: the admin console calls the IL API at the internal host, not the public one"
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
    condition     = module.admin.environment["ADMIN_API_URL_IL"] == "https://api-il-internal.staging.zuz.example/v1" && !contains(keys(module.admin.environment), "ADMIN_API_URL_US")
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
    condition     = module.admin.environment["ADMIN_API_URL_IL"] == "https://api-il-internal.zuz.example/v1" && !contains(keys(module.admin.environment), "ADMIN_API_URL_US")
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

# T-1497 (ADR-020 section 2): staging runs the staff passkey binding on the admin host. Every api and worker container of every market gets the
# three keys (jit none, and not the shared common_env), with the rpId and the single origin on admin.<domain>.
run "staging_staff_passkey_binding_is_webauthn_on_the_admin_host" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : alltrue([for k, m in svc : m.environment["STAFF_AUTH_PASSKEY"] == "webauthn" && m.environment["STAFF_AUTH_RP_ID"] == "admin.staging.zuz.example" && m.environment["STAFF_AUTH_ORIGIN"] == "https://admin.staging.zuz.example"])])
    error_message = "T-1497: every staging api and worker container runs the webauthn staff binding on admin.<domain>, one origin"
  }

  assert {
    condition     = length(module.api) > 0 && length(module.worker) > 0
    error_message = "T-1497: the assertion above must reach at least one api and one worker service"
  }

  assert {
    condition     = alltrue([for k, m in module.jit : !contains(keys(m.environment), "STAFF_AUTH_PASSKEY") && !contains(keys(m.environment), "STAFF_AUTH_RP_ID") && !contains(keys(m.environment), "STAFF_AUTH_ORIGIN")])
    error_message = "T-1497: the authorisation service has no auth routes and is given none of the staff keys"
  }

  assert {
    condition     = !contains(keys(module.admin.environment), "STAFF_AUTH_PASSKEY") && !contains(keys(module.console.environment), "STAFF_AUTH_PASSKEY")
    error_message = "T-1497: only the api and worker run the binding; the admin and console services carry no staff key"
  }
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

# T-1497 (ADR-020 section 2): prod runs the staff passkey binding on the admin host. Every api and worker container of every market gets the
# three keys (jit none, and not the shared common_env), with the rpId and the single origin on admin.<domain>.
run "prod_staff_passkey_binding_is_webauthn_on_the_admin_host" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : alltrue([for k, m in svc : m.environment["STAFF_AUTH_PASSKEY"] == "webauthn" && m.environment["STAFF_AUTH_RP_ID"] == "admin.zuz.example" && m.environment["STAFF_AUTH_ORIGIN"] == "https://admin.zuz.example"])])
    error_message = "T-1497: every prod api and worker container runs the webauthn staff binding on admin.<domain>, one origin"
  }

  assert {
    condition     = length(module.api) > 0 && length(module.worker) > 0
    error_message = "T-1497: the assertion above must reach at least one api and one worker service"
  }

  assert {
    condition     = alltrue([for k, m in module.jit : !contains(keys(m.environment), "STAFF_AUTH_PASSKEY") && !contains(keys(m.environment), "STAFF_AUTH_RP_ID") && !contains(keys(m.environment), "STAFF_AUTH_ORIGIN")])
    error_message = "T-1497: the authorisation service has no auth routes and is given none of the staff keys"
  }

  assert {
    condition     = !contains(keys(module.admin.environment), "STAFF_AUTH_PASSKEY") && !contains(keys(module.console.environment), "STAFF_AUTH_PASSKEY")
    error_message = "T-1497: only the api and worker run the binding; the admin and console services carry no staff key"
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

# ---- T-1480: Terraform can choose Crowded funding (hosted-load go-live gate 4) ----------------------------------------------------------

run "staging_funding_sim_passes_no_crowded_key" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition = alltrue(flatten([
      for svc in [module.api, module.worker, module.jit] : [
        for m in values(svc) : [
          for k in keys(m.environment) : !startswith(k, "CROWDED_") && k != "PROVIDER_MEMBER_ACCOUNT" && k != "PROVIDER_INSTITUTION_BANKING"
        ]
      ]
    ]))
    error_message = "T-1480: with provider_funding = sim no service gets a Crowded key, a member-account or a banking choice"
  }

  assert {
    condition     = length([for k in keys(local.provider_secrets) : k if startswith(k, "CROWDED_")]) == 0 && length([for k in keys(local.jit_secrets) : k if startswith(k, "CROWDED_")]) == 0
    error_message = "T-1480: no Crowded secret is mapped while funding is sim"
  }

  assert {
    condition     = length(local.funding_plain_env) == 0
    error_message = "T-1480: funding_plain_env is empty while funding is sim"
  }

  assert {
    condition     = alltrue([for n in ["crowded-base-url", "crowded-api-token", "crowded-webhook-secrets", "crowded-member-hmac-key", "crowded-funding-hmac-key"] : contains(keys(module.secrets.arns), n)])
    error_message = "T-1480: the five containers always exist, created empty and filled out of band"
  }
}

run "staging_funding_crowded_passes_the_hosted_load_set" {
  command = plan

  module {
    source = "./envs/staging"
  }

  # The mocked secrets module has unknown ARNs at plan time; fixed ones let the assertions compare each key's value.
  override_module {
    target = module.secrets
    outputs = {
      arns = {
        "db-app-password"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/db-app-password-AbCdEf"
        "db-jit-password"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/db-jit-password-AbCdEf"
        "db-readonly-password"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/db-readonly-password-AbCdEf"
        "db-migrator-password"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/db-migrator-password-AbCdEf"
        "jwt-signing-key"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/jwt-signing-key-AbCdEf"
        "crowded-base-url"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-base-url-AbCdEf"
        "crowded-api-token"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-api-token-AbCdEf"
        "crowded-webhook-secrets"            = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-webhook-secrets-AbCdEf"
        "crowded-member-hmac-key"            = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-member-hmac-key-AbCdEf"
        "crowded-funding-hmac-key"           = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-funding-hmac-key-AbCdEf"
        "twilio-account-sid"                 = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/twilio-account-sid-AbCdEf"
        "twilio-auth-token"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/twilio-auth-token-AbCdEf"
        "twilio-from-sms"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/twilio-from-sms-AbCdEf"
        "twilio-templates"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/twilio-templates-AbCdEf"
        "postmark-server-token"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/postmark-server-token-AbCdEf"
        "postmark-from"                      = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/postmark-from-AbCdEf"
        "postmark-templates"                 = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/postmark-templates-AbCdEf"
        "expo-access-token"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/expo-access-token-AbCdEf"
        "expo-templates"                     = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/expo-templates-AbCdEf"
        "provider-webhook-secrets"           = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/provider-webhook-secrets-AbCdEf"
        "airalo-base-url"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/airalo-base-url-AbCdEf"
        "airalo-client-id"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/airalo-client-id-AbCdEf"
        "airalo-client-secret"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/airalo-client-secret-AbCdEf"
        "cover-genius-base-url"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/cover-genius-base-url-AbCdEf"
        "cover-genius-partner-code"          = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/cover-genius-partner-code-AbCdEf"
        "cover-genius-api-key"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/cover-genius-api-key-AbCdEf"
        "cover-genius-api-secret"            = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/cover-genius-api-secret-AbCdEf"
        "cover-genius-products"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/cover-genius-products-AbCdEf"
        "cover-genius-licensed-entity"       = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/cover-genius-licensed-entity-AbCdEf"
        "cover-genius-commission-disclosure" = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/cover-genius-commission-disclosure-AbCdEf"
        "workos-client-id"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/workos-client-id-AbCdEf"
        "workos-api-key"                     = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/workos-api-key-AbCdEf"
        "workos-webhook-secret"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/workos-webhook-secret-AbCdEf"
        "workos-org-directories"             = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/workos-org-directories-AbCdEf"
        "apple-client-id"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/apple-client-id-AbCdEf"
        "apple-team-id"                      = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/apple-team-id-AbCdEf"
        "apple-key-id"                       = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/apple-key-id-AbCdEf"
        "apple-private-key"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/apple-private-key-AbCdEf"
        "google-client-id"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/google-client-id-AbCdEf"
        "google-client-secret"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/google-client-secret-AbCdEf"
        "pii-data-key"                       = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/pii-data-key-AbCdEf"
        "pii-index-key"                      = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/pii-index-key-AbCdEf"
        "staff-jwks"                         = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/staff-jwks-AbCdEf"
        "admin-api-signing-key"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/admin-api-signing-key-AbCdEf"
        "admin-oidc-client-secret"           = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/admin-oidc-client-secret-AbCdEf"
      }
      read_policy_json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  variables {
    markets               = ["il", "us"]
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
  }

  assert {
    condition = alltrue(flatten([
      for svc in [module.api, module.worker] : [
        for m in values(svc) : [
          m.environment["PROVIDER_FUNDING"] == "crowded",
          m.environment["PROVIDER_MEMBER_ACCOUNT"] == "crowded",
          m.environment["PROVIDER_INSTITUTION_BANKING"] == "crowded",
          m.environment["CROWDED_ACH_HOLD_DAYS"] == "3",
          m.environment["CROWDED_PAGE_TTL_MINUTES"] == "1440",
          m.environment["CROWDED_REDIRECT_HOSTS"] == "app.staging.zuz.example,staging.zuz.example",
          !anytrue([for k in ["CROWDED_BASE_URL", "CROWDED_API_TOKEN", "CROWDED_WEBHOOK_SECRETS", "CROWDED_MEMBER_HMAC_KEY", "CROWDED_FUNDING_HMAC_KEY"] : contains(keys(m.environment), k)]),
          m.environment["CROWDED_BINDING"] == "sandbox",
          !contains(keys(m.environment), "CROWDED_NONPROFIT_CHAPTER_ID"),
        ]
      ]
    ]))
    error_message = "T-1480: api and worker get the hosted-load plain values (hold days 3, page lifetime 1440, redirect hosts from the domain) and none of the five secret keys as plain environment"
  }

  assert {
    condition     = toset([for k in keys(local.provider_secrets) : k if startswith(k, "CROWDED_")]) == toset(["CROWDED_BASE_URL", "CROWDED_API_TOKEN", "CROWDED_WEBHOOK_SECRETS", "CROWDED_MEMBER_HMAC_KEY", "CROWDED_FUNDING_HMAC_KEY"])
    error_message = "T-1480: exactly the five Crowded keys are mapped to secrets"
  }

  assert {
    condition = (
      local.provider_secrets["CROWDED_BASE_URL"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-base-url-AbCdEf" &&
      local.provider_secrets["CROWDED_API_TOKEN"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-api-token-AbCdEf" &&
      local.provider_secrets["CROWDED_WEBHOOK_SECRETS"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-webhook-secrets-AbCdEf" &&
      local.provider_secrets["CROWDED_MEMBER_HMAC_KEY"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-member-hmac-key-AbCdEf" &&
      local.provider_secrets["CROWDED_FUNDING_HMAC_KEY"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/staging/crowded-funding-hmac-key-AbCdEf" &&
      true
    )
    error_message = "T-1480: each of the five Crowded keys maps to its own container's ARN"
  }

  assert {
    condition = alltrue(flatten([
      for m in values(module.jit) : [
        m.environment["PROVIDER_FUNDING"] == "sim",
        !contains(keys(m.environment), "PROVIDER_MEMBER_ACCOUNT"),
        !contains(keys(m.environment), "PROVIDER_INSTITUTION_BANKING"),
        length([for k in keys(m.environment) : k if startswith(k, "CROWDED_")]) == 0,
      ]
    ])) && length([for k in keys(local.jit_secrets) : k if startswith(k, "CROWDED_")]) == 0
    error_message = "T-1480: jit stays on the simulator and receives no Crowded key, plain or secret"
  }
}

run "staging_funding_crowded_without_hold_days_is_refused" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_funding = "crowded"
  }

  expect_failures = [terraform_data.crowded_funding_required]
}

run "hold_days_eleven_refused" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_funding      = "crowded"
    crowded_ach_hold_days = 11
  }

  expect_failures = [var.crowded_ach_hold_days]
}

run "hold_days_fraction_refused" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_funding      = "crowded"
    crowded_ach_hold_days = 2.5
  }

  expect_failures = [var.crowded_ach_hold_days]
}

run "staging_hold_days_without_crowded_is_refused" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_funding      = "sim"
    crowded_ach_hold_days = 3
  }

  expect_failures = [terraform_data.crowded_funding_required]
}

run "prod_funding_crowded_passes_the_hosted_load_set" {
  command = plan

  module {
    source = "./envs/prod"
  }

  # The mocked secrets module has unknown ARNs at plan time; fixed ones let the assertions compare each key's value.
  override_module {
    target = module.secrets
    outputs = {
      arns = {
        "db-app-password"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/db-app-password-AbCdEf"
        "db-jit-password"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/db-jit-password-AbCdEf"
        "db-readonly-password"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/db-readonly-password-AbCdEf"
        "db-migrator-password"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/db-migrator-password-AbCdEf"
        "jwt-signing-key"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/jwt-signing-key-AbCdEf"
        "crowded-base-url"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-base-url-AbCdEf"
        "crowded-api-token"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-api-token-AbCdEf"
        "crowded-webhook-secrets"            = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-webhook-secrets-AbCdEf"
        "crowded-member-hmac-key"            = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-member-hmac-key-AbCdEf"
        "crowded-funding-hmac-key"           = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-funding-hmac-key-AbCdEf"
        "twilio-account-sid"                 = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/twilio-account-sid-AbCdEf"
        "twilio-auth-token"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/twilio-auth-token-AbCdEf"
        "twilio-from-sms"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/twilio-from-sms-AbCdEf"
        "twilio-templates"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/twilio-templates-AbCdEf"
        "postmark-server-token"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/postmark-server-token-AbCdEf"
        "postmark-from"                      = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/postmark-from-AbCdEf"
        "postmark-templates"                 = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/postmark-templates-AbCdEf"
        "expo-access-token"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/expo-access-token-AbCdEf"
        "expo-templates"                     = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/expo-templates-AbCdEf"
        "provider-webhook-secrets"           = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/provider-webhook-secrets-AbCdEf"
        "airalo-base-url"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/airalo-base-url-AbCdEf"
        "airalo-client-id"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/airalo-client-id-AbCdEf"
        "airalo-client-secret"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/airalo-client-secret-AbCdEf"
        "cover-genius-base-url"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/cover-genius-base-url-AbCdEf"
        "cover-genius-partner-code"          = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/cover-genius-partner-code-AbCdEf"
        "cover-genius-api-key"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/cover-genius-api-key-AbCdEf"
        "cover-genius-api-secret"            = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/cover-genius-api-secret-AbCdEf"
        "cover-genius-products"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/cover-genius-products-AbCdEf"
        "cover-genius-licensed-entity"       = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/cover-genius-licensed-entity-AbCdEf"
        "cover-genius-commission-disclosure" = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/cover-genius-commission-disclosure-AbCdEf"
        "workos-client-id"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/workos-client-id-AbCdEf"
        "workos-api-key"                     = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/workos-api-key-AbCdEf"
        "workos-webhook-secret"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/workos-webhook-secret-AbCdEf"
        "workos-org-directories"             = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/workos-org-directories-AbCdEf"
        "apple-client-id"                    = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/apple-client-id-AbCdEf"
        "apple-team-id"                      = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/apple-team-id-AbCdEf"
        "apple-key-id"                       = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/apple-key-id-AbCdEf"
        "apple-private-key"                  = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/apple-private-key-AbCdEf"
        "google-client-id"                   = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/google-client-id-AbCdEf"
        "google-client-secret"               = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/google-client-secret-AbCdEf"
        "pii-data-key"                       = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/pii-data-key-AbCdEf"
        "pii-index-key"                      = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/pii-index-key-AbCdEf"
        "staff-jwks"                         = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/staff-jwks-AbCdEf"
        "admin-api-signing-key"              = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/admin-api-signing-key-AbCdEf"
        "admin-oidc-client-secret"           = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/admin-oidc-client-secret-AbCdEf"
      }
      read_policy_json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  variables {
    markets               = ["il", "us"]
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
    crowded_binding       = "sandbox"
  }

  assert {
    condition = alltrue(flatten([
      for svc in [module.api, module.worker] : [
        for m in values(svc) : [
          m.environment["PROVIDER_FUNDING"] == "crowded",
          m.environment["PROVIDER_MEMBER_ACCOUNT"] == "crowded",
          m.environment["PROVIDER_INSTITUTION_BANKING"] == "crowded",
          m.environment["CROWDED_ACH_HOLD_DAYS"] == "3",
          m.environment["CROWDED_PAGE_TTL_MINUTES"] == "1440",
          m.environment["CROWDED_REDIRECT_HOSTS"] == "app.zuz.example,zuz.example",
          !anytrue([for k in ["CROWDED_BASE_URL", "CROWDED_API_TOKEN", "CROWDED_WEBHOOK_SECRETS", "CROWDED_MEMBER_HMAC_KEY", "CROWDED_FUNDING_HMAC_KEY"] : contains(keys(m.environment), k)]),
          m.environment["CROWDED_BINDING"] == "sandbox",
          !contains(keys(m.environment), "CROWDED_NONPROFIT_CHAPTER_ID"),
        ]
      ]
    ]))
    error_message = "T-1480: api and worker get the hosted-load plain values (hold days 3, page lifetime 1440, redirect hosts from the domain) and none of the five secret keys as plain environment"
  }

  assert {
    condition     = toset([for k in keys(local.provider_secrets) : k if startswith(k, "CROWDED_")]) == toset(["CROWDED_BASE_URL", "CROWDED_API_TOKEN", "CROWDED_WEBHOOK_SECRETS", "CROWDED_MEMBER_HMAC_KEY", "CROWDED_FUNDING_HMAC_KEY"])
    error_message = "T-1480: exactly the five Crowded keys are mapped to secrets"
  }

  assert {
    condition = (
      local.provider_secrets["CROWDED_BASE_URL"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-base-url-AbCdEf" &&
      local.provider_secrets["CROWDED_API_TOKEN"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-api-token-AbCdEf" &&
      local.provider_secrets["CROWDED_WEBHOOK_SECRETS"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-webhook-secrets-AbCdEf" &&
      local.provider_secrets["CROWDED_MEMBER_HMAC_KEY"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-member-hmac-key-AbCdEf" &&
      local.provider_secrets["CROWDED_FUNDING_HMAC_KEY"] == "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/prod/crowded-funding-hmac-key-AbCdEf" &&
      true
    )
    error_message = "T-1480: each of the five Crowded keys maps to its own container's ARN"
  }

  assert {
    condition = alltrue(flatten([
      for m in values(module.jit) : [
        m.environment["PROVIDER_FUNDING"] == "sim",
        !contains(keys(m.environment), "PROVIDER_MEMBER_ACCOUNT"),
        !contains(keys(m.environment), "PROVIDER_INSTITUTION_BANKING"),
        length([for k in keys(m.environment) : k if startswith(k, "CROWDED_")]) == 0,
      ]
    ])) && length([for k in keys(local.jit_secrets) : k if startswith(k, "CROWDED_")]) == 0
    error_message = "T-1480: jit stays on the simulator and receives no Crowded key, plain or secret"
  }
}

# ---- T-1522: Stripe is not offered by Terraform (owner decision F5) ----------------------------------------------------------------------

run "staging_funding_stripe_refused" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_funding = "stripe"
  }

  expect_failures = [var.provider_funding]
}

run "staging_no_stripe_anywhere" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets               = ["il", "us"]
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
  }

  assert {
    condition     = length([for k in keys(module.secrets.arns) : k if startswith(k, "stripe-")]) == 0
    error_message = "T-1522: no stripe-* container exists"
  }

  assert {
    condition     = !contains(keys(local.adapter_secrets), "stripe")
    error_message = "T-1522: adapter_secrets has no stripe set"
  }

  assert {
    condition = (
      length([for k in keys(local.provider_secrets) : k if startswith(k, "STRIPE_")]) == 0 &&
      length([for k in keys(local.jit_secrets) : k if startswith(k, "STRIPE_")]) == 0 &&
      alltrue(flatten([
        for svc in [module.api, module.worker, module.jit] : [
          for m in values(svc) : [for k in keys(m.environment) : !startswith(k, "STRIPE_")]
        ]
      ]))
    )
    error_message = "T-1522: no STRIPE_ key reaches provider_secrets, jit_secrets or any service environment"
  }

  assert {
    condition     = contains(keys(module.secrets.arns), "crowded-api-token") && contains(keys(module.secrets.arns), "twilio-account-sid") && contains(keys(local.provider_secrets), "CROWDED_API_TOKEN")
    error_message = "T-1522: positive control: the Crowded and Twilio containers stay and Crowded's token is mapped"
  }
}

run "prod_funding_stripe_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_funding = "stripe"
  }

  expect_failures = [var.provider_funding]
}

run "prod_no_stripe_anywhere" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets               = ["il", "us"]
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
    crowded_binding       = "sandbox"
  }

  assert {
    condition     = length([for k in keys(module.secrets.arns) : k if startswith(k, "stripe-")]) == 0
    error_message = "T-1522: no stripe-* container exists"
  }

  assert {
    condition     = !contains(keys(local.adapter_secrets), "stripe")
    error_message = "T-1522: adapter_secrets has no stripe set"
  }

  assert {
    condition = (
      length([for k in keys(local.provider_secrets) : k if startswith(k, "STRIPE_")]) == 0 &&
      length([for k in keys(local.jit_secrets) : k if startswith(k, "STRIPE_")]) == 0 &&
      alltrue(flatten([
        for svc in [module.api, module.worker, module.jit] : [
          for m in values(svc) : [for k in keys(m.environment) : !startswith(k, "STRIPE_")]
        ]
      ]))
    )
    error_message = "T-1522: no STRIPE_ key reaches provider_secrets, jit_secrets or any service environment"
  }

  assert {
    condition     = contains(keys(module.secrets.arns), "crowded-api-token") && contains(keys(module.secrets.arns), "twilio-account-sid") && contains(keys(local.provider_secrets), "CROWDED_API_TOKEN")
    error_message = "T-1522: positive control: the Crowded and Twilio containers stay and Crowded's token is mapped"
  }
}

# T-1500 (owner answer 8, no VPN): staging's admin console is on the public ALB behind its WAF. A root test cannot read a child module's listener
# rule or the Route 53 alias target (unknown at plan time), so the wiring is also read as text, as apps/admin/src/infra-contract.test.ts does for the
# service; here the WAF and the load balancers' own outputs are asserted.
run "staging_admin_console_is_on_the_public_alb_behind_the_waf" {
  command = plan

  module {
    source = "./envs/staging"
  }

  # Both admin rules' sources are the public ALB's: the per-address /auth/ limit is there (no country rule by default) and the internal ALB has neither.
  assert {
    condition     = contains(module.alb.waf_rule_names, "admin-auth-rate-limit") && !contains(module.alb.waf_rule_names, "admin-country-allow-list") && length([for n in module.internal_alb.waf_rule_names : n if startswith(n, "admin-")]) == 0
    error_message = "T-1500: the public ALB carries the admin /auth/ rate rule and, with no countries set, no country rule; the internal ALB has no admin rule"
  }

  # The console reads the browser's address from the last X-Forwarded-For entry (T-1499): only `append` makes that entry the ALB's own.
  assert {
    condition     = module.alb.xff_header_processing_mode == "append" && module.internal_alb.xff_header_processing_mode == "append"
    error_message = "T-1500: the ALBs append to X-Forwarded-For"
  }

  # Body size on both WAFs: the public ALB exempts the roster import (API host) and the admin host's legal proposal; the internal ALB exempts the
  # roster import and the API's legal proposal, both on its one host.
  assert {
    condition = (
      toset([for n in module.alb.waf_rule_names : n if startswith(n, "body-size-outside-exempt-")]) == toset(["body-size-outside-exempt-host", "body-size-outside-exempt-method-0", "body-size-outside-exempt-method-1", "body-size-outside-exempt-path-0", "body-size-outside-exempt-path-1"])
      && toset([for n in module.internal_alb.waf_rule_names : n if startswith(n, "body-size-outside-exempt-")]) == toset(["body-size-outside-exempt-host", "body-size-outside-exempt-method-0", "body-size-outside-exempt-path-0"])
    )
    error_message = "T-1500: the public ALB exempts two hosts (the API's and the admin console's), the internal ALB one host with two paths"
  }

  assert {
    condition     = aws_route53_record.admin.name == "admin.staging.zuz.example" && !strcontains(file("envs/staging/main.tf"), "module \"admin_alb\"") && !strcontains(file("envs/staging/main.tf"), "aws_iam_saml_provider") && !strcontains(file("envs/staging/main.tf"), "client_vpn") && strcontains(file("envs/staging/main.tf"), "name                   = module.alb.dns_name")
    error_message = "T-1500: the admin record aliases the public ALB; there is no admin ALB, SAML provider or Client VPN in the root"
  }
}

run "staging_admin_country_allow_list_is_on_when_countries_are_set" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    admin_allowed_countries = ["IL", "US"]
  }

  assert {
    condition     = contains(module.alb.waf_rule_names, "admin-country-allow-list") && contains(module.alb.waf_rule_names, "admin-auth-rate-limit") && length([for n in module.internal_alb.waf_rule_names : n if startswith(n, "admin-")]) == 0
    error_message = "T-1500: admin_allowed_countries turns the geo rule on, on the public ALB only"
  }
}

run "staging_refuses_a_lower_case_country_code" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    admin_allowed_countries = ["il"]
  }

  expect_failures = [var.admin_allowed_countries]
}

# T-1500 (owner answer 8, no VPN): prod's admin console is on the public ALB behind its WAF. A root test cannot read a child module's listener
# rule or the Route 53 alias target (unknown at plan time), so the wiring is also read as text, as apps/admin/src/infra-contract.test.ts does for the
# service; here the WAF and the load balancers' own outputs are asserted.
run "prod_admin_console_is_on_the_public_alb_behind_the_waf" {
  command = plan

  module {
    source = "./envs/prod"
  }

  # Both admin rules' sources are the public ALB's: the per-address /auth/ limit is there (no country rule by default) and the internal ALB has neither.
  assert {
    condition     = contains(module.alb.waf_rule_names, "admin-auth-rate-limit") && !contains(module.alb.waf_rule_names, "admin-country-allow-list") && length([for n in module.internal_alb.waf_rule_names : n if startswith(n, "admin-")]) == 0
    error_message = "T-1500: the public ALB carries the admin /auth/ rate rule and, with no countries set, no country rule; the internal ALB has no admin rule"
  }

  # The console reads the browser's address from the last X-Forwarded-For entry (T-1499): only `append` makes that entry the ALB's own.
  assert {
    condition     = module.alb.xff_header_processing_mode == "append" && module.internal_alb.xff_header_processing_mode == "append"
    error_message = "T-1500: the ALBs append to X-Forwarded-For"
  }

  # Body size on both WAFs: the public ALB exempts the roster import (API host) and the admin host's legal proposal; the internal ALB exempts the
  # roster import and the API's legal proposal, both on its one host.
  assert {
    condition = (
      toset([for n in module.alb.waf_rule_names : n if startswith(n, "body-size-outside-exempt-")]) == toset(["body-size-outside-exempt-host", "body-size-outside-exempt-method-0", "body-size-outside-exempt-method-1", "body-size-outside-exempt-path-0", "body-size-outside-exempt-path-1"])
      && toset([for n in module.internal_alb.waf_rule_names : n if startswith(n, "body-size-outside-exempt-")]) == toset(["body-size-outside-exempt-host", "body-size-outside-exempt-method-0", "body-size-outside-exempt-path-0"])
    )
    error_message = "T-1500: the public ALB exempts two hosts (the API's and the admin console's), the internal ALB one host with two paths"
  }

  assert {
    condition     = aws_route53_record.admin.name == "admin.zuz.example" && !strcontains(file("envs/prod/main.tf"), "module \"admin_alb\"") && !strcontains(file("envs/prod/main.tf"), "aws_iam_saml_provider") && !strcontains(file("envs/prod/main.tf"), "client_vpn") && strcontains(file("envs/prod/main.tf"), "name                   = module.alb.dns_name")
    error_message = "T-1500: the admin record aliases the public ALB; there is no admin ALB, SAML provider or Client VPN in the root"
  }
}

run "prod_admin_country_allow_list_is_on_when_countries_are_set" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    admin_allowed_countries = ["IL", "US"]
  }

  assert {
    condition     = contains(module.alb.waf_rule_names, "admin-country-allow-list") && contains(module.alb.waf_rule_names, "admin-auth-rate-limit") && length([for n in module.internal_alb.waf_rule_names : n if startswith(n, "admin-")]) == 0
    error_message = "T-1500: admin_allowed_countries turns the geo rule on, on the public ALB only"
  }
}

run "prod_refuses_a_lower_case_country_code" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    admin_allowed_countries = ["il"]
  }

  expect_failures = [var.admin_allowed_countries]
}

# T-1902: enrolments named for per-diem testing are a staging setting. The default is none and passes no key at all; envs/prod has no such
# variable (apps/api/src/infra-contract.test.ts).
run "staging_passes_no_per_diem_test_key_by_default" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker, module.jit] : alltrue([for k, m in svc : !contains(keys(m.environment), "PERDIEM_TEST_ENROLMENTS")])])
    error_message = "T-1902: with no enrolments named no service is given the key"
  }
}

run "staging_passes_the_named_per_diem_test_enrolments_to_api_and_worker" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    perdiem_test_enrolments = ["00000000-0000-7000-8000-000000000001", "00000000-0000-7000-8000-000000000002"]
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : alltrue([for k, m in svc : m.environment["PERDIEM_TEST_ENROLMENTS"] == "00000000-0000-7000-8000-000000000001,00000000-0000-7000-8000-000000000002"])])
    error_message = "T-1902: every staging api and worker container gets the named enrolments as one comma list"
  }

  assert {
    condition     = alltrue([for k, m in module.jit : !contains(keys(m.environment), "PERDIEM_TEST_ENROLMENTS")])
    error_message = "T-1902: the authorisation service is not given the key"
  }
}

run "staging_refuses_a_malformed_per_diem_test_enrolment" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    perdiem_test_enrolments = ["not-an-id"]
  }

  expect_failures = [var.perdiem_test_enrolments]
}

run "staging_refuses_a_repeated_per_diem_test_enrolment" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    perdiem_test_enrolments = ["00000000-0000-7000-8000-000000000001", "00000000-0000-7000-8000-000000000001"]
  }

  expect_failures = [var.perdiem_test_enrolments]
}

run "staging_refuses_more_than_twenty_per_diem_test_enrolments" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    perdiem_test_enrolments = ["00000000-0000-7000-8000-000000000000", "00000000-0000-7000-8000-000000000001", "00000000-0000-7000-8000-000000000002", "00000000-0000-7000-8000-000000000003", "00000000-0000-7000-8000-000000000004", "00000000-0000-7000-8000-000000000005", "00000000-0000-7000-8000-000000000006", "00000000-0000-7000-8000-000000000007", "00000000-0000-7000-8000-000000000008", "00000000-0000-7000-8000-000000000009", "00000000-0000-7000-8000-000000000010", "00000000-0000-7000-8000-000000000011", "00000000-0000-7000-8000-000000000012", "00000000-0000-7000-8000-000000000013", "00000000-0000-7000-8000-000000000014", "00000000-0000-7000-8000-000000000015", "00000000-0000-7000-8000-000000000016", "00000000-0000-7000-8000-000000000017", "00000000-0000-7000-8000-000000000018", "00000000-0000-7000-8000-000000000019", "00000000-0000-7000-8000-000000000020"]
  }

  expect_failures = [var.perdiem_test_enrolments]
}

# T-2258: the one institution whose US account is an existing account at the bank is a staging setting. The default is null and passes no
# key at all; envs/prod has no such variable (apps/api/src/infra-contract.test.ts).
run "staging_passes_no_us_banking_sandbox_link_by_default" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker, module.jit] : alltrue([for k, m in svc : !contains(keys(m.environment), "US_BANKING_SANDBOX_LINK")])])
    error_message = "T-2258: with no link named no service is given the key"
  }
}

run "staging_passes_the_us_banking_sandbox_link_to_the_api_only" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets                 = ["il", "us"]
    us_banking_sandbox_link = "00000000-0000-7000-8000-000000000001:made-up_Holder-1"
  }

  assert {
    condition     = toset(keys(module.api)) == toset(["il", "us"]) && alltrue([for k, m in module.api : m.environment["US_BANKING_SANDBOX_LINK"] == "00000000-0000-7000-8000-000000000001:made-up_Holder-1"])
    error_message = "T-2258: every staging api container gets the link as it is written"
  }

  assert {
    condition     = alltrue([for svc in [module.worker, module.jit] : alltrue([for k, m in svc : !contains(keys(m.environment), "US_BANKING_SANDBOX_LINK")])])
    error_message = "T-2258: the worker and the authorisation service are not given the key"
  }
}

run "staging_accepts_a_us_banking_sandbox_link_with_a_64_character_holder" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    us_banking_sandbox_link = "00000000-0000-7000-8000-000000000001:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }

  assert {
    condition     = module.api["il"].environment["US_BANKING_SANDBOX_LINK"] == "00000000-0000-7000-8000-000000000001:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    error_message = "T-2258: a holder id of 64 characters is within the form the config accepts"
  }
}

run "staging_refuses_a_us_banking_sandbox_link_without_a_holder" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    us_banking_sandbox_link = "00000000-0000-7000-8000-000000000001"
  }

  expect_failures = [var.us_banking_sandbox_link]
}

run "staging_refuses_a_us_banking_sandbox_link_with_an_empty_holder" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    us_banking_sandbox_link = "00000000-0000-7000-8000-000000000001:"
  }

  expect_failures = [var.us_banking_sandbox_link]
}

run "staging_refuses_a_us_banking_sandbox_link_with_an_upper_case_institution" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    us_banking_sandbox_link = "0000000A-0000-7000-8000-000000000001:made-up"
  }

  expect_failures = [var.us_banking_sandbox_link]
}

run "staging_refuses_a_us_banking_sandbox_link_with_a_second_colon" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    us_banking_sandbox_link = "00000000-0000-7000-8000-000000000001:made:up"
  }

  expect_failures = [var.us_banking_sandbox_link]
}

run "staging_refuses_a_us_banking_sandbox_link_with_a_65_character_holder" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    us_banking_sandbox_link = "00000000-0000-7000-8000-000000000001:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }

  expect_failures = [var.us_banking_sandbox_link]
}

run "staging_refuses_a_us_banking_sandbox_link_with_text_before_the_institution" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    us_banking_sandbox_link = "x00000000-0000-7000-8000-000000000001:made-up"
  }

  expect_failures = [var.us_banking_sandbox_link]
}

# T-2093: the member app's web origin is passed to the api and the worker only when it is set. The default is empty and passes no key at all.
run "staging_passes_no_member_app_url_by_default" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets        = ["il", "us"]
    member_app_url = "" # staging's default (pinned in infra-contract.test.ts); this file's own value is for envs/prod
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker, module.jit] : alltrue([for k, m in svc : !contains(keys(m.environment), "MEMBER_APP_URL")])])
    error_message = "T-2093: with no member app origin set no service is given the key"
  }
}

run "staging_passes_the_member_app_url_to_api_and_worker" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets        = ["il", "us"]
    member_app_url = "https://app.staging.zuz.example"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : toset(keys(svc)) == toset(["il", "us"]) && alltrue([for k, m in svc : m.environment["MEMBER_APP_URL"] == "https://app.staging.zuz.example"])])
    error_message = "T-2093: every staging api and worker container gets the origin as it is written"
  }

  assert {
    condition     = alltrue([for k, m in module.jit : !contains(keys(m.environment), "MEMBER_APP_URL")])
    error_message = "T-2093: the authorisation service is not given the key"
  }
}

run "staging_refuses_a_member_app_url_over_http" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    member_app_url = "http://app.staging.zuz.example"
  }

  expect_failures = [var.member_app_url]
}

run "staging_refuses_a_member_app_url_with_a_path" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    member_app_url = "https://app.staging.zuz.example/welcome"
  }

  expect_failures = [var.member_app_url]
}

run "staging_refuses_a_member_app_url_with_a_trailing_slash" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    member_app_url = "https://app.staging.zuz.example/"
  }

  expect_failures = [var.member_app_url]
}

run "staging_refuses_a_member_app_url_with_a_wildcard" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    member_app_url = "https://*.staging.zuz.example"
  }

  expect_failures = [var.member_app_url]
}

# T-2187: the origins the links in a message open on. The console's is the host the console service answers on.
run "staging_passes_the_console_origin_to_api_and_worker" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
    domain  = "staging.zuz.example"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : toset(keys(svc)) == toset(["il", "us"]) && alltrue([for k, m in svc : m.environment["CONSOLE_WEB_ORIGIN"] == "https://console.staging.zuz.example"])])
    error_message = "T-2187: every staging api and worker container gets the console's origin"
  }

  assert {
    condition     = alltrue([for k, m in module.jit : !contains(keys(m.environment), "CONSOLE_WEB_ORIGIN")])
    error_message = "T-2187: the card decision service is not given the key"
  }
}

run "prod_passes_both_link_origins_to_api_and_worker" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets        = ["il", "us"]
    domain         = "zuz.example"
    member_app_url = "https://members.zuz.example"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : toset(keys(svc)) == toset(["il", "us"]) && alltrue([for k, m in svc : m.environment["MEMBER_APP_URL"] == "https://members.zuz.example" && m.environment["CONSOLE_WEB_ORIGIN"] == "https://console.zuz.example"])])
    error_message = "T-2187: every prod api and worker container gets both origins"
  }

  assert {
    condition     = alltrue([for k, m in module.jit : length(setintersection(keys(m.environment), ["MEMBER_APP_URL", "CONSOLE_WEB_ORIGIN"])) == 0])
    error_message = "T-2187: the card decision service is given neither key"
  }
}

run "prod_refuses_an_empty_member_app_url" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    member_app_url = ""
  }

  expect_failures = [var.member_app_url]
}

run "prod_refuses_a_member_app_url_over_http" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    member_app_url = "http://app.zuz.example"
  }

  expect_failures = [var.member_app_url]
}

run "prod_refuses_a_member_app_url_with_a_path" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    member_app_url = "https://app.zuz.example/welcome"
  }

  expect_failures = [var.member_app_url]
}

# T-2299: each environment states its bank binding, and prod states it whenever Crowded is chosen. The key goes to the api and worker only.
run "staging_refuses_a_live_bank_binding" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
    crowded_binding       = "live"
  }

  expect_failures = [var.crowded_binding]
}

run "prod_refuses_crowded_without_a_stated_binding" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
  }

  expect_failures = [terraform_data.crowded_funding_required]
}

run "prod_refuses_an_unknown_bank_binding" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
    crowded_binding       = "production"
  }

  expect_failures = [var.crowded_binding]
}

run "prod_passes_a_stated_live_binding_to_api_and_worker" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets               = ["il", "us"]
    provider_funding      = "crowded"
    crowded_ach_hold_days = 3
    crowded_binding       = "live"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker] : toset(keys(svc)) == toset(["il", "us"]) && alltrue([for m in values(svc) : m.environment["CROWDED_BINDING"] == "live"])])
    error_message = "T-2299: every prod api and worker container gets the binding as it is stated"
  }

  assert {
    condition     = length([for m in values(module.jit) : m if contains(keys(m.environment), "CROWDED_BINDING")]) == 0
    error_message = "T-2299: the card decision service is not given the binding"
  }
}

run "prod_passes_no_binding_without_crowded" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_funding = "sim"
    crowded_binding  = "live"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker, module.jit] : alltrue([for m in values(svc) : !contains(keys(m.environment), "CROWDED_BINDING")])])
    error_message = "T-2299: with funding on the simulator no service is given a binding"
  }
}

# T-2299: the markets whose institutions the one worker covers. Only the worker is given the key, and only where one market is built.
run "staging_passes_no_institution_markets_by_default" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker, module.jit] : alltrue([for m in values(svc) : !contains(keys(m.environment), "INSTITUTION_MARKETS")])])
    error_message = "T-2299: with no institution markets set no service is given the key"
  }
}

run "staging_passes_the_institution_markets_to_the_worker_only" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets             = ["il"]
    institution_markets = ["us", "il"]
  }

  assert {
    condition     = toset(keys(module.worker)) == toset(["il"]) && module.worker["il"].environment["INSTITUTION_MARKETS"] == "IL,US"
    error_message = "T-2299: the one worker gets both market codes, in the form its config reads"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.jit] : alltrue([for m in values(svc) : !contains(keys(m.environment), "INSTITUTION_MARKETS")])])
    error_message = "T-2299: neither the api nor the card decision service is given the key"
  }
}

run "staging_refuses_institution_markets_with_both_markets_built" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    markets             = ["il", "us"]
    institution_markets = ["il", "us"]
  }

  expect_failures = [terraform_data.institution_markets_one_worker]
}

run "staging_refuses_institution_markets_without_il" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    institution_markets = ["us"]
  }

  expect_failures = [var.institution_markets]
}

run "staging_refuses_an_unknown_institution_market" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    institution_markets = ["il", "fr"]
  }

  expect_failures = [var.institution_markets]
}

run "prod_passes_no_institution_markets_by_default" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets = ["il", "us"]
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.worker, module.jit] : alltrue([for m in values(svc) : !contains(keys(m.environment), "INSTITUTION_MARKETS")])])
    error_message = "T-2299: with no institution markets set no service is given the key"
  }
}

run "prod_passes_the_institution_markets_to_the_worker_only" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets             = ["il"]
    institution_markets = ["us", "il"]
  }

  assert {
    condition     = toset(keys(module.worker)) == toset(["il"]) && module.worker["il"].environment["INSTITUTION_MARKETS"] == "IL,US"
    error_message = "T-2299: the one worker gets both market codes, in the form its config reads"
  }

  assert {
    condition     = alltrue([for svc in [module.api, module.jit] : alltrue([for m in values(svc) : !contains(keys(m.environment), "INSTITUTION_MARKETS")])])
    error_message = "T-2299: neither the api nor the card decision service is given the key"
  }
}

run "prod_refuses_institution_markets_with_both_markets_built" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    markets             = ["il", "us"]
    institution_markets = ["il", "us"]
  }

  expect_failures = [terraform_data.institution_markets_one_worker]
}

run "prod_refuses_institution_markets_without_il" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    institution_markets = ["us"]
  }

  expect_failures = [var.institution_markets]
}

run "prod_refuses_an_unknown_institution_market" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    institution_markets = ["il", "fr"]
  }

  expect_failures = [var.institution_markets]
}
