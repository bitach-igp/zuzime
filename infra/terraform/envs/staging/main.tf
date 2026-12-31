# club-staging: the full stack with vendor sandboxes. Identical shape to prod, smaller sizes.
# Also hosts the per-PR preview environments (infra/preview), which read this root's exports
# from SSM Parameter Store.

locals {
  # T-1308: the CloudWatch Logs principal of the stack region (kms_logs).
  logs_service_principal = "logs.${var.region}.amazonaws.com"
  # T-1308: the network module defaults to us-east-1a/b/c, so the zones follow the stack region (three, as the module requires).
  availability_zones = [for s in ["a", "b", "c"] : "${var.region}${s}"]
  # T-0070: CI roles in club-shared. Staging's deploy role trusts the non-prod role (previews, deploy-web.yml), the prod role (the prod
  # gate reads staging's deploy record as it) and, T-0076, the staging-deploy role (deploy.yml on environment:staging from main alone,
  # which no pull-request job can assume); prod's trusts the prod role alone.
  env              = "staging"
  name             = "zuz-${local.env}"
  ci_role_arn      = "arn:aws:iam::${var.shared_account_id}:role/zuz-github-ci"
  ci_prod_role_arn = "arn:aws:iam::${var.shared_account_id}:role/zuz-github-ci-prod"
  # T-0076: the staging-deploy role in club-shared (modules/oidc). T-0089 makes it the only principal of zuz-deploy-record.
  staging_deploy_ci_role_arn = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/zuz-github-staging-deploy"
  # T-0094: the read-only plan role in club-shared (envs/shared, modules/oidc), the only principal staging's zuz-plan trusts.
  plan_role_arn = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/zuz-github-plan"
  # T-1482: the standing preview's role in club-shared (envs/shared, modules/oidc): preview-app.yml on main deploys infra/preview's
  # standing instance through zuz-deploy.
  preview_app_ci_role_arn = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/zuz-github-preview-app"
  tags = {
    Project     = "zuz"
    Environment = local.env
    ManagedBy   = "terraform"
  }

  hosts = {
    # T-1174: the public API host of the apps and the member token issuer. Phase 1 fronts the IL API with it (see the api rule below).
    api   = "api.${var.domain}"
    admin = "admin.${var.domain}"
    app   = "app.${var.domain}"
    # T-1178: the zone apex of this environment. The .well-known association files are fetched from it (no redirect), so it is an
    # alias of the web distribution beside app.<domain>.
    apex    = var.domain
    console = "console.${var.domain}"
  }

  # T-0069: the console's own way to the IL API. It resolves to the internal ALB (private addresses, inside the VPC only), so the
  # console's calls do not leave through the NAT gateway and re-enter the public ALB.
  internal_api_host = "api-il-internal.${var.domain}"

  # T-1500: the POST past the 8 KB body limit besides the roster import: a legal-text proposal (counsel's full text, both languages, up to 200 000
  # characters each in the API's contract, T-0065; owner decision T-0072: legal text is published only through the admin console). The console has
  # no page for it yet, so `/legal/documents` on the admin host is the path reserved for it (the card that builds the page must use it, or change
  # this line with it); the console forwards the text to the API's operation, whose path is pinned to the OpenAPI document by a test
  # (apps/admin/src/infra-contract.test.ts). No other console form can pass 8 KB in practice (see that test for the measurement).
  admin_legal_proposal_path_regex = "^/legal/documents$"
  api_legal_proposal_path_regex   = "^/v1/admin/legal/documents$"

  # One api, jit and worker service per market (T-0026): the same image with MARKET set, on the shared
  # database, KMS keys and secrets (party ids are unique across markets). `rule` offsets each market's
  # listener rule priorities so they never collide.
  #
  # Phase 1 builds only IL (var.markets, default ["il"]); US stays dormant until it is added to the set. The
  # table keeps each market's rule offset whether or not the market is built, so priorities never shift.
  markets = {
    for k, v in {
      il = { code = "IL", rule = 0 }
      us = { code = "US", rule = 1 }
    } : k => v if contains(tolist(var.markets), k)
  }
  # The MARKET codes of the markets built, for the alarms module's per-market metrics and widgets.
  market_codes = [for m in values(local.markets) : m.code]
  market_hosts = {
    for k, _ in local.markets : k => {
      api      = "api-${k}.${var.domain}"
      jit      = "jit-${k}.${var.domain}"
      webhooks = "webhooks-${k}.${var.domain}"
    }
  }
  # T-1174: the hosts each market's api listener rule matches. api.<domain> is an alias of the IL market for phase 1, so only IL's rule
  # also matches it (IL is always built: var.markets must contain it). Exposed as the api_host_headers output for the tests.
  api_host_headers = {
    for k, h in local.market_hosts : k => compact([h.api, k == "il" ? local.hosts.api : null])
  }
  # The admin app has a US market only when ADMIN_API_URL_US is set (T-1180), so the key exists only while US is built; it never
  # falls back to the IL API. A map(string), empty without us.
  admin_us_env = {
    for k, h in local.market_hosts : "ADMIN_API_URL_US" => "https://${h.api}/v1" if k == "us"
  }
  # The member token issuer names the club, not a host: both markets' APIs mint and accept the same tokens.
  token_issuer = "https://api.${var.domain}"

  database_url = "postgres://club_app@${module.rds.address}:${module.rds.port}/${module.rds.database_name}?sslmode=verify-full&sslrootcert=/app/db/certs/rds-global-bundle.pem"

  # The authorisation process connects as club_jit (T-0045): it can do what a decision does and nothing more (T-0064).

  jit_database_url = "postgres://club_jit@${module.rds.address}:${module.rds.port}/${module.rds.database_name}?sslmode=verify-full&sslrootcert=/app/db/certs/rds-global-bundle.pem"

  common_env = {
    NODE_ENV              = "production"
    APP_ENV               = local.env
    PROVIDER_MODE_DEFAULT = "sandbox"
    DATABASE_URL          = local.database_url
    AWS_REGION            = var.region
    TOKEN_ISSUER          = local.token_issuer
    JWT_SIGNING_KID       = "zuz-${local.env}-1"
    PORT                  = "3000"
    # The release tag the api and jit containers run, answered by GET /v1/status as x-zuz-version (T-0095).
    IMAGE_TAG = var.image_tag
    # Which vendor backs each marketplace and identity port (T-0042). `sim` until an operator opts in with a tfvars value;
    # a named adapter also maps its credential set from Secrets Manager below.
    PROVIDER_ESIM          = var.provider_esim
    PROVIDER_INSURANCE     = var.provider_insurance
    PROVIDER_ORG_IDP       = var.provider_org_idp
    PROVIDER_FEDERATED_IDP = var.provider_federated_idp
    # Funding is chosen on its own (sim or crowded, T-1480); each notification channel too (T-0041). Choosing crowded also binds
    # the member-account and banking ports, in funding_plain_env (api and worker only).
    PROVIDER_FUNDING      = var.provider_funding
    PROVIDER_NOTIFY_SMS   = var.provider_notify_sms
    PROVIDER_NOTIFY_EMAIL = var.provider_notify_email
    PROVIDER_NOTIFY_PUSH  = var.provider_notify_push
  }

  # T-1214: the passkey leg of the auth port runs the real WebAuthn adapter on staging (T-1213) so a store reviewer can create a passkey on the
  # review build. The relying-party id is the environment's domain, which the config refuses unless it is staging.zuzime.com (T-1212); the
  # origins are that site plus one android:apk-key-hash: entry per signing hash, none until the owner supplies them. Not for jit (it has no auth
  # routes) and not in prod, which keeps the simulated auth port and refuses to boot on it.
  auth_passkey_env = {
    PROVIDER_AUTH_PASSKEY = "webauthn"
    AUTH_RP_ID            = var.domain
    AUTH_ORIGINS          = join(",", concat(["https://${var.domain}"], [for h in var.auth_android_apk_key_hashes : "android:apk-key-hash:${h}"]))
  }

  # T-1497 (ADR-020 section 2, T-1506): the staff passkey binding runs the real WebAuthn adapter on the admin host, on every api and worker
  # container (never jit: it has no auth routes). The rpId is the admin host and the only origin is https://<rpId>; the config refuses any
  # other host for this environment at boot, so a domain other than the deployed one fails loudly.
  staff_auth_env = {
    STAFF_AUTH_PASSKEY = "webauthn"
    STAFF_AUTH_RP_ID   = local.hosts.admin
    STAFF_AUTH_ORIGIN  = "https://${local.hosts.admin}"
  }

  # T-1915: the one redirect address of Sign in with Apple and Google, registered at each. It is part of the `oidc` set, which the
  # config takes whole or not at all, so it is passed only with that choice, to the api and worker (never jit: it has no auth routes).
  social_env = { for k, v in { SOCIAL_CALLBACK_URL = "https://${local.hosts.api}/auth/social/callback" } : k => v if var.provider_federated_idp == "oidc" }

  # T-2186: the in-house events adapter on the api and worker, never jit. With `sim` no key is passed, so no task changes. AWS_REGION is in common_env.
  events_env = { for k, v in { PROVIDER_EVENTS = var.provider_events, EVENTS_SECRET_PREFIX = local.events_secret_prefix, EVENTS_SECRET_KMS_KEY_ID = module.kms_secrets.key_arn } : k => v if var.provider_events == "in-house" }
  # EVENTS_SECRET_KMS_KEY_ID is the key the task roles may use (module.secrets events_statements), so each secret is created under it.
  # One signing secret per endpoint, <prefix>/<endpoint id>. The task roles' grant and the permission boundary name this one pattern.
  events_secret_prefix = "zuz/${local.env}/webhooks"
  events_secret_arn    = "arn:${data.aws_partition.current.partition}:secretsmanager:${var.region}:${var.account_id}:secret:${local.events_secret_prefix}/*"
  secret_write_actions = [
    "secretsmanager:Create*", "secretsmanager:Delete*", "secretsmanager:Put*", "secretsmanager:Update*", "secretsmanager:Restore*", "secretsmanager:Rotate*",
    "secretsmanager:Cancel*", "secretsmanager:Replicate*", "secretsmanager:Remove*", "secretsmanager:Stop*", "secretsmanager:Tag*", "secretsmanager:Untag*",
  ]
  # The api and worker task roles' one inline policy: the send statements, and with `in-house` the events statements.
  task_policy_json = var.provider_events == "in-house" ? jsonencode({
    Version   = "2012-10-17"
    Statement = concat(flatten([for p in module.ses[*].task_policy_json : jsondecode(p).Statement]), module.secrets.events_statements)
  }) : one(module.ses[*].task_policy_json)

  common_secrets = {
    PGPASSWORD      = module.secrets.arns["db-app-password"]
    JWT_SIGNING_KEY = module.secrets.arns["jwt-signing-key"]
    PII_DATA_KEY    = module.secrets.arns["pii-data-key"]
    PII_INDEX_KEY   = module.secrets.arns["pii-index-key"]
    STAFF_JWKS      = module.secrets.arns["staff-jwks"]
  }
  # Same secrets, but the database password is the club_jit one.
  jit_secrets = merge(local.common_secrets, { PGPASSWORD = module.secrets.arns["db-jit-password"] })

  # Each adapter's whole credential set (T-0042). The process config refuses a partial set, so a set is mapped whole or not at all;
  # an ECS secret with no value would also stop a task from starting, so only the chosen adapter's containers are mapped.
  adapter_secrets = {
    airalo = tomap({
      AIRALO_BASE_URL      = module.secrets.arns["airalo-base-url"]
      AIRALO_CLIENT_ID     = module.secrets.arns["airalo-client-id"]
      AIRALO_CLIENT_SECRET = module.secrets.arns["airalo-client-secret"]
    })
    cover-genius = tomap({
      COVER_GENIUS_BASE_URL              = module.secrets.arns["cover-genius-base-url"]
      COVER_GENIUS_PARTNER_CODE          = module.secrets.arns["cover-genius-partner-code"]
      COVER_GENIUS_API_KEY               = module.secrets.arns["cover-genius-api-key"]
      COVER_GENIUS_API_SECRET            = module.secrets.arns["cover-genius-api-secret"]
      COVER_GENIUS_PRODUCTS              = module.secrets.arns["cover-genius-products"]
      COVER_GENIUS_LICENSED_ENTITY       = module.secrets.arns["cover-genius-licensed-entity"]
      COVER_GENIUS_COMMISSION_DISCLOSURE = module.secrets.arns["cover-genius-commission-disclosure"]
    })
    # ORG_SSO_DIRECTORIES (T-1142): JSON of institution id to WorkOS organisation and directory ids and the SCIM bearer; a human fills it.
    workos = tomap({
      WORKOS_CLIENT_ID      = module.secrets.arns["workos-client-id"]
      WORKOS_API_KEY        = module.secrets.arns["workos-api-key"]
      WORKOS_WEBHOOK_SECRET = module.secrets.arns["workos-webhook-secret"]
      ORG_SSO_DIRECTORIES   = module.secrets.arns["workos-org-directories"]
    })
    # Sign in with Apple and Google are offered together or not at all (auth.social.enabled): one set holds both.
    oidc = tomap({
      APPLE_CLIENT_ID      = module.secrets.arns["apple-client-id"]
      APPLE_TEAM_ID        = module.secrets.arns["apple-team-id"]
      APPLE_KEY_ID         = module.secrets.arns["apple-key-id"]
      APPLE_PRIVATE_KEY    = module.secrets.arns["apple-private-key"]
      GOOGLE_CLIENT_ID     = module.secrets.arns["google-client-id"]
      GOOGLE_CLIENT_SECRET = module.secrets.arns["google-client-secret"]
    })
    # T-1480: the five secrets of Crowded funding. They satisfy three sets of the config at once: the funding set (base url, token, funding
    # HMAC key), the member-account set (base url, token, member HMAC key) and the institution-banking set (base url, token, webhook secrets),
    # which PROVIDER_INSTITUTION_BANKING=crowded needs for webhooks to verify. The two HMAC keys are generated, 32+ characters and distinct from
    # each other and from both PII keys; the webhook secrets hold `new,old` during a rotation. Mapped only when provider_funding = "crowded".
    crowded = tomap({
      CROWDED_BASE_URL         = module.secrets.arns["crowded-base-url"]
      CROWDED_API_TOKEN        = module.secrets.arns["crowded-api-token"]
      CROWDED_WEBHOOK_SECRETS  = module.secrets.arns["crowded-webhook-secrets"]
      CROWDED_MEMBER_HMAC_KEY  = module.secrets.arns["crowded-member-hmac-key"]
      CROWDED_FUNDING_HMAC_KEY = module.secrets.arns["crowded-funding-hmac-key"]
    })
    twilio = tomap({
      TWILIO_ACCOUNT_SID = module.secrets.arns["twilio-account-sid"]
      TWILIO_AUTH_TOKEN  = module.secrets.arns["twilio-auth-token"]
      TWILIO_FROM_SMS    = module.secrets.arns["twilio-from-sms"]
      TWILIO_TEMPLATES   = module.secrets.arns["twilio-templates"]
    })
    postmark = tomap({
      POSTMARK_SERVER_TOKEN = module.secrets.arns["postmark-server-token"]
      POSTMARK_FROM         = module.secrets.arns["postmark-from"]
      POSTMARK_TEMPLATES    = module.secrets.arns["postmark-templates"]
    })
    expo = tomap({
      EXPO_ACCESS_TOKEN = module.secrets.arns["expo-access-token"]
      EXPO_TEMPLATES    = module.secrets.arns["expo-templates"]
    })
  }
  # T-1142: the one pilot mailbox for staff alerts (not a secret). Unset (null) passes no key, which the config reads as none.
  staff_alert_env = var.staff_alert_email == null ? tomap({}) : tomap({ STAFF_ALERT_EMAIL = var.staff_alert_email })
  # T-1902: enrolments named for per-diem testing, for the api and worker only, and only when some are named. Staging alone has this.
  perdiem_test_env = length(var.perdiem_test_enrolments) == 0 ? tomap({}) : tomap({ PERDIEM_TEST_ENROLMENTS = join(",", var.perdiem_test_enrolments) })
  # T-2258: the one institution whose US account is an existing account at the bank, for the api only, and only when set. Staging alone has this.
  us_banking_sandbox_env = var.us_banking_sandbox_link == null ? tomap({}) : tomap({ US_BANKING_SANDBOX_LINK = var.us_banking_sandbox_link })
  # T-2093: the member app's web origin, for the api and worker only, and only when set. The join, invite and assistant consent links use it.
  member_app_env = var.member_app_url == "" ? tomap({}) : tomap({ MEMBER_APP_URL = var.member_app_url })
  # T-2187: the console's https origin, on the host its service answers on, for the api and worker only. The staff invite links and the
  # staff sign-in return use it.
  console_origin_env = tomap({ CONSOLE_WEB_ORIGIN = "https://${local.hosts.console}" })
  # T-2299: the markets whose institutions the one worker covers, for the worker only, and only when some are named. The config reads upper-case codes.
  institution_markets_env = length(var.institution_markets) == 0 ? tomap({}) : tomap({ INSTITUTION_MARKETS = join(",", [for m in sort(var.institution_markets) : upper(m)]) })
  # T-1152: the AWS notification adapters (SES, End User Messaging SMS) sign with the task IAM role, so their sets are plain values, not
  # secrets, and pass as environment. A set is passed only for the chosen adapter; a null value is dropped, so a missing one reaches the
  # config as absent and the process refuses to boot naming the key. The configuration sets are optional and pass whenever set. The
  # authorisation service (jit) is not given these: it runs notify on sim.
  notify_plain_env = {
    for k, v in merge(
      var.provider_notify_email == "ses" ? tomap({
        SES_REGION    = var.ses_region
        SES_FROM      = var.ses_from
        SES_TEMPLATES = var.ses_templates
      }) : tomap({}),
      tomap({ SES_CONFIGURATION_SET = var.ses_configuration_set }),
      var.provider_notify_sms == "eum-sms" ? tomap({
        EUM_REGION               = var.eum_region
        EUM_ORIGINATION_IDENTITY = var.eum_origination_identity
        EUM_SMS_TEMPLATES        = var.eum_sms_templates
      }) : tomap({}),
      tomap({ EUM_CONFIGURATION_SET = var.eum_configuration_set }),
      tomap({
        SES_EVENTS_TOPIC_ARN = one(module.ses[*].ses_events_topic_arn)
        EUM_EVENTS_TOPIC_ARN = one(module.ses[*].eum_sms_events_topic_arn)
      }),
    ) : k => v if v != null
  }
  # T-1480: the hosted-load plain values of Crowded funding, passed only when provider_funding = "crowded" and only to the api and the
  # worker (jit runs funding on sim, where the config refuses the funding-only keys). Choosing crowded binds member-account and
  # institution-banking to Crowded too (the config refuses funding without them). The hold days have no default: a null is dropped and
  # terraform_data.crowded_funding_required refuses the plan. CROWDED_PAGE_TTL_MINUTES is 1440 (owner decision F2). Not passed:
  # CROWDED_NONPROFIT_CHAPTER_ID (hosted loads pay into the institution chapter).
  # T-2299: CROWDED_BINDING is the bank binding the environment states; it is the recorded mode only, apart from the base address and the token.
  funding_plain_env = {
    for k, v in(var.provider_funding == "crowded" ? tomap({
      PROVIDER_MEMBER_ACCOUNT      = "crowded"
      PROVIDER_INSTITUTION_BANKING = "crowded"
      CROWDED_ACH_HOLD_DAYS        = var.crowded_ach_hold_days == null ? null : tostring(var.crowded_ach_hold_days)
      CROWDED_BINDING              = var.crowded_binding
      CROWDED_PAGE_TTL_MINUTES     = "1440"
      CROWDED_REDIRECT_HOSTS       = join(",", [local.hosts.app, local.hosts.apex])
    }) : tomap({})) : k => v if v != null
  }
  provider_secrets = merge(
    var.provider_esim == "airalo" ? local.adapter_secrets["airalo"] : tomap({}),
    var.provider_insurance == "cover-genius" ? local.adapter_secrets["cover-genius"] : tomap({}),
    var.provider_org_idp == "workos" ? local.adapter_secrets["workos"] : tomap({}),
    var.provider_federated_idp == "oidc" ? local.adapter_secrets["oidc"] : tomap({}),
    var.provider_funding == "crowded" ? local.adapter_secrets["crowded"] : tomap({}),
    var.provider_notify_sms == "twilio" ? local.adapter_secrets["twilio"] : tomap({}),
    var.provider_notify_email == "postmark" ? local.adapter_secrets["postmark"] : tomap({}),
    var.provider_notify_push == "expo" ? local.adapter_secrets["expo"] : tomap({}),
  )

}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
  assume_role {
    role_arn     = "arn:aws:iam::${var.account_id}:role/${var.assume_role_name}"
    session_name = "terraform-${local.env}"
  }
  default_tags {
    tags = local.tags
  }
}

provider "aws" {
  alias               = "dr"
  region              = var.dr_region
  allowed_account_ids = [var.account_id]
  assume_role {
    role_arn     = "arn:aws:iam::${var.account_id}:role/${var.assume_role_name}"
    session_name = "terraform-${local.env}-dr"
  }
  default_tags {
    tags = local.tags
  }
}

# Amazon SES is regional (T-1153): the identity lives in ses_region, the region the adapter sends from, which need not be the stack region.
provider "aws" {
  alias               = "ses"
  region              = coalesce(var.ses_region, var.region)
  allowed_account_ids = [var.account_id]
  assume_role {
    role_arn     = "arn:aws:iam::${var.account_id}:role/${var.assume_role_name}"
    session_name = "terraform-${local.env}-ses"
  }
  default_tags {
    tags = local.tags
  }
}

# CloudFront's edge (T-1307): AWS takes a CloudFront viewer certificate from ACM only in us-east-1 and creates a CLOUDFRONT-scope WAF
# web ACL only there, whatever region the stack runs in. That is a fixed AWS requirement, so var.edge_region defaults to us-east-1
# and refuses anything else. Same account, role and tags as the default provider.
provider "aws" {
  alias               = "edge"
  region              = var.edge_region
  allowed_account_ids = [var.account_id]
  assume_role {
    role_arn     = "arn:aws:iam::${var.account_id}:role/${var.assume_role_name}"
    session_name = "terraform-${local.env}-edge"
  }
  default_tags {
    tags = local.tags
  }
}

# Route 53 lives in club-shared; the caller's own credentials (CI role or an operator's
# Identity Center session) write records there.
provider "aws" {
  alias               = "dns"
  region              = var.region
  allowed_account_ids = [var.shared_account_id]
}

data "aws_partition" "current" {}

# ---- account guard rails -----------------------------------------------------------------------

resource "aws_s3_account_public_access_block" "this" {
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ---- KMS ---------------------------------------------------------------------------------------

module "kms_rds" {
  source      = "../../modules/kms"
  name        = "${local.name}-rds"
  description = "RDS storage, Performance Insights and the managed master secret"
}

module "kms_secrets" {
  source      = "../../modules/kms"
  name        = "${local.name}-secrets"
  description = "Secrets Manager"
}

module "kms_s3" {
  source      = "../../modules/kms"
  name        = "${local.name}-s3"
  description = "Application S3 buckets"
  # The static web site's bucket is SSE-KMS with this key: CloudFront (Origin Access Control) must be allowed to decrypt it, or every
  # GET is denied (T-0048). Scoped to that one distribution by ARN; no cycle, because the distribution depends on the bucket, not on
  # the bucket's encryption configuration that names this key.
  cloudfront_distribution_arns = [module.web.distribution_arn]
}

module "kms_logs" {
  source             = "../../modules/kms"
  name               = "${local.name}-logs"
  description        = "CloudWatch log groups"
  service_principals = [local.logs_service_principal, "delivery.logs.amazonaws.com"]
}

module "kms_backup" {
  source      = "../../modules/kms"
  name        = "${local.name}-backup"
  description = "AWS Backup vault"
}

module "kms_backup_dr" {
  source      = "../../modules/kms"
  name        = "${local.name}-backup-dr"
  description = "AWS Backup vault in the DR region"
  providers = {
    aws = aws.dr
  }
}

# ---- logging bucket, network, certificates -----------------------------------------------------

module "logs_bucket" {
  source = "../../modules/log-bucket"
  name   = "${local.name}-logs-${var.account_id}"

  access_log_prefixes = [local.name, "${local.name}-internal"] # T-2185: module.alb and module.internal_alb
}

module "network" {
  source             = "../../modules/network"
  availability_zones = local.availability_zones
  name               = local.name
  cidr               = "10.10.0.0/16"
  single_nat_gateway = var.single_nat_gateway
  log_kms_key_arn    = module.kms_logs.key_arn

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

resource "aws_acm_certificate" "this" {
  domain_name               = var.domain
  subject_alternative_names = ["*.${var.domain}"]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "acm_validation" {
  provider = aws.dns
  for_each = {
    for o in aws_acm_certificate.this.domain_validation_options : o.domain_name => {
      name   = o.resource_record_name
      record = o.resource_record_value
      type   = o.resource_record_type
    }
  }

  zone_id         = var.hosted_zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "this" {
  certificate_arn         = aws_acm_certificate.this.arn
  validation_record_fqdns = [for r in aws_route53_record.acm_validation : r.fqdn]
}

# The same names again in us-east-1, for CloudFront alone (T-1307); the ALBs keep the regional certificate above.
# ACM's DNS validation token is per domain and account and "works for any AWS Region" (ACM user guide, DNS validation), so this
# certificate validates through the records above and plans no second set.
data "aws_region" "edge" {
  provider = aws.edge
}

resource "aws_acm_certificate" "edge" {
  provider                  = aws.edge
  domain_name               = var.domain
  subject_alternative_names = ["*.${var.domain}"]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = data.aws_region.edge.name == "us-east-1"
      error_message = "CloudFront takes certificates and CLOUDFRONT-scope WAF only in us-east-1: the edge certificate must be made by the aws.edge provider there."
    }

    # It validates through the regional certificate's records, so ACM must ask for the same ones; a mismatch fails here at apply
    # instead of waiting out aws_acm_certificate_validation.edge's timeout.
    postcondition {
      condition     = toset([for o in self.domain_validation_options : o.resource_record_name]) == toset([for o in aws_acm_certificate.this.domain_validation_options : o.resource_record_name])
      error_message = "The edge certificate's DNS validation records differ from the regional certificate's, which aws_route53_record.acm_validation writes."
    }
  }
}

resource "aws_acm_certificate_validation" "edge" {
  provider                = aws.edge
  certificate_arn         = aws_acm_certificate.edge.arn
  validation_record_fqdns = [for r in aws_route53_record.acm_validation : r.fqdn]
}

# ---- secrets and database ----------------------------------------------------------------------

module "secrets" {
  source            = "../../modules/secrets"
  prefix            = "zuz/${local.env}"
  kms_key_arn       = module.kms_secrets.key_arn
  region            = var.region
  events_secret_arn = var.provider_events == "in-house" ? local.events_secret_arn : null
  names = [
    "db-app-password",
    "db-jit-password",
    "db-readonly-password",
    "db-migrator-password",
    "jwt-signing-key",
    "crowded-base-url",
    "crowded-api-token",
    "crowded-webhook-secrets",
    "crowded-member-hmac-key",
    "crowded-funding-hmac-key",
    "twilio-account-sid",
    "twilio-auth-token",
    "twilio-from-sms",
    "twilio-templates",
    "postmark-server-token",
    "postmark-from",
    "postmark-templates",
    "expo-access-token",
    "expo-templates",
    "provider-webhook-secrets",
    "airalo-base-url",
    "airalo-client-id",
    "airalo-client-secret",
    "cover-genius-base-url",
    "cover-genius-partner-code",
    "cover-genius-api-key",
    "cover-genius-api-secret",
    "cover-genius-products",
    "cover-genius-licensed-entity",
    "cover-genius-commission-disclosure",
    "workos-client-id",
    "workos-api-key",
    "workos-webhook-secret",
    "workos-org-directories",
    "apple-client-id",
    "apple-team-id",
    "apple-key-id",
    "apple-private-key",
    "google-client-id",
    "google-client-secret",
    "pii-data-key",
    "pii-index-key",
    "staff-jwks",
    "admin-api-signing-key",
  ]
}

module "rds" {
  source              = "../../modules/rds"
  name                = local.name
  vpc_id              = module.network.vpc_id
  subnet_ids          = module.network.database_subnet_ids
  kms_key_arn         = module.kms_rds.key_arn
  instance_class      = var.db_instance_class
  create_read_replica = var.create_read_replica
  multi_az            = var.db_multi_az # T-1540: false in staging; prod keeps the module default (true)
  deletion_protection = var.deletion_protection
  skip_final_snapshot = !var.deletion_protection

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

# ---- database preparation (T-0044) ---------------------------------------------------------------
# A one-off task inside the VPC: roles, the service roles' passwords and grants, then every schema. Deploys run it before the
# services roll (T-0050); see docs/setup/database.md.
module "migrate" {
  source                = "../../modules/migrate-task"
  name                  = "${local.name}-migrate"
  vpc_id                = module.network.vpc_id
  subnet_ids            = module.network.private_subnet_ids
  vpc_cidr              = module.network.vpc_cidr
  s3_prefix_list_id     = module.network.s3_prefix_list_id # T-1545
  image                 = "${var.ecr_registry}/zuz/migrate@${var.image_digests["migrate"]}"
  rds_security_group_id = module.rds.security_group_id
  rds_address           = module.rds.address
  rds_port              = module.rds.port
  database_name         = module.rds.database_name
  master_secret_arn     = module.rds.master_user_secret_arn
  secrets = {
    DB_APP_PASSWORD      = module.secrets.arns["db-app-password"]
    DB_JIT_PASSWORD      = module.secrets.arns["db-jit-password"]
    DB_READONLY_PASSWORD = module.secrets.arns["db-readonly-password"]
    DB_MIGRATOR_PASSWORD = module.secrets.arns["db-migrator-password"]
  }
  rds_kms_key_arn     = module.kms_rds.key_arn
  secret_kms_key_arns = [module.kms_secrets.key_arn]
  log_kms_key_arn     = module.kms_logs.key_arn

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

# ---- Amazon SES (T-1153) -----------------------------------------------------------------------
# The sending identity for var.domain (Easy DKIM, custom MAIL FROM mail.<domain>, a configuration set) and the inline policy that lets the
# api and worker task roles send: ses:SendEmail on the identity and configuration set, sms-voice:SendTextMessage on eum_send_resource_arns,
# nothing else. The authorisation service (jit) is never given it. Off until an operator sets ses_enabled; nothing applies until an
# operator runs terraform. The DNS records live in the zone in club-shared: copy output ses_identity into envs/shared (docs/setup/notify-aws.md).
# T-1172: the identity is created in the region of the `ses` provider, coalesce(var.ses_region, var.region), while the adapter's SES_REGION
# comes from var.ses_region alone (notify_plain_env). Left unset they differ: the identity lands in the stack region and the process
# refuses to boot naming the missing key, or sends from the wrong region. So ses_enabled refuses to plan without ses_region, which makes
# the two the same value. Off (ses_enabled = false) it checks nothing.
resource "terraform_data" "ses_region_required" {
  lifecycle {
    precondition {
      condition     = !var.ses_enabled || try(trimspace(var.ses_region) != "", false)
      error_message = "ses_enabled = true needs ses_region set (not null or empty): the SES identity is created in ses_region and the adapter's SES_REGION is read from it, so the two must name the same region."
    }
    precondition {
      condition     = var.delivery_events == null || (var.ses_enabled && var.provider_notify_email == "ses" && var.ses_configuration_set == local.name)
      error_message = "delivery_events needs ses_enabled, provider_notify_email = ses and ses_configuration_set = the environment's own name (the configuration set module.ses creates and puts the event destination on): the api refuses SES_EVENTS_TOPIC_ARN without its provider and configuration set."
    }
  }
}

# T-1480: provider_funding = "crowded" needs the ACH hold days (CROWDED_ACH_HOLD_DAYS has no default in the config and the process refuses to boot
# without it), and the hold days mean nothing without Crowded funding (the config refuses them there). Required version stays >= 1.7, so
# the cross-variable checks are preconditions, as for ses_region_required.
resource "terraform_data" "crowded_funding_required" {
  lifecycle {
    precondition {
      condition     = var.provider_funding != "crowded" || var.crowded_ach_hold_days != null
      error_message = "provider_funding = crowded needs crowded_ach_hold_days (a whole number from 1 to 10, no default): the process refuses to boot without CROWDED_ACH_HOLD_DAYS."
    }
    precondition {
      condition     = var.crowded_ach_hold_days == null || var.provider_funding == "crowded"
      error_message = "crowded_ach_hold_days is set but provider_funding is not crowded: the config refuses CROWDED_ACH_HOLD_DAYS unless PROVIDER_FUNDING=crowded."
    }
  }
}

# T-2299: with both markets built each worker covers its own market, so naming the institution markets there would have two workers cover one
# institution.
resource "terraform_data" "institution_markets_one_worker" {
  lifecycle {
    precondition {
      condition     = length(var.institution_markets) == 0 || length(var.markets) == 1
      error_message = "institution_markets is for an environment that builds one market: with both built, each worker covers its own."
    }
  }
}

module "ses" {
  source            = "../../modules/ses"
  count             = var.ses_enabled ? 1 : 0
  providers         = { aws = aws.ses }
  name              = local.name
  domain            = var.domain
  sms_resource_arns = var.eum_send_resource_arns
  # T-1428: the event destination, topics and (second apply) subscriptions; the alarms notify the tickets topic.
  delivery_events = var.delivery_events == null ? null : {
    endpoint_base_url = var.delivery_events.endpoint_base_url
    # A name or an ARN: the module builds the ARN aws:SourceArn needs (in eum_region). No SMS topic without the eum-sms adapter, which T-1426 refuses an ARN without.
    eum_configuration_set = var.provider_notify_sms == "eum-sms" ? var.eum_configuration_set : null
    eum_region            = var.eum_region
    kms_key_arn           = var.delivery_events.kms_key_arn
    subscribe             = var.delivery_events.subscribe
  }
  alarm_topic_arn = module.alarms.tickets_topic_arn
}

output "ses_identity" {
  description = "Publish this in the zone: copy it into envs/shared ses_identities under the key for this environment. Null while ses_enabled is false."
  value       = one(module.ses[*].dns)
}

# ---- compute -----------------------------------------------------------------------------------

resource "aws_ecs_cluster" "this" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_ecs_cluster_capacity_providers" "this" {
  cluster_name       = aws_ecs_cluster.this.name
  capacity_providers = ["FARGATE"]
  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
}

module "alb" {
  source              = "../../modules/alb"
  name                = local.name
  vpc_id              = module.network.vpc_id
  vpc_cidr            = module.network.vpc_cidr
  subnet_ids          = module.network.public_subnet_ids
  certificate_arn     = aws_acm_certificate_validation.this.certificate_arn
  access_logs_bucket  = module.logs_bucket.bucket_name
  log_kms_key_arn     = module.kms_logs.key_arn
  deletion_protection = var.deletion_protection
  webhook_listener    = length(var.webhook_provider_cidrs) == 0 ? null : { allowed_cidrs = var.webhook_provider_cidrs }

  # T-0068: the console's roster import (up to 900 KB) is a body over 8 KB the WAF lets through; it calls the IL API host (CONSOLE_API_URL).
  # T-1500: the admin console's legal-text proposals (counsel's full text, up to 2 x 200 000 characters in the API's contract, T-0065) are the
  # other: a POST to the console's own path on the admin host, which crosses this ALB's WAF between the browser and the console.
  large_body_routes = [
    { host = local.market_hosts["il"].api, path_regex = "^/v1/institutions/[0-9a-f-]+/rosters$" },
    { host = local.hosts.admin, path_regex = local.admin_legal_proposal_path_regex },
  ]

  # T-1500 (owner answer 8, no VPN): the admin console is public on this ALB, so its host has a tighter per-address limit on /auth/ and an
  # optional country allow-list (var.admin_allowed_countries, default none).
  admin_host_rules = {
    host               = local.hosts.admin
    auth_per_5_minutes = 100
    countries          = var.admin_allowed_countries
  }
}

# T-0069: the console-to-API hop. An internal ALB (private subnets, reachable from inside the VPC only) forwards to the IL API service, so the
# console's requests never pass the NAT gateway or the public ALB: the API sees the staff member's address (the console forwards it, the ALB
# appends the console task's private address, which the API skips) and the public WAF's per-IP limit is not shared by every console call.
# The WAF here is per console task address, so its limit is raised (the staff members behind it are authenticated and the public ALB's
# limit, which stops the internet, is untouched). The roster import's exemption (T-0068) is repeated for this host.
module "internal_alb" {
  source                   = "../../modules/alb"
  name                     = "${local.name}-internal"
  internal                 = true
  vpc_id                   = module.network.vpc_id
  vpc_cidr                 = module.network.vpc_cidr
  subnet_ids               = module.network.private_subnet_ids
  certificate_arn          = aws_acm_certificate_validation.this.certificate_arn
  access_logs_bucket       = module.logs_bucket.bucket_name
  log_kms_key_arn          = module.kms_logs.key_arn
  deletion_protection      = var.deletion_protection
  rate_limit_per_5_minutes = 100000
  # T-1133: every request here comes from a console task's address, so a per-IP SSO limit would be shared by all staff: off. The SSO rules
  # sit on the public ALB, which the browser reaches directly.
  sso_rate_limits = null
  # T-2297: the public join operations reach the API through the public ALB only, so their per-IP limit is off here for the same reason.
  join_rate_limits = null

  # The trust boundary (T-0069): the API believes the client address the sender forwards, so only the two consoles' security groups may connect, not
  # the VPC (anything else inside it could forge x-forwarded-for). T-1497: the admin console is the second sender: its staff ceremonies
  # (a console assertion or a staff token, T-1485) carry the forwarded browser address the API counts, which they would not if the calls left
  # through the NAT gateway (every staff member would count as one address).
  allowed_security_group_ids = [module.console.security_group_id, module.admin.security_group_id]
  # T-0068: the roster import. T-1500: the API's legal-text proposal, which the admin console forwards from its own request (see the public ALB).
  large_body_routes = [
    { host = local.internal_api_host, path_regex = "^/v1/institutions/[0-9a-f-]+/rosters$" },
    { host = local.internal_api_host, path_regex = local.api_legal_proposal_path_regex },
  ]
}

module "api" {
  source                     = "../../modules/ecs-service"
  for_each                   = local.markets
  name                       = "${local.name}-api-${each.key}"
  cluster_arn                = aws_ecs_cluster.this.arn
  cluster_name               = aws_ecs_cluster.this.name
  vpc_id                     = module.network.vpc_id
  subnet_ids                 = module.network.private_subnet_ids
  image                      = "${var.ecr_registry}/zuz/api@${var.image_digests["api"]}"
  cpu                        = 1024
  memory                     = 2048
  desired_count              = 2
  min_capacity               = 2
  max_capacity               = 8
  environment                = merge(local.common_env, { SERVICE_ROLE = "api", MARKET = each.value.code }, local.social_env, local.events_env, local.auth_passkey_env, local.staff_auth_env, local.staff_alert_env, local.perdiem_test_env, local.us_banking_sandbox_env, local.member_app_env, local.console_origin_env, local.funding_plain_env, local.notify_plain_env)
  secrets                    = merge(local.common_secrets, { PROVIDER_WEBHOOK_SECRETS = module.secrets.arns["provider-webhook-secrets"] }, local.provider_secrets)
  secret_kms_key_arns        = [module.kms_secrets.key_arn]
  database_access            = true
  database_security_group_id = module.rds.security_group_id
  task_policy_json           = local.task_policy_json
  log_kms_key_arn            = module.kms_logs.key_arn
  ingress = {
    listener_arn          = module.alb.https_listener_arn
    alb_security_group_id = module.alb.security_group_id
    # T-1174: api-<market>.<domain>, and for IL also api.<domain> (local.api_host_headers).
    host_headers      = local.api_host_headers[each.key]
    priority          = 10 + each.value.rule
    health_check_path = "/v1/status"
  }
  # T-1544: the IL service also serves the internal ALB (aws_lb_listener_rule.api_internal below) from a target group of its own: one target
  # group can belong to one load balancer, and this service's other group is on the public ALB.
  internal_target_group = each.key == "il" ? { health_check_path = "/v1/status" } : null

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

# The IL API service also takes the console's calls from the internal ALB (T-1544): a listener rule that forwards to the service's second
# target group (module.api["il"].internal_target_group_arn; the service registers its tasks in both, and a group can belong to only one load
# balancer), and the task security group admits that ALB (the module's own rule admits the public one). The container port is the
# ecs-service module's default.
resource "aws_lb_listener_rule" "api_internal" {
  listener_arn = module.internal_alb.https_listener_arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = module.api["il"].internal_target_group_arn
  }

  condition {
    host_header {
      values = [local.internal_api_host]
    }
  }
}

resource "aws_vpc_security_group_ingress_rule" "api_il_from_internal_alb" {
  security_group_id            = module.api["il"].security_group_id
  description                  = "Container port from the internal load balancer (calls from the console)"
  referenced_security_group_id = module.internal_alb.security_group_id
  from_port                    = 3000
  to_port                      = 3000
  ip_protocol                  = "tcp"
}

# Provider webhooks arrive on the dedicated listener and land on the api target group.
# Each market's providers post to that market's host, so its own api service verifies and applies them.
resource "aws_lb_listener_rule" "webhooks" {
  for_each = length(var.webhook_provider_cidrs) == 0 ? {} : local.markets

  listener_arn = module.alb.webhook_listener_arn
  priority     = 10 + each.value.rule

  action {
    type             = "forward"
    target_group_arn = module.api[each.key].target_group_arn
  }

  condition {
    host_header {
      values = [local.market_hosts[each.key].webhooks]
    }
  }

  condition {
    path_pattern {
      values = ["/webhooks/*"]
    }
  }
}

# The jit service runs the api image with the jit entrypoint, so its image is zuz/api by the api digest (T-0088: image_digests is keyed
# by repository, never by service).
module "jit" {
  source        = "../../modules/ecs-service"
  for_each      = local.markets
  name          = "${local.name}-jit-${each.key}"
  cluster_arn   = aws_ecs_cluster.this.arn
  cluster_name  = aws_ecs_cluster.this.name
  vpc_id        = module.network.vpc_id
  subnet_ids    = module.network.private_subnet_ids
  image         = "${var.ecr_registry}/zuz/api@${var.image_digests["api"]}"
  cpu           = 1024
  memory        = 2048
  desired_count = 2
  min_capacity  = 2
  max_capacity  = 6
  # The authorisation path never calls a marketplace or identity vendor: it runs those ports on `sim` and is mapped none of their secrets.
  environment                = merge(local.common_env, { SERVICE_ROLE = "jit", MARKET = each.value.code, DATABASE_URL = local.jit_database_url, PROVIDER_ESIM = "sim", PROVIDER_INSURANCE = "sim", PROVIDER_ORG_IDP = "sim", PROVIDER_FEDERATED_IDP = "sim", PROVIDER_FUNDING = "sim", PROVIDER_NOTIFY_SMS = "sim", PROVIDER_NOTIFY_EMAIL = "sim", PROVIDER_NOTIFY_PUSH = "sim" })
  secrets                    = local.jit_secrets
  secret_kms_key_arns        = [module.kms_secrets.key_arn]
  database_access            = true
  database_security_group_id = module.rds.security_group_id
  log_kms_key_arn            = module.kms_logs.key_arn
  ingress = {
    listener_arn          = module.alb.https_listener_arn
    alb_security_group_id = module.alb.security_group_id
    host_headers          = [local.market_hosts[each.key].jit]
    priority              = 20 + each.value.rule
    health_check_path     = "/v1/status" # the API serves no /healthz; the status route is on the jit role (T-0063)
  }

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

module "worker" {
  source                     = "../../modules/ecs-service"
  for_each                   = local.markets
  name                       = "${local.name}-worker-${each.key}"
  cluster_arn                = aws_ecs_cluster.this.arn
  cluster_name               = aws_ecs_cluster.this.name
  vpc_id                     = module.network.vpc_id
  subnet_ids                 = module.network.private_subnet_ids
  image                      = "${var.ecr_registry}/zuz/worker@${var.image_digests["worker"]}"
  cpu                        = 512
  memory                     = 1024
  desired_count              = 2
  min_capacity               = 2
  max_capacity               = 6
  environment                = merge(local.common_env, { SERVICE_ROLE = "worker", MARKET = each.value.code }, local.social_env, local.events_env, local.auth_passkey_env, local.staff_auth_env, local.staff_alert_env, local.perdiem_test_env, local.member_app_env, local.console_origin_env, local.institution_markets_env, local.funding_plain_env, local.notify_plain_env)
  secrets                    = merge(local.common_secrets, local.provider_secrets)
  secret_kms_key_arns        = [module.kms_secrets.key_arn]
  database_access            = true
  database_security_group_id = module.rds.security_group_id
  task_policy_json           = local.task_policy_json
  log_kms_key_arn            = module.kms_logs.key_arn

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

module "admin" {
  source        = "../../modules/ecs-service"
  name          = "${local.name}-admin"
  cluster_arn   = aws_ecs_cluster.this.arn
  cluster_name  = aws_ecs_cluster.this.name
  vpc_id        = module.network.vpc_id
  subnet_ids    = module.network.private_subnet_ids
  image         = "${var.ecr_registry}/zuz/admin@${var.image_digests["admin"]}"
  cpu           = 512
  memory        = 1024
  desired_count = 1
  min_capacity  = 1
  max_capacity  = 2
  # Everything the console reads in `api` mode (T-0914; apps/admin/src/config.ts): club-wide data from the
  # IL API, bindings from both (T-0913). No IP gate and no VPN list (T-1499): the passkey sign-in decides.
  environment = merge(local.admin_us_env, {
    NODE_ENV              = "production"
    APP_ENV               = local.env
    ADMIN_ENVIRONMENT     = "staging"
    ADMIN_BASE_URL        = "https://${local.hosts.admin}"
    ADMIN_DATA            = "api"
    ADMIN_API_URL_IL      = "https://${local.internal_api_host}/v1" # internal ALB, not the public host (T-1497); US stays public
    ADMIN_API_SIGNING_KID = "zuz-${local.env}-admin-1"
  })
  secrets = {
    ADMIN_API_SIGNING_KEY = module.secrets.arns["admin-api-signing-key"]
  }
  secret_kms_key_arns = [module.kms_secrets.key_arn]
  log_kms_key_arn     = module.kms_logs.key_arn
  # T-1544: the service's group keeps its own name, "-admin-svc" (an ALB's group is named after the ALB and EC2 allows one group per name in a
  # VPC; T-1500 removed the internal admin ALB, the name stays so the group is not replaced).
  security_group_name = "${local.name}-admin-svc"
  ingress = {
    # T-1500: the public ALB's HTTPS listener (and its WAF), no longer an internal ALB behind a VPN.
    listener_arn          = module.alb.https_listener_arn
    alb_security_group_id = module.alb.security_group_id
    host_headers          = [local.hosts.admin]
    priority              = 40
    health_check_path     = "/healthz"
  }

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

# The institution console (T-0047): a Next server app, so it runs as a service, not from a bucket. It is
# reached by institution staff, who are not on the VPN, so it sits on the public ALB (and its WAF) at its
# own host. It holds no database credential and no secret: it signs in through the IL API with the staff
# member's own tokens. Its host is the only one on this listener that is not an API host.
module "console" {
  source        = "../../modules/ecs-service"
  name          = "${local.name}-console"
  cluster_arn   = aws_ecs_cluster.this.arn
  cluster_name  = aws_ecs_cluster.this.name
  vpc_id        = module.network.vpc_id
  subnet_ids    = module.network.private_subnet_ids
  image         = "${var.ecr_registry}/zuz/console@${var.image_digests["console"]}"
  cpu           = 512
  memory        = 1024
  desired_count = 2
  min_capacity  = 2
  max_capacity  = 4
  environment = {
    NODE_ENV            = "production"
    APP_ENV             = local.env
    CONSOLE_ENVIRONMENT = "staging"
    CONSOLE_API_URL     = "https://${local.internal_api_host}/v1" # internal ALB, not the public host (T-0069)
  }
  log_kms_key_arn = module.kms_logs.key_arn
  ingress = {
    listener_arn          = module.alb.https_listener_arn
    alb_security_group_id = module.alb.security_group_id
    host_headers          = [local.hosts.console]
    priority              = 30
    health_check_path     = "/healthz"
  }

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-0039
}

resource "aws_vpc_security_group_ingress_rule" "db_from_services" {
  for_each = merge(
    { for k, m in module.api : "api-${k}" => m.security_group_id },
    { for k, m in module.jit : "jit-${k}" => m.security_group_id },
    { for k, m in module.worker : "worker-${k}" => m.security_group_id },
  )

  security_group_id            = module.rds.security_group_id
  description                  = "Postgres from ${each.key}"
  referenced_security_group_id = each.value
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

# The single-market services became the IL ones (T-0026); state moves instead of a destroy and create.
moved {
  from = module.api
  to   = module.api["il"]
}

moved {
  from = module.jit
  to   = module.jit["il"]
}

moved {
  from = module.worker
  to   = module.worker["il"]
}

moved {
  from = aws_lb_listener_rule.webhooks[0]
  to   = aws_lb_listener_rule.webhooks["il"]
}

moved {
  from = aws_vpc_security_group_ingress_rule.db_from_services["api"]
  to   = aws_vpc_security_group_ingress_rule.db_from_services["api-il"]
}

moved {
  from = aws_vpc_security_group_ingress_rule.db_from_services["jit"]
  to   = aws_vpc_security_group_ingress_rule.db_from_services["jit-il"]
}

moved {
  from = aws_vpc_security_group_ingress_rule.db_from_services["worker"]
  to   = aws_vpc_security_group_ingress_rule.db_from_services["worker-il"]
}

# ---- web apps ----------------------------------------------------------------------------------

module "web" {
  source = "../../modules/cloudfront-waf"
  providers = {
    aws      = aws
    aws.edge = aws.edge
  }
  name                              = "${local.name}-web"
  bucket_name                       = "${local.name}-web-${var.account_id}"
  domain_names                      = [local.hosts.app, local.hosts.apex]
  certificate_arn                   = aws_acm_certificate_validation.edge.certificate_arn
  kms_key_arn                       = module.kms_s3.key_arn
  s3_access_log_bucket              = module.logs_bucket.bucket_name
  cloudfront_log_bucket_domain_name = module.logs_bucket.bucket_domain_name
}

# ---- DNS ---------------------------------------------------------------------------------------

resource "aws_route53_record" "alb" {
  provider = aws.dns
  for_each = toset(flatten([for h in values(local.market_hosts) : values(h)]))

  zone_id = var.hosted_zone_id
  name    = each.key
  type    = "A"
  alias {
    name                   = module.alb.dns_name
    zone_id                = module.alb.zone_id
    evaluate_target_health = true
  }
}

# T-1174: api.<domain> resolves to the public ALB, whose IL api rule also matches it. Its own resource, so the per-market records'
# keys stay as they are. The ACM certificate's *.<domain> SAN already covers it. The WAF large-body exemption names api-il only:
# a roster import over 8 KB through api.<domain> is not exempt (admin uses the IL host and the console the internal one; mobile and web do not import rosters).
resource "aws_route53_record" "api_public" {
  provider = aws.dns

  zone_id = var.hosted_zone_id
  name    = local.hosts.api
  type    = "A"
  alias {
    name                   = module.alb.dns_name
    zone_id                = module.alb.zone_id
    evaluate_target_health = true
  }
}

resource "aws_route53_record" "api_internal" {
  provider = aws.dns

  zone_id = var.hosted_zone_id
  name    = local.internal_api_host
  type    = "A"
  alias {
    name                   = module.internal_alb.dns_name
    zone_id                = module.internal_alb.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "admin" {
  provider = aws.dns

  zone_id = var.hosted_zone_id
  name    = local.hosts.admin
  type    = "A"
  alias {
    name                   = module.alb.dns_name
    zone_id                = module.alb.zone_id
    evaluate_target_health = false
  }
}

# The member web app's alias is the only one left on CloudFront. The console's record (which pointed at
# the removed static-site distribution) now points at the public ALB; the keys are unchanged, so it
# updates in place instead of being destroyed and created under the same name.
resource "aws_route53_record" "web_hosts" {
  provider = aws.dns
  for_each = {
    (local.hosts.app) = {
      dns_name               = module.web.distribution_domain_name
      zone_id                = module.web.distribution_hosted_zone_id
      evaluate_target_health = false
    }
    (local.hosts.console) = {
      dns_name               = module.alb.dns_name
      zone_id                = module.alb.zone_id
      evaluate_target_health = true
    }
  }

  zone_id = var.hosted_zone_id
  name    = each.key
  type    = "A"
  alias {
    name                   = each.value.dns_name
    zone_id                = each.value.zone_id
    evaluate_target_health = each.value.evaluate_target_health
  }
}

# T-1178: the apex serves the same static site, for the .well-known association files that Apple and Google fetch from it without
# following a redirect. A and AAAA (the distribution is dual-stack). The ACM certificate's domain_name is var.domain itself and its
# *.<domain> SAN covers the subdomains, so the edge certificate (us-east-1, T-1307) covers both aliases. There is deliberately
# no redirect from the apex to app.<domain>, and the distribution has no function on /.well-known/*.
resource "aws_route53_record" "web_apex" {
  provider = aws.dns
  for_each = toset(["A", "AAAA"])

  zone_id = var.hosted_zone_id
  name    = local.hosts.apex
  type    = each.key
  alias {
    name                   = module.web.distribution_domain_name
    zone_id                = module.web.distribution_hosted_zone_id
    evaluate_target_health = false
  }
}

moved {
  from = aws_route53_record.cloudfront
  to   = aws_route53_record.web_hosts
}

# ---- backups and DR ----------------------------------------------------------------------------

resource "aws_backup_vault" "this" {
  name        = local.name
  kms_key_arn = module.kms_backup.key_arn
}

# T-1308: a DR copy in the workload region is no DR copy. Terraform 1.7, the repository's floor, has no cross-variable validation, so
# the check is a precondition (as ses_region_required is).
resource "terraform_data" "dr_region_differs" {
  lifecycle {
    precondition {
      condition     = var.dr_region != var.region
      error_message = "dr_region must differ from region: the daily backup copy would land in the region it protects."
    }
  }
}

# T-1319: the images come from the ECR replica in this stack's own region (the ecr_replica_registry output of envs/shared), so a
# deploy pulls through the VPC's ECR endpoints and does not depend on club-shared's region. ecr_registry is <account>.dkr.ecr.<region>.<suffix>.
resource "terraform_data" "ecr_registry_in_region" {
  lifecycle {
    precondition {
      condition     = try(split(".", var.ecr_registry)[3], "") == var.region
      error_message = "ecr_registry must be the replica registry in this stack's region (envs/shared output ecr_replica_registry), not club-shared's source registry: services pull in their own region."
    }
  }
}

resource "aws_backup_vault" "dr" {
  provider    = aws.dr
  name        = "${local.name}-dr"
  kms_key_arn = module.kms_backup_dr.key_arn
}

data "aws_iam_policy_document" "backup_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["backup.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "backup" {
  name                 = "${local.name}-backup"
  assume_role_policy   = data.aws_iam_policy_document.backup_trust.json
  permissions_boundary = aws_iam_policy.deploy_boundary.arn # T-0039
}

resource "aws_iam_role_policy_attachment" "backup" {
  for_each = toset([
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup",
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForRestores",
  ])

  role       = aws_iam_role.backup.name
  policy_arn = each.key
}

resource "aws_backup_plan" "daily" {
  name = "${local.name}-daily"

  rule {
    rule_name         = "daily-0300-utc"
    target_vault_name = aws_backup_vault.this.name
    schedule          = "cron(0 3 * * ? *)"
    start_window      = 60
    completion_window = 360

    lifecycle {
      delete_after = 35
    }

    copy_action {
      destination_vault_arn = aws_backup_vault.dr.arn
      lifecycle {
        delete_after = 35
      }
    }

    copy_action {
      destination_vault_arn = var.locked_backup_vault_arn
      lifecycle {
        delete_after = 35
      }
    }
  }
}

resource "aws_backup_selection" "rds" {
  name         = "${local.name}-rds"
  plan_id      = aws_backup_plan.daily.id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = [module.rds.instance_arn]
}

# ---- alarms, paging, dashboards and budget (T-0054) --------------------------------------------------------------------
# One alarm per row of the runbook alert table, each naming its RUN (modules/alarms). The pager endpoint has no default: an apply
# says where pages go. A hand apply passes it (-var pager_endpoint=... or TF_VAR_pager_endpoint); the deploy workflow (T-0050) passes the
# GitHub environment secret PAGER_ENDPOINT as TF_VAR_pager_endpoint and refuses to start without it.

variable "pager_endpoint" {
  description = "HTTPS endpoint of the pager integration (PagerDuty or Opsgenie); no default, pages must go somewhere."
  type        = string
  sensitive   = true
}

variable "monthly_budget_usd" {
  description = "Monthly cost budget; notices at 50, 80 and 100 percent of actual spend go to the tickets topic."
  type        = number
  default     = 1000
}

# RDS max_connections is LEAST(DBInstanceClassMemory / 9531392, 5000); the alarm is at 80% of it. Memory is the class's nominal GiB
# (the real DBInstanceClassMemory is a little lower, so the margin is a little smaller). db.t4g.large 8 GiB: 901, alarm at 720.
# db.r7g.large 16 GiB: 1802, alarm at 1441. An unlisted class assumes 4 GiB, so it alarms early rather than late.
locals {
  db_memory_gib = {
    "db.t4g.large" = 8
    "db.r7g.large" = 16
  }
}

module "alarms" {
  source                 = "../../modules/alarms"
  name                   = local.name
  pager_endpoint         = var.pager_endpoint
  budget_limit_usd       = var.monthly_budget_usd
  db_instance_identifier = module.rds.instance_identifier
  db_replica_identifier  = var.create_read_replica ? "${local.name}-replica" : null
  db_max_connections     = floor(0.8 * min(5000, lookup(local.db_memory_gib, var.db_instance_class, 4) * 1073741824 / 9531392))
  certificate_arns       = { platform = aws_acm_certificate_validation.this.certificate_arn }
  tags                   = local.tags
  markets                = local.market_codes

  ingress_services = merge(
    { for k, m in module.api : "api-${k}" => { load_balancer_arn = module.alb.arn, target_group_arn = m.target_group_arn, run = "RUN-05" } },
    { for k, m in module.jit : "jit-${k}" => { load_balancer_arn = module.alb.arn, target_group_arn = m.target_group_arn, run = "RUN-02" } },
    { admin = { load_balancer_arn = module.alb.arn, target_group_arn = module.admin.target_group_arn, run = "RUN-05" } },
    { console = { load_balancer_arn = module.alb.arn, target_group_arn = module.console.target_group_arn, run = "RUN-05" } },
  )

  ecs_services = merge(
    { for k, m in module.api : "api-${k}" => { cluster_name = aws_ecs_cluster.this.name, service_name = m.service_name, run = "RUN-05" } },
    { for k, m in module.jit : "jit-${k}" => { cluster_name = aws_ecs_cluster.this.name, service_name = m.service_name, run = "RUN-02" } },
    { for k, m in module.worker : "worker-${k}" => { cluster_name = aws_ecs_cluster.this.name, service_name = m.service_name, run = "RUN-05" } },
    { admin = { cluster_name = aws_ecs_cluster.this.name, service_name = module.admin.service_name, run = "RUN-05" } },
    { console = { cluster_name = aws_ecs_cluster.this.name, service_name = module.console.service_name, run = "RUN-05" } },
  )
}

# ---- deploy role (assumed by the CI roles in club-shared, T-0070) ---------------------------------------

data "aws_iam_policy_document" "deploy_trust" {
  statement {
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "AWS"
      identifiers = [local.ci_role_arn, local.ci_prod_role_arn, local.staging_deploy_ci_role_arn, local.preview_app_ci_role_arn]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name                 = "zuz-deploy"
  assume_role_policy   = data.aws_iam_policy_document.deploy_trust.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "deploy_power_user" {
  role       = aws_iam_role.deploy.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/PowerUserAccess"
}

# PowerUserAccess excludes IAM; the deploy role may manage only the platform's own zuz-* roles
# and policies, and pass them to the services that use them.
# T-0039 (T-0076 decision (c), finding 2): every pull-request preview job reaches zuz-deploy, so without the denies below a preview
# could rewrite this policy (dropping zuz-deploy-guard with it), or create a zuz-* role with AdministratorAccess that trusts
# zuz-deploy and act as that role (IAM writes, the record). The denies are not gated on staging_deploy_cutover: they refuse no record
# write, and no IAM call a CI apply of this root makes, because every role it changes carries the boundary except zuz-deploy and
# zuz-deploy-record, which only an operator applies (decision (e)); tests/staging-iam-boundary.tftest.hcl shows it.
data "aws_iam_policy_document" "deploy_iam" {
  statement {
    sid    = "ManageZuzRoles"
    effect = "Allow"
    actions = [
      "iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:UpdateRole", "iam:UpdateAssumeRolePolicy",
      "iam:TagRole", "iam:UntagRole", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:GetRolePolicy",
      "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PassRole", "iam:PutRolePermissionsBoundary",
    ]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-*"]
  }

  statement {
    sid       = "ManageSamlProvider"
    effect    = "Allow"
    actions   = ["iam:CreateSAMLProvider", "iam:UpdateSAMLProvider", "iam:DeleteSAMLProvider", "iam:GetSAMLProvider"]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:saml-provider/zuz-*"]
  }

  statement {
    sid       = "ServiceLinkedRoles"
    effect    = "Allow"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/aws-service-role/*"]
  }

  # The refresh of aws_iam_policy.deploy_boundary in every CI plan (PowerUserAccess has no IAM read of a customer policy).
  statement {
    sid       = "ReadBoundary"
    effect    = "Allow"
    actions   = ["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyVersions", "iam:ListPolicyTags"]
    resources = [local.deploy_boundary_arn]
  }

  # No zuz-* role may be created, have its policies changed or get a boundary unless its boundary is zuz-deploy-boundary. A role with no
  # boundary (zuz-deploy and zuz-deploy-record included) has no iam:PermissionsBoundary key, so StringNotEquals matches and this denies.
  statement {
    sid    = "DenyUnboundedRoles"
    effect = "Deny"
    actions = [
      "iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
      "iam:PutRolePermissionsBoundary",
    ]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-*"]
    condition {
      test     = "StringNotEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.deploy_boundary.arn]
    }
  }

  # A bounded role stays bounded (zuz-deploy has no grant for this today; the deny outlasts a later, broader one).
  statement {
    sid       = "DenyBoundaryRemoval"
    effect    = "Deny"
    actions   = ["iam:DeleteRolePermissionsBoundary"]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-*"]
  }

  # zuz-deploy itself: its trust (UpdateAssumeRolePolicy, which the boundary condition key does not cover), tags, DeleteRole, PassRole
  # and assuming itself. Its own policies are covered here and by DenyUnboundedRoles.
  statement {
    sid         = "DenySelf"
    effect      = "Deny"
    not_actions = ["iam:Get*", "iam:List*"]
    resources   = [local.deploy_role_arn]
  }

  # The boundary policy (zuz-deploy has no grant for these today; the deny keeps a later, broader grant from opening them).
  statement {
    sid    = "DenyBoundaryPolicy"
    effect = "Deny"
    actions = [
      "iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:TagPolicy",
      "iam:UntagPolicy",
    ]
    resources = [local.deploy_boundary_arn]
  }
}

resource "aws_iam_role_policy" "deploy_iam" {
  name   = "zuz-iam-scope"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy_iam.json
}

# ---- permissions boundary (T-0039, part 4b of T-0076) ------------------------------------------------------------------------
# Set on every role this root creates other than zuz-deploy and zuz-deploy-record (the explicit denies guard those two, and an operator
# changes them), and required by DenyUnboundedRoles on any zuz-* role zuz-deploy creates or changes (infra/preview's roles too). A
# ceiling, not a grant: a bounded role still has only what its own policies give, minus what is denied here, so a zuz-* role that
# zuz-deploy creates cannot write the record, make any IAM write, or pass or assume zuz-deploy or zuz-deploy-record. iam:PassRole on
# other roles and IAM reads stay (the backup role's restore policy passes roles). Not gated on staging_deploy_cutover: no bounded role
# writes the record or IAM, and deploy.yml runs as zuz-deploy, which carries no boundary.
# Guarded set (T-0076 decision (e)): this policy is created and changed only by an operator apply; zuz-deploy has no iam:CreatePolicy,
# and DenyBoundaryPolicy above keeps it from the rest.

locals {
  deploy_boundary_arn = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:policy/zuz-deploy-boundary"
  deploy_role_arn     = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-deploy"
}

data "aws_iam_policy_document" "deploy_boundary" {
  # tfsec:ignore:aws-iam-no-policy-wildcards A permissions boundary is a ceiling, not a grant: it allows nothing a role's own policies do not.
  statement {
    sid       = "Ceiling"
    effect    = "Allow"
    actions   = ["*"]
    resources = ["*"]
  }

  statement {
    sid       = "DenyRecordWrites"
    effect    = "Deny"
    actions   = local.deploy_record_write_actions
    resources = local.deploy_record_deny_parameter_arns
  }

  statement {
    sid    = "DenyIamWrites"
    effect = "Deny"
    actions = [
      "iam:Create*", "iam:Delete*", "iam:Put*", "iam:Attach*", "iam:Detach*", "iam:Update*", "iam:Add*", "iam:Remove*", "iam:Set*",
      "iam:Tag*", "iam:Untag*", "iam:Upload*", "iam:Change*", "iam:Reset*", "iam:Enable*", "iam:Deactivate*", "iam:Resync*",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "DenyDeployRoles"
    effect    = "Deny"
    actions   = ["iam:PassRole", "sts:AssumeRole", "sts:TagSession"]
    resources = [local.deploy_role_arn, local.deploy_record_role_arn]
  }

  # T-2186: a secret is written under the events prefix only.
  statement {
    sid           = "SecretWrites"
    effect        = "Deny"
    actions       = local.secret_write_actions
    not_resources = [local.events_secret_arn]
  }
}

resource "aws_iam_policy" "deploy_boundary" {
  name        = "zuz-deploy-boundary"
  description = "Permissions boundary of every zuz-* role zuz-deploy creates or changes (T-0039). Operator apply only."
  policy      = data.aws_iam_policy_document.deploy_boundary.json
}

# ---- deploy record role (T-0089, part 2 of T-0076) ----------------------------------------------------------------------
# The staging deploy record (/zuz/staging/deployed-image-tag, deployed-at, deploy-in-progress) is what the prod soak gate reads. Every
# pull-request preview job reaches zuz-deploy through zuz-github-ci, and inside zuz-deploy nothing unforgeable tells a preview from the
# staging deploy (session tags and source identity are the caller's choice: T-0076's finding 1). So the record has its own role,
# zuz-deploy-record, which only club-shared's zuz-github-staging-deploy (deploy.yml on environment:staging from main) may assume, and
# zuz-deploy is explicitly denied the record and the record role (zuz-deploy-guard below; PowerUserAccess would otherwise allow ssm:*).
# The record stays in SSM Parameter Store (T-0076 decision (b)): the gate, the plan workflow and the rollback hint already read it there.
# The parameters are not Terraform resources: deploy.yml writes them (T-0090, `--type String`), so this root does not fight the workflow.
# The record stays String, never SecureString: this role has no kms: action, and T-0082's gate.sh refuses a record of another type.
# Guarded set (T-0076 decision (e)): zuz-deploy-record, its policy, and zuz-deploy and its policies are created and changed only by an
# operator apply (-var assume_role_name=OrganizationAccountAccessRole); T-0090's deploy refuses a plan that changes them. T-0039's denies
# in zuz-iam-scope (DenySelf, DenyUnboundedRoles) keep zuz-deploy from changing its own policies or zuz-deploy-record's.
# CUT-OVER: the guard exists only when var.staging_deploy_cutover is true (T-0090 flips it, with envs/shared's SCP statement
# ProtectStagingDeployRecord): before that deploy.yml still writes the record as zuz-deploy, and the guard would refuse those writes and
# leave deploy-in-progress stuck. The record role and its Allow are not gated: they refuse nothing, and they let T-0090 switch the
# writes over without first creating a role.

locals {
  deploy_record_parameter_arns = [
    for n in ["deployed-image-tag", "deployed-at", "deploy-in-progress"] :
    "arn:${data.aws_partition.current.partition}:ssm:${var.region}:${var.account_id}:parameter/zuz/staging/${n}"
  ]

  # Every SSM call that changes a parameter, its labels, tags or resource policy. envs/shared's SCP denies the same list.
  deploy_record_write_actions = [
    "ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
    "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
  ]

  deploy_record_role_arn = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-deploy-record"

  # What zuz-deploy-guard and T-0039's boundary deny. The region is a wildcard on purpose: a deny may be broader than the record, and a
  # write in another region is refused too.
  deploy_record_deny_parameter_arns = [
    "arn:${data.aws_partition.current.partition}:ssm:*:${var.account_id}:parameter/zuz/staging/deployed-*",
    "arn:${data.aws_partition.current.partition}:ssm:*:${var.account_id}:parameter/zuz/staging/deploy-in-progress*",
  ]
}

data "aws_iam_policy_document" "deploy_record_trust" {
  statement {
    sid     = "StagingDeployRoleOnly"
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = [local.staging_deploy_ci_role_arn]
    }
  }
}

resource "aws_iam_role" "deploy_record" {
  name                 = "zuz-deploy-record"
  assume_role_policy   = data.aws_iam_policy_document.deploy_record_trust.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "deploy_record" {
  statement {
    sid       = "WriteDeployRecord"
    effect    = "Allow"
    actions   = ["ssm:PutParameter", "ssm:DeleteParameter"]
    resources = local.deploy_record_parameter_arns
  }
}

resource "aws_iam_role_policy" "deploy_record" {
  name   = "zuz-deploy-record"
  role   = aws_iam_role.deploy_record.name
  policy = data.aws_iam_policy_document.deploy_record.json
}

# zuz-deploy keeps reading the record (the prod gate reads it through zuz-deploy as zuz-github-ci-prod; T-0096), but may not write it.
# T-0039's self-edit and boundary denies are in zuz-iam-scope above, not here: they are not gated on the cut-over.
data "aws_iam_policy_document" "deploy_guard" {
  statement {
    sid       = "DenyRecordWrites"
    effect    = "Deny"
    actions   = local.deploy_record_write_actions
    resources = local.deploy_record_deny_parameter_arns
  }

  # Everything but reads on the record role: its trust (UpdateAssumeRolePolicy), its policies, DeleteRole, tagging, PassRole and
  # sts:AssumeRole (whose resource is the role ARN).
  statement {
    sid         = "DenyRecordRole"
    effect      = "Deny"
    not_actions = ["iam:Get*", "iam:List*"]
    resources   = [local.deploy_record_role_arn]
  }
}

resource "aws_iam_role_policy" "deploy_guard" {
  count = var.staging_deploy_cutover ? 1 : 0

  name   = "zuz-deploy-guard"
  role   = aws_iam_role.deploy.name
  policy = data.aws_iam_policy_document.deploy_guard.json
}

# ---- plan role (assumed by the read-only plan role in club-shared, T-0094) -----------------------------------------------
# terraform-plan.yml plans this root from a pull request as zuz-plan (-var assume_role_name=zuz-plan). ReadOnlyAccess lets the
# refresh describe everything; the explicit deny below takes back every action in it that returns data rather than configuration
# (secret values, parameters, object bodies, items, log events, queue messages, image layers, code downloads, credentials).
# A pull request's code runs with this role, so this list is the main control: a deny list over a managed policy AWS keeps extending,
# so it narrows exposure but cannot promise completeness. ssm:GetParameter* is spared for two paths: the deployed
# image tag the workflow reads, and the String exports under /zuz/staging/preview/ that this root manages (aws_ssm_parameter.preview,
# names and ARNs, no secrets), whose refresh is a GetParameter. Two reads stay allowed because the refresh needs them and they return
# configuration a pull request could print: sns:GetSubscriptionAttributes (the pager subscription's endpoint URL) and
# ecs:DescribeTaskDefinition (container environment variables; secrets reach tasks only through Secrets Manager references).
# The list was diffed against ReadOnlyAccess v192; a later version can add data reads, so re-diff it when AWS updates the policy.

data "aws_iam_policy_document" "plan_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = [local.plan_role_arn]
    }
  }
}

resource "aws_iam_role" "plan" {
  name                 = "zuz-plan"
  assume_role_policy   = data.aws_iam_policy_document.plan_trust.json
  max_session_duration = 3600
  permissions_boundary = aws_iam_policy.deploy_boundary.arn # T-0039
}

resource "aws_iam_role_policy_attachment" "plan_read_only" {
  role       = aws_iam_role.plan.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/ReadOnlyAccess"
}

locals {
  plan_denied_actions = [
    # Secret and parameter values, and the keys that decrypt anything.
    "secretsmanager:GetSecretValue",
    "secretsmanager:BatchGetSecretValue",
    "kms:Decrypt",
    "ssm:GetCommandInvocation",
    "ssm:GetAccessToken",
    "ec2messages:GetMessages",
    # Object bodies.
    "s3:GetObject*",
    "s3-object-lambda:GetObject*",
    "s3express:CreateSession",
    "glacier:GetJobOutput",
    "s3:GetDataAccess",
    "s3-outposts:GetObject*",
    "s3tables:GetTableData",
    "s3vectors:QueryVectors",
    "mediastore:GetObject",
    "mediapackagev2:GetObject",
    "mediapackagev2:GetHeadObject",
    # Table items and streams.
    "dynamodb:GetItem",
    "dynamodb:BatchGetItem",
    "dynamodb:Query",
    "dynamodb:Scan",
    "dynamodb:PartiQL*",
    "dynamodb:GetRecords",
    "dynamodb:GetShardIterator",
    "dynamodb:ReadDataForReplication",
    "dynamodb:SearchVectors",
    "dax:GetItem",
    "dax:BatchGetItem",
    "dax:Query",
    "dax:Scan",
    "cassandra:Select",
    "sdb:Select*",
    "cognito-sync:QueryRecords",
    "datapipeline:QueryObjects",
    "qldb:GetBlock",
    "healthlake:ReadResource",
    "healthlake:SearchWith*",
    "es:ESHttpGet",
    "es:ESHttpHead",
    "kendra:Query",
    "bedrock:Retrieve",
    "bedrock:GetDocumentContent",
    "bedrock-agentcore:RetrieveMemoryRecords",
    "iot:GetRetainedMessage",
    "iotsitewise:GetAssetPropertyValue*",
    "iotanalytics:SampleChannelData",
    # Log events and query results.
    "logs:GetLogEvents",
    "logs:FilterLogEvents",
    "logs:StartQuery",
    "logs:GetQueryResults",
    "logs:StartLiveTail",
    "logs:GetLogRecord",
    "logs:GetLogObject",
    "logs:Unmask",
    "athena:GetQueryResults",
    "athena:GetQueryResultsStream",
    "xray:BatchGetTraces",
    "states:GetExecutionHistory",
    "xray:GetTraceSummaries",
    "elasticbeanstalk:RetrieveEnvironmentInfo",
    # Code and configuration downloads (a function's environment holds settings).
    "lambda:GetFunction",
    "lambda:GetFunctionConfiguration",
    "lambda:GetLayerVersion",
    "appconfig:GetConfiguration",
    "appconfig:GetLatestConfiguration",
    # Instance data.
    "ec2:GetPasswordData",
    "ec2:GetConsoleOutput",
    "ec2:GetConsoleScreenshot",
    "ec2:GetLaunchTemplateData",
    # Messages and streams.
    "sqs:ReceiveMessage",
    "kinesis:GetRecords",
    "kinesis:GetShardIterator",
    "kinesisvideo:GetMedia*",
    "kinesisvideo:GetClip",
    "kinesisvideo:GetImages",
    "kinesisvideo:GetHLSStreamingSessionURL",
    "kinesisvideo:GetDASHStreamingSessionURL",
    # Database logs and statement text (Performance Insights returns the full SQL of a statement).
    "rds:DownloadDBLogFilePortion",
    "rds:DownloadCompleteDBLogFile",
    "pi:GetDimensionKeyDetails",
    "lightsail:GetRelationalDatabaseLogEvents",
    # Image layers and registry tokens.
    "ecr:GetDownloadUrlForLayer",
    "ecr:BatchGetImage",
    "ecr:GetAuthorizationToken",
    "ecr-public:GetAuthorizationToken",
    # Credentials and repository contents.
    "cognito-identity:GetCredentialsForIdentity",
    "cognito-identity:GetOpenIdToken",
    "cognito-identity:GetOpenIdTokenForDeveloperIdentity",
    "connect:GetFederationToken",
    "lightsail:GetBucketAccessKeys",
    "codeartifact:GetAuthorizationToken",
    "codeartifact:ReadFromRepository",
    "codecommit:GitPull",
    "codecommit:GetBlob",
    "codecommit:GetFile",
    # Secret material and personal data returned by describe/list/get calls ReadOnlyAccess v192 grants. None is needed by this root's
    # refresh (it manages no API Gateway, Cognito, Step Functions, launch template, instance, CodeBuild, Glue, Amplify, AppSync,
    # Batch, Beanstalk, Pinpoint, Connect or SES contact resource).
    "apigateway:GET",
    "cognito-idp:ListUsers",
    "cognito-idp:ListUsersInGroup",
    "cognito-idp:AdminGet*",
    "cognito-idp:AdminList*",
    "cognito-idp:DescribeUserPoolClient",
    "states:DescribeExecution",
    "ec2:DescribeLaunchTemplateVersions",
    "ec2:DescribeInstanceAttribute",
    "codebuild:BatchGetProjects",
    "codebuild:BatchGetBuilds",
    "codebuild:BatchGetBuildBatches",
    "glue:GetConnection",
    "glue:GetConnections",
    "cloudtrail:LookupEvents",
    "cloudtrail:GetQueryResults",
    "amplify:GetApp",
    "amplify:GetBranch",
    "amplify:ListBranches",
    "appsync:ListApiKeys",
    "batch:DescribeJobDefinitions",
    "batch:DescribeJobs",
    "elasticbeanstalk:DescribeConfigurationSettings",
    "identitystore:DescribeUser",
    "identitystore:ListUsers",
    "sso-directory:DescribeUser*",
    "sso-directory:SearchUsers",
    "sso:SearchUsers",
    "workmail:DescribeUser",
    "workmail:ListUsers",
    "mobiletargeting:GetEndpoint",
    "mobiletargeting:GetUserEndpoints",
    "connect:DescribeUser",
    "connect:GetContactAttributes",
    "ses:GetContact",
    "ses:ListContacts",
    "sns:ListPhoneNumbersOptedOut",
    "sns:ListSMSSandboxPhoneNumbers",
  ]

  # Parameters zuz-plan may still read (see above). Everything else under ssm:GetParameter* is denied.
  plan_readable_parameters = [
    "arn:${data.aws_partition.current.partition}:ssm:${var.region}:${var.account_id}:parameter/zuz/staging/deployed-image-tag",
    "arn:${data.aws_partition.current.partition}:ssm:${var.region}:${var.account_id}:parameter/zuz/staging/preview/*",
  ]
}

data "aws_iam_policy_document" "plan_deny" {
  # A deny over every resource: there is nothing a narrower ARN would leave readable that should be.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "DenyDataReads"
    effect    = "Deny"
    actions   = local.plan_denied_actions
    resources = ["*"]
  }

  statement {
    sid           = "DenyParameterValues"
    effect        = "Deny"
    actions       = ["ssm:GetParameter*"]
    not_resources = local.plan_readable_parameters
  }
}

resource "aws_iam_role_policy" "plan_deny" {
  name   = "zuz-plan-deny-data-reads"
  role   = aws_iam_role.plan.name
  policy = data.aws_iam_policy_document.plan_deny.json
}

# ---- services the deploy waits on (T-0050) -----------------------------------------------------------------------------
# .github/workflows/deploy.yml waits for each of these ECS services to be stable after the apply rolls them, then checks that
# each one runs the tag it deployed (a service the circuit breaker rolled back is "stable" too).
output "ecs_service_names" {
  description = "Every ECS service of the environment, keyed api-<market>, jit-<market>, worker-<market>, admin and console."
  value = merge(
    { for k, m in module.api : "api-${k}" => m.service_name },
    { for k, m in module.jit : "jit-${k}" => m.service_name },
    { for k, m in module.worker : "worker-${k}" => m.service_name },
    { admin = module.admin.service_name, console = module.console.service_name },
  )
}

# ---- static web site (T-0048) -------------------------------------------------------------------------------------------
# .github/workflows/deploy-web.yml syncs apps/web's `out/` to this bucket and invalidates this distribution. Set them as the
# variables WEB_BUCKET and WEB_DISTRIBUTION_ID on the GitHub environment (apps/web/README.md).
output "web_bucket_name" {
  description = "The bucket behind app.<domain> that the web deploy workflow publishes the static site to."
  value       = module.web.bucket_name
}

output "web_distribution_id" {
  description = "The CloudFront distribution of app.<domain>, invalidated after each web deploy."
  value       = module.web.distribution_id
}

# ---- marketplace and identity providers (T-0042) -------------------------------------------------
# `sim` binds the simulator; a named adapter needs its credential containers filled first (docs/setup/secrets.md), or the
# process refuses to boot naming the missing keys.
variable "provider_esim" {
  description = "Which provider backs eSIM: sim or airalo."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "airalo"], var.provider_esim)
    error_message = "provider_esim must be sim or airalo."
  }
}

variable "provider_insurance" {
  description = "Which provider backs insurance: sim or cover-genius."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "cover-genius"], var.provider_insurance)
    error_message = "provider_insurance must be sim or cover-genius."
  }
}

variable "staff_alert_email" {
  description = "One mailbox for staff alerts (STAFF_ALERT_EMAIL, T-1118): a single address, not a secret. Null passes none."
  type        = string
  default     = null
}

variable "provider_org_idp" {
  description = "Which provider backs institution SSO: sim or workos."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "workos"], var.provider_org_idp)
    error_message = "provider_org_idp must be sim or workos."
  }
}

variable "provider_federated_idp" {
  description = "Which provider backs Sign in with Apple and Google (both or neither): sim or oidc."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "oidc"], var.provider_federated_idp)
    error_message = "provider_federated_idp must be sim or oidc."
  }
}

# ---- Funding and notification channels (T-0041, T-1480, T-1522) ----------------------------------
# Same rule as above: `sim` until an operator opts in, and the named adapter's containers are filled first. Only sandbox
# credentials are accepted (the config refuses a live key until the production guard, T-0043). Crowded is the phase-1 funding rail
# (T-1480): choosing it also binds member-account and institution-banking to Crowded and needs crowded_ach_hold_days.
# Only sim and crowded are offered (owner decision F5, T-1522): the app keeps its other funding adapter, but no environment can select it.
variable "provider_funding" {
  description = "Which provider backs funding: sim or crowded. crowded also binds the member account and institution banking ports to Crowded."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "crowded"], var.provider_funding)
    error_message = "provider_funding must be sim or crowded."
  }
}

variable "crowded_ach_hold_days" {
  description = "Business days a Crowded ACH load is held before it is released (CROWDED_ACH_HOLD_DAYS, a whole number from 1 to 10). No default: provider_funding = crowded refuses to plan without it, and setting it without crowded is refused too. Staging and prod tfvars carry 3 (owner decision F4)."
  type        = number
  default     = null
  validation {
    condition     = var.crowded_ach_hold_days == null ? true : (floor(var.crowded_ach_hold_days) == var.crowded_ach_hold_days && var.crowded_ach_hold_days >= 1 && var.crowded_ach_hold_days <= 10)
    error_message = "crowded_ach_hold_days must be a whole number from 1 to 10."
  }
}

variable "provider_notify_sms" {
  description = "Which provider sends SMS: sim, twilio or eum-sms (AWS End User Messaging SMS, plain values only)."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "twilio", "eum-sms"], var.provider_notify_sms)
    error_message = "provider_notify_sms must be sim, twilio or eum-sms."
  }
}

variable "provider_notify_email" {
  description = "Which provider sends email: sim, postmark or ses (Amazon SES, plain values only)."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "postmark", "ses"], var.provider_notify_email)
    error_message = "provider_notify_email must be sim, postmark or ses."
  }
}

variable "provider_notify_push" {
  description = "Which provider sends push notifications: sim or expo."
  type        = string
  default     = "sim"
  validation {
    condition     = contains(["sim", "expo"], var.provider_notify_push)
    error_message = "provider_notify_push must be sim or expo."
  }
}

# T-1152: plain values for the AWS notification adapters; none is a secret (the task IAM role signs). The three required values of an
# adapter come together or the process refuses to boot, naming the missing keys. Templates are JSON and ride in the container
# environment, so the config refuses a map over about 8 KB; the configuration sets are optional (T-1154 wants them).
variable "ses_region" {
  description = "SES_REGION: the AWS region SES sends from. Required when provider_notify_email = ses."
  type        = string
  default     = null
}

variable "ses_from" {
  description = "SES_FROM: the verified sender, `club@example.org` or `Zuz <club@example.org>`. Required when provider_notify_email = ses."
  type        = string
  default     = null
}

variable "ses_templates" {
  description = "SES_TEMPLATES: JSON of template name to { en: { subject, html, text? }, he: { ... } }, under about 8 KB. Required when provider_notify_email = ses."
  type        = string
  default     = null
}

variable "ses_configuration_set" {
  description = "SES_CONFIGURATION_SET: optional SES configuration set name."
  type        = string
  default     = null
}

variable "eum_region" {
  description = "EUM_REGION: the AWS region End User Messaging SMS sends from. Required when provider_notify_sms = eum-sms."
  type        = string
  default     = null
}

variable "eum_origination_identity" {
  description = "EUM_ORIGINATION_IDENTITY: the phone number, sender ID or pool (id or ARN) SMS is sent from. Required when provider_notify_sms = eum-sms."
  type        = string
  default     = null
}

variable "eum_sms_templates" {
  description = "EUM_SMS_TEMPLATES: JSON of template name to { en: body, he: body }, under about 8 KB. Required when provider_notify_sms = eum-sms."
  type        = string
  default     = null
}

variable "eum_configuration_set" {
  description = "EUM_CONFIGURATION_SET: optional End User Messaging configuration set name or ARN."
  type        = string
  default     = null
}

# T-1428: delivery events for SES and End User Messaging. Two applies around a redeploy (docs/setup/notify-aws.md): subscribe = false first (key, topics,
# policies, the SES event destination, and the topic ARNs in the api task env), then the api is redeployed, then subscribe = true.
variable "delivery_events" {
  description = "Null (the default) plans no delivery-event resource. endpoint_base_url: the api's https origin (no path). kms_key_arn: an operator-created key, when zuz-deploy may not create a tagged one. subscribe: the HTTPS subscriptions, dead-letter queues and alarms (second apply). Needs ses_enabled, provider_notify_email = ses and ses_configuration_set equal to this environment's name."
  type = object({
    endpoint_base_url = string
    kms_key_arn       = optional(string)
    subscribe         = optional(bool, false)
  })
  default = null
}

# T-1153: Amazon SES identity and the task roles' send permission. Everything here is off by default.
variable "ses_enabled" {
  description = "Create the SES identity (Easy DKIM, custom MAIL FROM, configuration set) for var.domain in ses_region and grant the api and worker task roles send permission on it (never jit). Requires ses_region: the plan refuses without it (T-1172)."
  type        = bool
  default     = false
}

variable "eum_send_resource_arns" {
  description = "ARNs that sms-voice:SendTextMessage is granted on for the api and worker task roles: the origination identity (phone number, sender ID or pool) and, when used, the configuration set and opt-out list. Full ARNs, no wildcard. Takes effect with ses_enabled, which builds the policy."
  type        = list(string)
  default     = []
}
