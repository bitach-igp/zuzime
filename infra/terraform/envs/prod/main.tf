# club-prod: the full stack at pilot sizing (Tab 3 §9). Humans do not deploy here; the prod CI role
# (prod's own role) assumes zuz-deploy, and the only interactive path is the break-glass role below.

locals {
  # T-1308: the CloudWatch Logs principal of the stack region (kms_logs).
  logs_service_principal = "logs.${var.region}.amazonaws.com"
  # T-1308: the network module defaults to us-east-1a/b/c, so the zones follow the stack region (three, as the module requires).
  availability_zones = [for s in ["a", "b", "c"] : "${var.region}${s}"]
  # T-0070: only the prod CI role (zuz-github-ci-prod, assumable from the prod GitHub environment alone) may assume zuz-deploy here.
  env              = "prod"
  name             = "zuz-${local.env}"
  ci_prod_role_arn = "arn:aws:iam::${var.shared_account_id}:role/zuz-github-ci-prod"
  tags = {
    Project     = "zuz"
    Environment = local.env
    ManagedBy   = "terraform"
  }

  # T-1331: the accounts each key's CrossAccountBackupCopy statement names. Only the RDS key (the DB's and its recovery points' key) is
  # shared, with club-shared for the copy into zuz-locked; the other keys are used inside this account (the backup keys' vault copies
  # are same-account), so they stay empty and get no statement.
  kms_cross_account_ids = {
    rds       = [var.shared_account_id]
    backup    = []
    backup_dr = []
    logs      = []
    secrets   = []
  }

  # T-1343: the kms:ViaService values of kms_rds's narrowed statement (used only when var.kms_cross_account_narrow). backup and rds in the
  # key's own region and in the region of the copy destination, read from the locked vault's ARN (the ARN's fourth field is its region).
  # Step 0: see modules/kms/main.tf; the owner confirms them from a completed copy job's CloudTrail events before turning the toggle on.
  kms_cross_account_via_services = [
    for pair in setproduct(["backup", "rds"], distinct([var.region, split(":", var.locked_backup_vault_arn)[3]])) :
    "${pair[0]}.${pair[1]}.amazonaws.com"
  ]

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
    PROVIDER_MODE_DEFAULT = "live"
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

  # T-1497 (ADR-020 section 2, T-1506): the staff passkey binding runs the real WebAuthn adapter on the admin host, on every api and worker
  # container (never jit: it has no auth routes). The rpId is the admin host and the only origin is https://<rpId>; the config refuses any
  # other host for this environment at boot, so a domain other than the deployed one fails loudly. Prod refuses to boot on a simulated staff binding, so it has the real one from the start.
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
  # T-2187: the member app's web origin, for the api and worker only. The join, invite and assistant consent links use it.
  member_app_env = tomap({ MEMBER_APP_URL = var.member_app_url })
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

data "aws_caller_identity" "current" {}

# ---- account guard rails -----------------------------------------------------------------------

# T-1316: account-wide, so it waits behind var.manage_account_public_access_block (default false) until the owner has run the legacy
# audit (docs/setup/prod-legacy.md, tools/release/prod/legacy-account-audit.sh). Prod shares this account with legacy systems: switched
# on, the block would cut every public legacy bucket at once. Only an operator apply of this root through OrganizationAccountAccessRole
# changes the block (T-1306's SCP exempts that role alone from s3:PutAccountPublicAccessBlock); a CI apply as zuz-deploy never does.
# ZuZ's own buckets keep their bucket-level blocks whatever this says. This is the only account-level S3 resource in this root.
resource "aws_s3_account_public_access_block" "this" {
  count = var.manage_account_public_access_block ? 1 : 0

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ---- KMS ---------------------------------------------------------------------------------------

# T-1331: this is also the key of the DB's automated snapshots and of the recovery points AWS Backup takes of it. AWS Backup's
# "Creating backup copies across AWS accounts" says: "In the source account, if your resources are encrypted with a customer managed key,
# you must share this customer managed key with the destination account." RDS is not fully managed by AWS Backup (feature availability
# page: no "Full management" mark on the RDS DB instance row), so its recovery points "inherit the encryption settings from their source
# resource" (encryption page: "Amazon RDS snapshots are automatically encrypted with the same encryption key that was used to encrypt the
# source Amazon RDS database"): the key to share is this one. The single-action cross-Region, cross-account copy for RDS (feature page,
# footnote 3) does not change that. Pages: docs.aws.amazon.com/aws-backup/latest/devguide/{create-cross-account-backup,
# backup-feature-availability,encryption}.html
module "kms_rds" {
  source            = "../../modules/kms"
  cross_account_ids = local.kms_cross_account_ids.rds
  # T-1343: off by default (T-1331's broad statement); see var.kms_cross_account_narrow.
  cross_account_narrow       = var.kms_cross_account_narrow
  cross_account_via_services = local.kms_cross_account_via_services
  name                       = "${local.name}-rds"
  description                = "RDS storage, Performance Insights and the managed master secret"
}

module "kms_secrets" {
  source            = "../../modules/kms"
  cross_account_ids = local.kms_cross_account_ids.secrets
  name              = "${local.name}-secrets"
  description       = "Secrets Manager"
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
  cross_account_ids  = local.kms_cross_account_ids.logs
  name               = "${local.name}-logs"
  description        = "CloudWatch log groups"
  service_principals = [local.logs_service_principal, "delivery.logs.amazonaws.com"]
}

module "kms_backup" {
  source            = "../../modules/kms"
  cross_account_ids = local.kms_cross_account_ids.backup
  name              = "${local.name}-backup"
  description       = "AWS Backup vault"
}

module "kms_backup_dr" {
  source            = "../../modules/kms"
  cross_account_ids = local.kms_cross_account_ids.backup_dr
  name              = "${local.name}-backup-dr"
  description       = "AWS Backup vault in the DR region"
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
  cidr               = "10.20.0.0/16"
  single_nat_gateway = var.single_nat_gateway
  log_kms_key_arn    = module.kms_logs.key_arn

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-1314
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
  deletion_protection = var.deletion_protection
  skip_final_snapshot = !var.deletion_protection

  permissions_boundary_arn = aws_iam_policy.service_role_boundary.arn # T-1401: the Enhanced Monitoring role writes the account-wide RDSOSMetrics log group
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

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-1314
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

# T-1318: the shared identity and the SMS ARNs are this account's: the fence's allow-list and the task roles' grants name them, so an ARN
# of another account would put a foreign resource on the send allow-list. A resource precondition, not a cross-variable validation, so it
# works on Terraform 1.7 too. The ARN's fifth field is the account.
resource "terraform_data" "shared_arns_in_this_account" {
  lifecycle {
    precondition {
      condition     = var.shared_ses_identity_arn == null || try(split(":", var.shared_ses_identity_arn)[4] == var.account_id, false)
      error_message = "shared_ses_identity_arn must be in this account (var.account_id): the fence and the task roles' policy name it, so a foreign identity would be put on the send allow-list."
    }
    precondition {
      condition     = alltrue([for a in var.eum_send_resource_arns : try(split(":", a)[4] == var.account_id, false)])
      error_message = "every eum_send_resource_arns entry must be in this account (var.account_id): a foreign number or pool would be put on the send allow-list."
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
    # T-2299: prod states its binding.
    precondition {
      condition     = var.provider_funding != "crowded" || var.crowded_binding != null
      error_message = "provider_funding = crowded needs crowded_binding (sandbox or live, no default)."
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
  source    = "../../modules/ses"
  count     = var.ses_enabled ? 1 : 0
  providers = { aws = aws.ses }
  name      = local.name
  # T-1318: with a shared identity the module creates none and takes no domain, so it plans no identity, DKIM or MAIL FROM resource and
  # nothing here can destroy the legacy one. Without it, behaviour is as before.
  domain                = var.shared_ses_identity_arn == null ? var.domain : null
  existing_identity_arn = var.shared_ses_identity_arn
  sms_resource_arns     = var.eum_send_resource_arns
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
  environment                = merge(local.common_env, { SERVICE_ROLE = "api", MARKET = each.value.code }, local.social_env, local.events_env, local.staff_auth_env, local.staff_alert_env, local.member_app_env, local.console_origin_env, local.funding_plain_env, local.notify_plain_env)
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

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-1314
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

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-1314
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
  environment                = merge(local.common_env, { SERVICE_ROLE = "worker", MARKET = each.value.code }, local.social_env, local.events_env, local.staff_auth_env, local.staff_alert_env, local.member_app_env, local.console_origin_env, local.institution_markets_env, local.funding_plain_env, local.notify_plain_env)
  secrets                    = merge(local.common_secrets, local.provider_secrets)
  secret_kms_key_arns        = [module.kms_secrets.key_arn]
  database_access            = true
  database_security_group_id = module.rds.security_group_id
  task_policy_json           = local.task_policy_json
  log_kms_key_arn            = module.kms_logs.key_arn

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-1314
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
    ADMIN_ENVIRONMENT     = "production"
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

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-1314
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
    CONSOLE_ENVIRONMENT = "production"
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

  permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn # T-1314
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

# T-1331: prod's own root already administers every key here (AccountAdministration), so shared_account_id equal to account_id would only
# add a duplicate statement that hides a typo. Terraform 1.7 has no cross-variable validation: a precondition.
resource "terraform_data" "shared_account_differs" {
  lifecycle {
    precondition {
      condition     = var.shared_account_id != var.account_id
      error_message = "shared_account_id must be club-shared's account, not prod's own: kms_rds is shared with it for the cross-account backup copy."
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
  permissions_boundary = aws_iam_policy.service_role_boundary.arn # T-1401: AWS Backup needs ec2, dynamodb, rds and the awsbackup:* names; zuz-prod-boundary would refuse them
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
  default     = 10000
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
      identifiers = [local.ci_prod_role_arn]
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
data "aws_iam_policy_document" "deploy_iam" {
  statement {
    sid = "ManageZuzRoles"
    actions = [
      "iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:UpdateRole", "iam:UpdateAssumeRolePolicy",
      "iam:TagRole", "iam:UntagRole", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:GetRolePolicy",
      "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PassRole",
    ]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-*"]
  }

  statement {
    sid       = "ManageSamlProvider"
    actions   = ["iam:CreateSAMLProvider", "iam:UpdateSAMLProvider", "iam:DeleteSAMLProvider", "iam:GetSAMLProvider"]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:saml-provider/zuz-*"]
  }

  statement {
    sid       = "ServiceLinkedRoles"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/aws-service-role/*"]
  }

  # T-1326: prod's self-deny, the counterpart of staging's DenySelf and DenyDeployRoles (T-0039). ManageZuzRoles covers every zuz-*
  # role, zuz-deploy and zuz-break-glass included, so without these a deploy could rewrite its own trust or policies (dropping the
  # zuz-prod-pipeline-guard below) or break-glass's trust. guard.sh (T-1302) refuses such a plan, but that is a tripwire in the build;
  # these are a control on the role. Both roles are in the guarded set, so the operator applies every change to them, and this policy.
  # THIS IS NOT A FULL SELF-DENY ON ITS OWN: ManageZuzRoles still lets zuz-deploy create or retrust another zuz-* role (a task role),
  # PutRolePolicy an "Action": "*" on it, and assume it (PowerUserAccess allows sts:AssumeRole); that role could then rewrite zuz-deploy,
  # zuz-break-glass and the guard. Only T-1314's boundary with DenyUnboundedRoles closes it, so T-1314 must be applied before the first
  # prod pipeline deploy. The reads Terraform's refresh needs (GetRole, GetRolePolicy, List*) are not denied.
  statement {
    sid    = "DenyGuardedRoles"
    effect = "Deny"
    actions = [
      "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
      "iam:DeleteRole", "iam:UpdateRole", "iam:UpdateRoleDescription", "iam:PutRolePermissionsBoundary",
      "iam:DeleteRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole", "iam:PassRole",
    ]
    resources = [for n in ["zuz-deploy", "zuz-break-glass"] : "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/${n}"]
  }

  # T-1297: the break-glass alarm. The pipeline could otherwise delete, disable or retarget the rule that pages on an assume.
  statement {
    sid       = "DenyBreakGlassAlarm"
    effect    = "Deny"
    actions   = local.break_glass_alarm_actions
    resources = local.break_glass_alarm_rule_arns
  }

  # zuz-deploy may not chain into itself to refresh a session around a revoked one. Break-glass is also in the pipeline guard's
  # AdministrationRoles (T-0085); kept there.
  statement {
    sid       = "DenyGuardedRoleSessions"
    effect    = "Deny"
    actions   = ["sts:AssumeRole", "sts:TagSession"]
    resources = [for n in ["zuz-deploy", "zuz-break-glass"] : "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/${n}"]
  }

  # No AWS administrator policy on any zuz-* role (a task role such as zuz-api-task included). iam:AttachRolePolicy is the only role
  # action keyed on iam:PolicyARN that grants anything: Detach only removes (and is denied on the guarded roles above), and a
  # permissions boundary only restricts. Residual: iam:PutRolePolicy on a task role can still write an inline "*" policy; T-1314's
  # boundary closes it.
  statement {
    sid       = "DenyAdminPolicies"
    effect    = "Deny"
    actions   = ["iam:AttachRolePolicy"]
    resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-*"]
    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values   = [for n in ["AdministratorAccess", "IAMFullAccess", "PowerUserAccess"] : "arn:${data.aws_partition.current.partition}:iam::aws:policy/${n}"]
    }
  }
}

resource "aws_iam_role_policy" "deploy_iam" {
  name   = "zuz-iam-scope"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy_iam.json
}

# ---- permissions boundary (T-1314, option D: the IAM half) ---------------------------------------------------------------------------
# Owner decision 2026-12-10 (specs/tasks/T-1314.md): the boundary built now is Allow * minus the IAM escalation paths (the equivalents of
# staging's DenyIamWrites and DenyDeployRoles, T-0039), minus the break-glass alarm changes and minus the T-0085 pipeline guard's
# statements, which a role zuz-deploy creates and assumes would otherwise escape. It is set on every role this root creates other than zuz-deploy and
# zuz-break-glass (break-glass is administration by design, T-1297; the explicit denies guard both, and an operator changes them), and
# required by DenyUnboundedRoles on any zuz-* role zuz-deploy creates or changes. A ceiling, not a grant: a bounded role has only what its
# own policies give, minus what is denied here, so a role zuz-deploy creates cannot make an IAM write (no inline "*" policy on a task
# role, no retrusting) or pass or assume zuz-deploy or zuz-break-glass. iam:PassRole on other roles and IAM reads stay (the backup role's
# restore policy passes roles).
# T-1401 (owner decision 2026-12-10, "option 1 with a positive allow-list"): the fences cannot be copied into a boundary (a managed policy is at
# most 6,144 characters; the three fences and the pipeline guard total about 14,000, and AWS Backup's snapshot names and cross-account copy
# would break under them). So zuz-prod-boundary is an allow-list: one Allow of only the services some ZuZ runtime role uses
# (local.boundary_allow_actions; every other service, EC2 to Route 53, is outside the ceiling and so refused), plus the IAM and pipeline
# denies and a compact name or tag fence for each allowed service that could touch a legacy resource. zuz-prod-backup and the RDS Enhanced
# Monitoring role need services outside the list (ec2, dynamodb, rds, the account-wide RDSOSMetrics log group), so they carry
# zuz-prod-service-role-boundary instead: Allow *, the IAM denies, nothing else. zuz-prod-boundary-guard keeps zuz-deploy from changing
# either role or moving a zuz-* role to a boundary it does not belong on.
# Guarded set: the boundary and its guard policy are created and changed only by an operator apply; zuz-deploy has no iam:CreatePolicy,
# and zuz-prod-boundary-guard denies it the rest.

locals {
  # DenyBreakGlassAlarm's actions and rules (zuz-iam-scope) and the boundary's copy of it are these two, so they cannot drift.
  break_glass_alarm_actions   = ["events:DeleteRule", "events:DisableRule", "events:PutRule", "events:RemoveTargets", "events:PutTargets"]
  break_glass_alarm_rule_arns = [for n in [local.break_glass_rule_name, local.access_role_rule_name] : "arn:${data.aws_partition.current.partition}:events:${var.region}:${var.account_id}:rule/${n}"]
  deploy_boundary_arn         = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:policy/zuz-prod-boundary"
  boundary_guard_policy_arn   = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:policy/zuz-prod-boundary-guard"
  guarded_role_arns           = [for n in ["zuz-deploy", "zuz-break-glass"] : "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/${n}"]
  # T-1315: the boundary of the prod pipeline's own roles (envs/prod-pipeline), which cannot carry zuz-prod-boundary (see below).
  pipeline_boundary_arn = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:policy/zuz-prod-pipeline-boundary"
  # T-1401: the boundary of the two service roles that cannot live under zuz-prod-boundary's allow-list (below).
  service_boundary_arn = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:policy/zuz-prod-service-role-boundary"
  service_role_arns    = [for n in ["${local.name}-backup", "${local.name}-rds-monitoring"] : "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/${n}"]
  boundary_policy_arns = [local.deploy_boundary_arn, local.pipeline_boundary_arn, local.service_boundary_arn, local.boundary_guard_policy_arn]

  # The IAM-escalation denies, one list for zuz-prod-boundary and zuz-prod-pipeline-boundary (T-1315), so they cannot drift.
  boundary_iam_write_actions = [
    "iam:Create*", "iam:Delete*", "iam:Put*", "iam:Attach*", "iam:Detach*", "iam:Update*", "iam:Add*", "iam:Remove*", "iam:Set*",
    "iam:Tag*", "iam:Untag*", "iam:Upload*", "iam:Change*", "iam:Reset*", "iam:Enable*", "iam:Deactivate*", "iam:Resync*",
  ]
  boundary_deploy_role_actions = ["iam:PassRole", "sts:AssumeRole", "sts:TagSession"]
}

# The services the ZuZ runtime roles use, and nothing more (T-1401 audit, tests/prod-iam-boundary.tftest.hcl pins the list):
#   ecr             the ECS task execution roles' managed policy (AmazonECSTaskExecutionRolePolicy: image pulls; the repositories are club-shared's)
#   logs            the same policy (CreateLogStream, PutLogEvents), the VPC flow-log role
#   secretsmanager  the execution roles' secret injection (the services' and the migrate task's)
#   kms             the execution roles' decrypt of those secrets and of the log key
#   ses, sms-voice  module.ses's task policy (SendEmail, SendTextMessage on the task roles)
# Not here, on purpose: s3, ssm, rds and rds-db (no runtime role uses them; the name fences for them stay in local.legacy_fence_zuz_names, and
# a test refuses to let one into the list without its fence), ec2, elasticloadbalancing, ecs, backup, dynamodb, events, codepipeline,
# codebuild, iam, sts and the rest. A new runtime need for one of them is an operator edit of this list, with its fence.
locals {
  boundary_allow_actions = ["ecr:*", "logs:*", "secretsmanager:*", "kms:*", "ses:*", "sms-voice:*"]

  boundary_guard_by_sid = { for g in local.pipeline_guard_statements : g.Sid => g }
  # The pipeline guard's data statements (parameters, artifact bucket, GitHub token secret, key alias) as one Deny, built from the very same
  # list zuz-prod-pipeline-guard renders. The pipeline guard's other statements name services outside the allow-list (codepipeline,
  # codebuild, iam, sts, events, codeconnections), which the ceiling already refuses.
  boundary_pipeline_data_sids = ["PipelineParameters", "ArtifactBucket", "GitHubTokenSecret", "ArtifactKeyAlias"]

  # RDS's managed master secret (rds!db-<id>) is not a ZuZ name, but the migrate task's execution role reads it at run time; a bounded role
  # may too (zuz-deploy's own fence still refuses it). The exemption from LegacySecrets is for reads only: RdsSecretsReadOnly denies every
  # other action on these secrets. Residual, in docs/setup/prod-legacy.md: a legacy RDS-managed master secret can be read (not changed).
  boundary_rds_secret   = "${local.legacy_fence_in["secretsmanager"]}:secret:rds!db-*"
  boundary_secret_names = concat(local.legacy_fence_zuz_names.secretsmanager, [local.boundary_rds_secret])

  boundary_statements = concat(
    [
      { sid = "Ceiling", effect = "Allow", actions = local.boundary_allow_actions, resources = ["*"] },
      { sid = "DenyIamWrites", effect = "Deny", actions = local.boundary_iam_write_actions, resources = ["*"] },
      { sid = "DenyDeployRoles", effect = "Deny", actions = local.boundary_deploy_role_actions, resources = local.guarded_role_arns },
      { sid = "DenyBreakGlassAlarm", effect = "Deny", actions = local.break_glass_alarm_actions, resources = local.break_glass_alarm_rule_arns },
      {
        sid       = "DenyPipelineData"
        effect    = "Deny"
        actions   = distinct(flatten([for k in local.boundary_pipeline_data_sids : local.boundary_guard_by_sid[k].Action]))
        resources = distinct(flatten([for k in local.boundary_pipeline_data_sids : local.boundary_guard_by_sid[k].Resource]))
      },
      {
        sid       = "ArtifactKey"
        effect    = "Deny"
        actions   = local.boundary_guard_by_sid["ArtifactKey"].Action
        resources = local.boundary_guard_by_sid["ArtifactKey"].Resource
        conditions = flatten([
          for op, m in local.boundary_guard_by_sid["ArtifactKey"].Condition : [for k, v in m : { test = op, variable = k, values = v }]
        ])
      },
      { sid = "LegacySecrets", effect = "Deny", actions = ["secretsmanager:*"], not_resources = local.boundary_secret_names },
      { sid = "RdsSecretsReadOnly", effect = "Deny", not_actions = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"], resources = [local.boundary_rds_secret] },
      # T-2186: a secret is written under the events prefix only.
      { sid = "SecretWrites", effect = "Deny", actions = local.secret_write_actions, not_resources = [local.events_secret_arn] },
      { sid = "LegacyLogs", effect = "Deny", actions = ["logs:*"], not_resources = local.legacy_fence_zuz_names.logs },
      { sid = "SendFenceAll", effect = "Deny", actions = ["ses:*", "sms-voice:*"], not_resources = local.send_fence_allowed },
    ],
    [for s in local.send_fence_statements : s if s.sid == "SendFenceManage"],
    [for s in local.tag_fence_tag_statements : merge({ effect = "Deny" }, s) if s.sid == "TagKms"],
  )
}

data "aws_iam_policy_document" "deploy_boundary" {
  # tfsec:ignore:aws-iam-no-policy-wildcards A permissions boundary is a ceiling, not a grant: it allows nothing a role's own policies do not.
  dynamic "statement" {
    for_each = local.boundary_statements
    content {
      sid           = statement.value.sid
      effect        = statement.value.effect
      actions       = try(statement.value.actions, null)
      not_actions   = try(statement.value.not_actions, null)
      resources     = try(statement.value.resources, null)
      not_resources = try(statement.value.not_resources, null)
      dynamic "condition" {
        for_each = try(statement.value.conditions, [])
        content {
          test     = condition.value.test
          variable = condition.value.variable
          values   = condition.value.values
        }
      }
    }
  }
}

resource "aws_iam_policy" "deploy_boundary" {
  name        = "zuz-prod-boundary"
  description = "Permissions boundary of every zuz-* role envs/prod creates and zuz-deploy creates or changes (T-1314, T-1401): an allow-list of services, no IAM write, no pass or assume of zuz-deploy or zuz-break-glass, the pipeline's data and the legacy fences. Operator apply only."
  policy      = data.aws_iam_policy_document.deploy_boundary.json
  tags        = local.tags
}

# T-1315 (design change, decided 2026-12-10): the prod pipeline's four roles (envs/prod-pipeline) cannot carry zuz-prod-boundary: its
# pipeline guard denies exactly what they do (approve or start the pipeline, run its CodeBuild projects, write the artifact bucket, key and
# secret and the pipeline's parameters). They get this policy instead: the same ceiling and the same IAM-escalation denies (the two locals
# above), and none of the pipeline guard or the break-glass alarm deny. Like zuz-prod-boundary it is created by an operator apply of this
# root, before envs/prod-pipeline (which reads it with a data source and fails the plan if it is missing), and zuz-prod-boundary-guard
# keeps zuz-deploy from changing it.
data "aws_iam_policy_document" "pipeline_boundary" {
  # tfsec:ignore:aws-iam-no-policy-wildcards A permissions boundary is a ceiling, not a grant: it allows nothing a role's own policies do not.
  statement {
    sid       = "Ceiling"
    effect    = "Allow"
    actions   = ["*"]
    resources = ["*"]
  }

  statement {
    sid       = "DenyIamWrites"
    effect    = "Deny"
    actions   = local.boundary_iam_write_actions
    resources = ["*"]
  }

  statement {
    sid       = "DenyDeployRoles"
    effect    = "Deny"
    actions   = local.boundary_deploy_role_actions
    resources = local.guarded_role_arns
  }
}

resource "aws_iam_policy" "pipeline_boundary" {
  name        = "zuz-prod-pipeline-boundary"
  description = "Permissions boundary of the prod pipeline's zuz-prod-pipeline-* roles (T-1315): no IAM write, no pass or assume of zuz-deploy or zuz-break-glass. Operator apply only."
  policy      = data.aws_iam_policy_document.pipeline_boundary.json
  tags        = local.tags
}

# T-1401: the boundary of the two roles an AWS service assumes, zuz-prod-backup (AWS Backup: ec2, dynamodb, rds, the awsbackup:* snapshot
# names, the copy into the shared account's vault) and the RDS Enhanced Monitoring role (the account-wide RDSOSMetrics log group), which
# need what zuz-prod-boundary's allow-list and fences refuse. The same ceiling and IAM denies as the pipeline's boundary (the same two locals),
# plus the break-glass alarm and the pipeline guard (the same locals as zuz-prod-boundary); nothing else. Nothing but AWS Backup and RDS can assume either role, zuz-prod-boundary-guard's DenyServiceRoleChanges keeps zuz-deploy
# from retrusting or re-policying them, and guard.sh refuses a plan that changes them or this policy.
data "aws_iam_policy_document" "service_role_boundary" {
  # tfsec:ignore:aws-iam-no-policy-wildcards A permissions boundary is a ceiling, not a grant: it allows nothing a role's own policies do not.
  statement {
    sid       = "Ceiling"
    effect    = "Allow"
    actions   = ["*"]
    resources = ["*"]
  }

  statement {
    sid       = "DenyIamWrites"
    effect    = "Deny"
    actions   = local.boundary_iam_write_actions
    resources = ["*"]
  }

  statement {
    sid       = "DenyDeployRoles"
    effect    = "Deny"
    actions   = local.boundary_deploy_role_actions
    resources = local.guarded_role_arns
  }

  # The denies zuz-prod-backup had under T-1314 and must keep: AWS Backup's managed restore policy is broad and AWS may widen it, and
  # anyone who can start a backup job and pass this role gets its reach. The break-glass alarm and the T-0085 pipeline guard, the very same
  # statements (local.break_glass_alarm_* and local.pipeline_guard_statements) zuz-prod-boundary renders. Neither service role uses any of them.
  statement {
    sid       = "DenyBreakGlassAlarm"
    effect    = "Deny"
    actions   = local.break_glass_alarm_actions
    resources = local.break_glass_alarm_rule_arns
  }

  dynamic "statement" {
    for_each = local.pipeline_guard_statements
    content {
      sid       = statement.value.Sid
      effect    = statement.value.Effect
      actions   = statement.value.Action
      resources = statement.value.Resource
      dynamic "condition" {
        for_each = flatten([for op, m in try(statement.value.Condition, {}) : [for k, v in m : { test = op, variable = k, values = v }]])
        content {
          test     = condition.value.test
          variable = condition.value.variable
          values   = condition.value.values
        }
      }
    }
  }
}

resource "aws_iam_policy" "service_role_boundary" {
  name        = "zuz-prod-service-role-boundary"
  description = "Permissions boundary of zuz-prod-backup and the RDS Enhanced Monitoring role (T-1401): no IAM write, no pass or assume of zuz-deploy or zuz-break-glass, the break-glass alarm and the pipeline guard. Operator apply only."
  policy      = data.aws_iam_policy_document.service_role_boundary.json
  tags        = local.tags
}

# zuz-deploy's side, in a managed policy of its own: its inline policies (zuz-iam-scope, the pipeline guard, the legacy fence) have no room.
# Attached to zuz-deploy below; zuz-iam-scope's DenyGuardedRoles refuses zuz-deploy any attach or detach on itself, so it cannot drop this.
locals {
  boundary_guard_statements = [
    {
      # Deliberately NOT here: iam:UpdateAssumeRolePolicy (retrusting). iam:PermissionsBoundary is not a condition key of that action, so a
      # StringNotEquals on it would be true for every call and deny them all; zuz-iam-scope's DenyGuardedRoles and the pipeline guard's
      # PipelineRoles name the roles that must not be retrusted (zuz-deploy, zuz-break-glass, zuz-prod-pipeline*), DenyServiceRoleChanges the
      # two service roles, and every other zuz-* role is bounded, so a retrust gives no more than the boundary allows.
      # Every role but the two service roles (NotResource: IAM has no "zuz-* except these") may be created, have its policies changed or get a
      # boundary only with zuz-prod-boundary. A role with no boundary has no iam:PermissionsBoundary key, and StringNotEquals is true for an
      # absent key, so this denies it. Roles outside zuz-* are not zuz-deploy's to change at all (nothing allows it), so this adds no refusal.
      sid           = "DenyUnboundedRoles"
      effect        = "Deny"
      actions       = ["iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePermissionsBoundary"]
      not_resources = local.service_role_arns
      conditions    = [{ test = "StringNotEquals", variable = "iam:PermissionsBoundary", values = [aws_iam_policy.deploy_boundary.arn] }]
    },
    {
      # The two service roles carry zuz-prod-service-role-boundary and no other (zuz-prod-boundary's allow-list would break them).
      sid        = "DenyUnboundedServiceRoles"
      effect     = "Deny"
      actions    = ["iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePermissionsBoundary"]
      resources  = local.service_role_arns
      conditions = [{ test = "StringNotEquals", variable = "iam:PermissionsBoundary", values = [aws_iam_policy.service_role_boundary.arn] }]
    },
    {
      # The two service roles are never retrusted, re-policied, re-bounded or re-tagged by zuz-deploy (an operator apply changes them): a
      # retrust would let another principal use the exemption from zuz-prod-boundary's fences.
      sid    = "DenyServiceRoleChanges"
      effect = "Deny"
      actions = [
        "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:DeleteRolePolicy",
        "iam:PutRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole", "iam:DeleteRole",
      ]
      resources = local.service_role_arns
    },
    {
      sid       = "DenyBoundaryRemoval"
      effect    = "Deny"
      actions   = ["iam:DeleteRolePermissionsBoundary"]
      resources = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/zuz-*"]
    },
    {
      sid       = "DenyBoundaryPolicies"
      effect    = "Deny"
      actions   = ["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:TagPolicy", "iam:UntagPolicy"]
      resources = local.boundary_policy_arns
    },
    {
      # Terraform's refresh of the aws_iam_policy resources: read them, nothing else.
      sid       = "ReadBoundaryPolicies"
      effect    = "Allow"
      actions   = ["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyTags", "iam:ListPolicyVersions"]
      resources = local.boundary_policy_arns
    },
  ]
}

data "aws_iam_policy_document" "deploy_boundary_guard" {
  dynamic "statement" {
    for_each = local.boundary_guard_statements
    content {
      sid           = statement.value.sid
      effect        = statement.value.effect
      actions       = statement.value.actions
      resources     = try(statement.value.resources, null)
      not_resources = try(statement.value.not_resources, null)
      dynamic "condition" {
        for_each = try(statement.value.conditions, [])
        content {
          test     = condition.value.test
          variable = condition.value.variable
          values   = condition.value.values
        }
      }
    }
  }
}

resource "aws_iam_policy" "deploy_boundary_guard" {
  name        = "zuz-prod-boundary-guard"
  description = "T-1314: zuz-deploy may not create or change an unbounded zuz-* role, remove a boundary, or change zuz-prod-boundary or this policy"
  policy      = data.aws_iam_policy_document.deploy_boundary_guard.json
  tags        = local.tags
}

resource "aws_iam_role_policy_attachment" "deploy_boundary_guard" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy_boundary_guard.arn
}

output "deploy_boundary_arn" {
  description = "The ARN of zuz-prod-boundary, the permissions boundary of every zuz-* role this root creates but zuz-deploy and zuz-break-glass (T-1314); infra/prod-pipeline's roles name it (T-1315)."
  value       = aws_iam_policy.deploy_boundary.arn
}

output "pipeline_boundary_arn" {
  description = "The ARN of zuz-prod-pipeline-boundary, the permissions boundary of the prod pipeline's roles (T-1315); envs/prod-pipeline composes the same ARN from its name and reads it."
  value       = aws_iam_policy.pipeline_boundary.arn
}

output "pipeline_boundary_statements" {
  description = "The statements of zuz-prod-pipeline-boundary as rendered into its document (sid, effect, actions, resources, conditions), for the test that judges them."
  value = [for s in data.aws_iam_policy_document.pipeline_boundary.statement : {
    sid        = s.sid
    effect     = s.effect
    actions    = tolist(s.actions)
    resources  = tolist(s.resources)
    conditions = [for c in s.condition : { test = c.test, variable = c.variable, values = tolist(c.values) }]
  }]
}

output "deploy_boundary_statements" {
  description = "The statements of zuz-prod-boundary as rendered into its document (sid, effect, actions or not_actions, resources or not_resources, conditions), for the test that judges them."
  value = [for s in data.aws_iam_policy_document.deploy_boundary.statement : {
    sid           = s.sid
    effect        = s.effect
    actions       = s.actions == null ? [] : tolist(s.actions)
    not_actions   = s.not_actions == null ? [] : tolist(s.not_actions)
    resources     = s.resources == null ? [] : tolist(s.resources)
    not_resources = s.not_resources == null ? [] : tolist(s.not_resources)
    conditions    = [for c in s.condition : { test = c.test, variable = c.variable, values = tolist(c.values) }]
  }]
}

output "deploy_boundary_document" {
  description = "zuz-prod-boundary as one policy document (minified JSON of the rendered statements), for the size bound and for the evaluator's probes."
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [for s in data.aws_iam_policy_document.deploy_boundary.statement : merge(
      { Sid = s.sid, Effect = s.effect },
      try(length(s.actions), 0) == 0 ? {} : { Action = tolist(s.actions) },
      try(length(s.not_actions), 0) == 0 ? {} : { NotAction = tolist(s.not_actions) },
      try(length(s.resources), 0) == 0 ? {} : { Resource = tolist(s.resources) },
      try(length(s.not_resources), 0) == 0 ? {} : { NotResource = tolist(s.not_resources) },
      length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } },
    )]
  })
}

output "service_role_boundary_arn" {
  description = "The ARN of zuz-prod-service-role-boundary, the permissions boundary of zuz-prod-backup and the RDS Enhanced Monitoring role (T-1401)."
  value       = aws_iam_policy.service_role_boundary.arn
}

output "service_role_boundary_statements" {
  description = "The statements of zuz-prod-service-role-boundary as rendered into its document (sid, effect, actions, resources, conditions), for the test that judges them."
  value = [for s in data.aws_iam_policy_document.service_role_boundary.statement : {
    sid        = s.sid
    effect     = s.effect
    actions    = tolist(s.actions)
    resources  = tolist(s.resources)
    conditions = [for c in s.condition : { test = c.test, variable = c.variable, values = tolist(c.values) }]
  }]
}

output "pipeline_guard_statements" {
  description = "The T-0085 pipeline guard's statements (the list zuz-prod-pipeline-guard renders), for the test that judges the boundary against them."
  value       = local.pipeline_guard_statements
}

output "deploy_boundary_guard_statements" {
  description = "The statements of the managed policy zuz-prod-boundary-guard (sid, effect, actions, resources, conditions), for the test that judges them."
  value       = local.boundary_guard_statements
}

# ---- legacy fence (T-1312) -------------------------------------------------------------------------------------------------------
# Prod is the existing account, and it also runs legacy systems (Metabase, MariaDB, Elasticsearch, Lambdas, EC2, the bpay-terraform-state
# bucket, SES and SMS identities). zuz-deploy holds PowerUserAccess on *, so a reviewed envs/prod change, or anything that reaches the
# role (the prod pipeline's deploy build), could read or delete them. This inline policy is a default deny by NAME: in each service below,
# an action on a resource that is not named as ZuZ names its own is denied. No list of legacy resources lives in the code (the legacy
# names appear only as test probes), so a new legacy resource is fenced from the day it exists. docs/setup/prod-legacy.md has the step 0
# inventory, the name rule a new ZuZ resource must follow, and how to see a denial in CloudTrail.
#
# What is NOT fenced, deliberately (all in docs/setup/prod-legacy.md): List*/Describe* calls and every other action whose resource is `*`
# (Terraform's refresh needs them, and a name rule cannot judge them); EC2, VPC, ELB, ECS, KMS and other tag-scoped services (T-1313);
# ses:Send* and sms-voice:Send* (T-1318's send fence: phone numbers have generated ids, so a name rule would deny ZuZ's own send).
# Accounts and regions: the ZuZ patterns pin var.account_id and take any region (the stack, DR, SES and EUM regions differ).
# Elasticsearch/OpenSearch (es), Lambda and DynamoDB are services ZuZ does not use: every action on them is denied outright (Resource *,
# no ZuZ-name carve-out: lambda:CreateFunction on a zuz-* name would otherwise be a bypass until T-1314's boundary), list calls included. The `Action` lists of the other services are written
# as verb prefixes; each was checked against the Service Authorization Reference so it matches no list/describe action ZuZ's Terraform
# calls (tests/prod-legacy-fence.tftest.hcl probes the ones it uses). A few `*`-resource account-level writes match the prefixes too and
# are denied as well (ses:PutAccount*, sms-voice:Set*SpendLimitOverride, s3:PutStorageLensConfiguration, rds:CreateDBProxy ...): ZuZ
# uses none of them.
# The statements are a local so T-1314's permission boundary reuses them; the role is zuz-deploy's own, so (DenyGuardedRoles) the fence
# can be changed only by an operator apply, as zuz-iam-scope and the pipeline guard are.
locals {
  legacy_fence_arn = "arn:${data.aws_partition.current.partition}"
  legacy_fence_in  = { for svc in ["rds", "es", "lambda", "dynamodb", "secretsmanager", "ssm", "logs", "ses", "sms-voice"] : svc => "arn:${data.aws_partition.current.partition}:${svc}:*:${var.account_id}" }

  # T-1401: what counts as a ZuZ name, per service, written once: zuz-deploy's fence below and zuz-prod-boundary's name fences (the
  # services in the boundary's allow-list) both read these, so the two cannot drift.
  legacy_fence_zuz_names = {
    s3             = ["${local.legacy_fence_arn}:s3:::zuz-*"]
    rds            = ["${local.legacy_fence_in["rds"]}:*:zuz-*", "${local.legacy_fence_in["rds"]}:pg:default.*", "${local.legacy_fence_in["rds"]}:og:default:*"]
    secretsmanager = ["${local.legacy_fence_in["secretsmanager"]}:secret:zuz/*"]
    ssm            = ["${local.legacy_fence_in["ssm"]}:parameter/zuz/*"]
    logs           = [for g in ["/zuz/*", "aws-waf-logs-zuz-*"] : "${local.legacy_fence_in["logs"]}:log-group:${g}"]
  }

  legacy_fence_statements = [
    {
      sid = "LegacyS3"
      actions = [
        "s3:GetBucket*", "s3:PutBucket*", "s3:DeleteBucket*", "s3:CreateBucket*", "s3:UpdateBucket*", "s3:ListBucket*",
        "s3:GetObject*", "s3:PutObject*", "s3:DeleteObject*", "s3:UpdateObject*", "s3:RestoreObject", "s3:Replicate*",
        "s3:Get*Configuration", "s3:Put*Configuration", "s3:ListMultipartUploadParts", "s3:AbortMultipartUpload",
        "s3:BypassGovernanceRetention", "s3:TagResource", "s3:UntagResource",
      ]
      not_resources = local.legacy_fence_zuz_names.s3
    },
    {
      # The two default groups are what a create names when the module sets no option group; they are AWS's, not a legacy resource's.
      sid = "LegacyRds"
      actions = [
        "rds:Create*", "rds:Delete*", "rds:Modify*", "rds:Restore*", "rds:Start*", "rds:Stop*", "rds:Reboot*", "rds:Promote*",
        "rds:Failover*", "rds:Switchover*", "rds:Copy*", "rds:Download*", "rds:Enable*", "rds:Disable*", "rds:Add*", "rds:Remove*",
        "rds:ApplyPendingMaintenanceAction", "rds:Reset*", "rds:ListTagsForResource",
        # IAM database login: the resource carries a generated instance id, so no name matches and every login is refused.
        "rds-db:connect",
      ]
      not_resources = local.legacy_fence_zuz_names.rds
    },
    {
      sid       = "LegacyElasticsearch"
      actions   = ["es:*"]
      resources = ["*"]
    },
    {
      sid       = "LegacyLambda"
      actions   = ["lambda:*"]
      resources = ["*"]
    },
    {
      sid       = "LegacyDynamoDb"
      actions   = ["dynamodb:*"]
      resources = ["*"]
    },
    {
      # RDS's own managed master secret (rds!db-<id>) is not ZuZ-named: it is created by RDS with the instance, in an operator apply.
      sid = "LegacySecrets"
      actions = [
        "secretsmanager:CreateSecret", "secretsmanager:Delete*", "secretsmanager:DescribeSecret", "secretsmanager:GetResourcePolicy",
        "secretsmanager:GetSecretValue", "secretsmanager:Put*", "secretsmanager:Replicate*", "secretsmanager:Restore*",
        "secretsmanager:Rotate*", "secretsmanager:Tag*", "secretsmanager:Untag*", "secretsmanager:Update*",
        "secretsmanager:RemoveRegionsFromReplication", "secretsmanager:StopReplicationToReplica", "secretsmanager:CancelRotateSecret",
      ]
      not_resources = local.legacy_fence_zuz_names.secretsmanager
    },
    {
      sid = "LegacyParameters"
      actions = [
        "ssm:GetParameter*", "ssm:PutParameter", "ssm:DeleteParameter*", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
        "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
      ]
      not_resources = local.legacy_fence_zuz_names.ssm
    },
    {
      # Log groups under ZuZ's own prefixes only, never /aws/*: /zuz/* is the services', flow logs' and VPN's, and aws-waf-logs-zuz-* is
      # the one /aws-style form envs/prod plans (WAF fixes the prefix). RDS's log exports, ECS Container Insights and CodeBuild's groups
      # (/aws/rds/instance/zuz-*, /aws/ecs/containerinsights/zuz-*, /aws/codebuild/zuz-*) are created by those services or by another root,
      # not by this one, so they are not carved out: an operator changes them.
      sid = "LegacyLogs"
      actions = [
        "logs:CreateLogG*", "logs:CreateLogS*", "logs:CreateExportTask", "logs:DeleteLogG*", "logs:DeleteLogS*", "logs:DeleteRet*",
        "logs:DeleteS*", "logs:DeleteM*", "logs:DeleteDat*", "logs:PutL*", "logs:PutRet*", "logs:PutSu*", "logs:PutM*", "logs:PutDat*", "logs:PutT*", "logs:PutAccountPolicy", "logs:PutIndexPolicy",
        "logs:GetLogE*", "logs:GetLogG*", "logs:GetLogR*", "logs:GetQ*", "logs:FilterLogEvents", "logs:Start*", "logs:Unmask",
        "logs:Tag*", "logs:Untag*", "logs:AssociateKmsKey", "logs:DisassociateKmsKey",
      ]
      not_resources = local.legacy_fence_zuz_names.logs
    },
    {
      # Manage actions only: ses:Send* is T-1318's (the identity is shared with legacy).
      sid           = "LegacySesManage"
      actions       = ["ses:Create*", "ses:Delete*", "ses:Put*", "ses:Update*", "ses:Associate*", "ses:Disassociate*", "ses:Replicate*", "ses:Set*", "ses:Verify*", "ses:TagResource", "ses:UntagResource"]
      not_resources = ["${local.legacy_fence_in["ses"]}:identity/${var.domain}", "${local.legacy_fence_in["ses"]}:configuration-set/zuz-*"]
    },
    {
      # A pool's ARN carries a generated id, not a name, so no pool matches zuz-*: every pool change is an operator's, as is a number's.
      sid = "LegacySmsManage"
      actions = [
        "sms-voice:Create*", "sms-voice:Delete*", "sms-voice:Put*", "sms-voice:Update*", "sms-voice:Set*", "sms-voice:Associate*",
        "sms-voice:Disassociate*", "sms-voice:Request*", "sms-voice:Release*", "sms-voice:TagResource", "sms-voice:UntagResource",
      ]
      not_resources = ["${local.legacy_fence_in["sms-voice"]}:configuration-set/zuz-*", "${local.legacy_fence_in["sms-voice"]}:pool/zuz-*"]
    },
  ]
}

data "aws_iam_policy_document" "legacy_fence" {
  dynamic "statement" {
    for_each = local.legacy_fence_statements
    content {
      sid           = statement.value.sid
      effect        = "Deny"
      actions       = statement.value.actions
      resources     = try(statement.value.resources, null)
      not_resources = try(statement.value.not_resources, null)
    }
  }
}

resource "aws_iam_role_policy" "deploy_legacy_fence" {
  name   = "zuz-prod-legacy-fence"
  role   = aws_iam_role.deploy.name
  policy = data.aws_iam_policy_document.legacy_fence.json
}

output "legacy_fence_statements" {
  description = "The legacy fence's statements (sid, actions, not_resources), for the test that judges them and for T-1314's boundary."
  value       = local.legacy_fence_statements
}

# ---- tag and name fence (T-1313) --------------------------------------------------------------------------------------------------
# Part 2 of 3 of the legacy scoping. T-1312 fenced the services whose resources carry a name ZuZ chooses. EC2 and VPC, ELB, ECS, KMS, ACM,
# CloudFront, WAF, CloudWatch, SNS and Backup name most of their resources by a generated id (instances, security groups, keys,
# distributions), so a name rule cannot fence them; a tag can, provided ZuZ cannot put its tag on someone else's resource. Prod's legacy
# systems carry no Project tag; everything this root creates does (default_tags = local.tags on every provider that creates resources in
# the prod account), so "the resource is tagged Project = zuz" is what ZuZ may change. Two mechanisms, one per service, by what the Service
# Authorization Reference (SAR) lets IAM judge:
#   TAG  (EC2/VPC, KMS, ACM, CloudFront, Backup plans and recovery points): Deny unless aws:ResourceTag/Project is zuz. A create has no
#        resource tag yet, so EC2 takes aws:RequestTag/Project = zuz as its create exemption (and the parents a create builds on, a VPC, a
#        subnet, a security group, a transit gateway, a volume, a snapshot or an image, must themselves be tagged); creates in the other
#        TAG services carry the tag through TagRequiredOnCreate.
#   NAME (ELB, ECS, WAF, SNS, CloudWatch, Backup vaults): Deny unless the ARN carries a zuz-prod* name (local.name), the same shape as T-1312.
#        SAR gives these services' modify and delete actions no aws:ResourceTag key (ECS, WAF, SNS, Backup) or a name in the ARN (ELB, ECS,
#        WAF, CloudWatch), and a name needs no tag to be applied first. A pure create names no resource IAM can match (its ARN is not known
#        yet), so it takes the tag in TagRequiredOnCreate instead.
# No tag hijack: ec2:CreateTags setting Project on a resource that is not already tagged zuz is denied unless it is part of a create
# (ec2:CreateAction is present then), and the tag actions of the other TAG services are plain writes on the resource, denied on an untagged
# one; no tag action may remove the Project key. KMS, ACM and CloudFront have no create-action key, so tagging at create (kms:TagResource
# on a key that does not exist yet) is a plain tag write too: UNVERIFIED against AWS whether the pipeline can create a tagged key,
# certificate or distribution; if not, an operator creates them, and the pipeline changes the tagged ones (docs/setup/prod-legacy.md).
# The SAR gives no resource at all to the write actions of a few resource types (CloudFront cache and origin policies, access controls and
# response headers policies; Backup's other types ...); they stay with PowerUserAccess (the residual list in docs/setup/prod-legacy.md).
#
# Where it lives: zuz-deploy's inline policies are full (T-1312 left about 340 of IAM's 10,240), so the statements are two customer-managed
# policies (6,144 characters each), zuz-prod-tag-fence (EC2/VPC and the tag rules) and zuz-prod-service-fence (the other services), attached to zuz-deploy. Both are in the guarded set:
# zuz-iam-scope's DenyGuardedRoles refuses zuz-deploy any attach or detach on itself, DenyFencePolicyChanges (below) refuses any new
# version, default version or delete of either policy (zuz-deploy has no such Allow anyway: the operator applies them), and the policies
# allow reads of themselves so a pipeline plan can refresh them. guard.sh's list gets the policies' addresses in T-1387.
# The statements are locals so T-1314's boundary reuses them (local.tag_fence_statements: the Deny statements only).
locals {
  tag_fence_in = {
    for svc in ["ec2", "kms", "acm", "elasticloadbalancing", "ecs", "wafv2", "sns", "cloudwatch", "backup"] :
    svc => "arn:${data.aws_partition.current.partition}:${svc}:*:${var.account_id}"
  }
  tag_fence_cloudfront = "arn:${data.aws_partition.current.partition}:cloudfront::${var.account_id}"
  tag_fence_policy_arns = {
    for n in ["zuz-prod-tag-fence", "zuz-prod-service-fence"] : n => "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:policy/${n}"
  }
  # The tag: Project = zuz is local.tags' own, so the fence and the provider's default_tags cannot drift.
  tag_fence_res_cond = { test = "StringNotEquals", variable = "aws:ResourceTag/Project", values = [local.tags["Project"]] }
  tag_fence_req_cond = { test = "StringNotEquals", variable = "aws:RequestTag/Project", values = [local.tags["Project"]] }
  # The name ZuZ gives its own in the NAME services: zuz-prod, zuz-prod-api-il, zuz-prod-admin ...
  tag_fence_name = local.name

  # EC2 write verbs, every one of them (each checked against SAR: no read action starts with one, except two client-configuration exports).
  tag_fence_ec2_verbs = [for v in [
    "Accept", "Advertise", "Allocate", "Apply", "Assign", "Associate", "Attach", "Authorize", "Batch", "Bundle", "Cancel", "Confirm", "Copy",
    "Create", "Delete", "Deprovision", "Deregister", "Detach", "Disable", "Disassociate", "Enable", "Export", "Failover", "Import", "Inject",
    "Lock", "Modify", "Monitor", "Move", "Pause", "Provision", "Purchase", "Put", "Reboot", "Register", "Reject", "Release", "Replace",
    "Report", "Request", "Reset", "Restore", "Revoke", "Run", "Send", "Start", "Stop", "Terminate", "Unassign", "Unlock", "Unmonitor",
    "Update", "Withdraw",
  ] : "ec2:${v}*"]

  # The tag statements: each a Deny, its `conditions` ANDed.
  tag_fence_tag_statements = [
    {
      # Any EC2 write on a resource that is not tagged zuz, unless the request itself sets Project = zuz (a create of a new ZuZ resource, where
      # the resource has no tag yet). Resource "*" also catches the account-level writes (ec2:Enable*EbsEncryption*, ...): ZuZ uses none.
      # The sensitive reads of a legacy host (its password, its console) are in too.
      sid        = "TagEc2Writes"
      actions    = concat(local.tag_fence_ec2_verbs, ["ec2:GetPasswordData", "ec2:GetConsole*"])
      resources  = ["*"]
      conditions = [local.tag_fence_res_cond, local.tag_fence_req_cond]
    },
    {
      # The parents of a create: building in, attaching to or copying from a legacy VPC, subnet, security group, transit gateway, volume,
      # snapshot or image is judged on the parent's own tag, whatever tag the request sets (a request tagged Project = zuz would pass the
      # statement above). Grouped so that no action in a group creates a type in its Resource list (SAR: each group's actions only name
      # those types as existing resources). Not covered, left to PowerUserAccess (docs/setup/prod-legacy.md): the source of ec2:CopySnapshot
      # and ec2:CopyImage (SAR lists only the new resource), and parents that ZuZ does not use (IPAM, local gateways, Verified Access ...).
      sid = "TagEc2ParentsNet"
      actions = [
        "ec2:CreateTransitGateway?*", "ec2:CreateVpc?*", "ec2:CreateTraffic*", "ec2:Request*", "ec2:CreateMac*", "ec2:CreateNat*", "ec2:CreateFlow*",
        "ec2:CreateImage", "ec2:CreateLocal*", "ec2:CreateSubnet", "ec2:CreateRoute*", "ec2:CreateEgress*", "ec2:CreateClient*", "ec2:CreateCarrier*",
        "ec2:CreateReplace*", "ec2:CreateInstance*", "ec2:CreateVerified*", "ec2:CreateSecurity*", "ec2:CreateSnapshots", "ec2:CreateDelegate*",
        "ec2:CreateNetworkAcl", "ec2:CreateVpnConnection", "ec2:CreateVpnConcentrator", "ec2:CreateNetworkInsights*",
      ]
      resources  = [for t in ["vpc", "instance", "transit-gateway", "network-interface", "elastic-ip", "internet-gateway", "vpn-gateway"] : "${local.tag_fence_in["ec2"]}:${t}/*"]
      conditions = [local.tag_fence_res_cond]
    },
    {
      sid = "TagEc2ParentsSubnet"
      actions = [
        "ec2:Request*", "ec2:Authorize*", "ec2:CreateNetwork*", "ec2:Register*", "ec2:CreateNat*", "ec2:ImportImage", "ec2:CreateFleet", "ec2:CreateFlow*",
        "ec2:CreateVolume", "ec2:RunInstances", "ec2:CreateClient*", "ec2:CreateTransit*", "ec2:CreateReplace*", "ec2:CreateInstance*",
        "ec2:CreateVerified*", "ec2:CreateVpcBlock*", "ec2:CreateVpcEndpoint", "ec2:CreateRouteServer*", "ec2:CreateApplication*",
      ]
      resources = concat(
        [for t in ["subnet", "security-group", "route-table", "launch-template", "key-pair", "vpc-peering-connection"] : "${local.tag_fence_in["ec2"]}:${t}/*"],
        ["arn:${data.aws_partition.current.partition}:ec2:*::snapshot/*"],
      )
      conditions = [local.tag_fence_res_cond]
    },
    {
      sid = "TagEc2ParentsVolume"
      actions = [
        "ec2:CreateVpn*", "ec2:CreateFlow*", "ec2:CreateSnapshot", "ec2:CreateTraffic*", "ec2:CreateNetwork*", "ec2:CreateSnapshots",
        "ec2:CreateTransitGatewayRoute*", "ec2:CreateTransitGatewayConnect?*", "ec2:CreateTransitGatewayMetering*",
      ]
      resources  = [for t in ["volume", "vpc-endpoint", "transit-gateway-attachment"] : "${local.tag_fence_in["ec2"]}:${t}/*"]
      conditions = [local.tag_fence_res_cond]
    },
    {
      sid        = "TagEc2ParentsImage"
      actions    = ["ec2:Request*", "ec2:Export*", "ec2:CreateFleet", "ec2:RunInstances", "ec2:CreateImage?*", "ec2:CreateReplace*"]
      resources  = ["arn:${data.aws_partition.current.partition}:ec2:*::image/*"]
      conditions = [local.tag_fence_res_cond]
    },
    {
      # No hijack: ec2:CreateTags that sets Project on a resource not already tagged zuz, unless it is part of a create (ec2:CreateAction
      # is set only then, by EC2 itself).
      sid       = "TagEc2HijackAdd"
      actions   = ["ec2:CreateTags"]
      resources = ["*"]
      conditions = [
        { test = "Null", variable = "aws:RequestTag/Project", values = ["false"] },
        local.tag_fence_res_cond,
        { test = "Null", variable = "ec2:CreateAction", values = ["true"] },
      ]
    },
    {
      # The Project key can be removed by no tag action, from any resource (a request that removes it among other keys included).
      sid = "TagProjectRemove"
      actions = [
        "ec2:DeleteTags", "kms:UntagResource", "acm:RemoveTagsFromCertificate", "cloudfront:UntagResource", "backup:UntagResource",
      ]
      resources  = ["*"]
      conditions = [{ test = "ForAnyValue:StringEquals", variable = "aws:TagKeys", values = ["Project"] }]
    },
    {
      # ec2:DeleteTags with no Tags parameter deletes every user tag, Project included, and then aws:TagKeys is absent from the request, so
      # TagProjectRemove cannot see it. Terraform always names the keys it removes.
      sid        = "TagEc2DeleteAllTags"
      actions    = ["ec2:DeleteTags"]
      resources  = ["*"]
      conditions = [{ test = "Null", variable = "aws:TagKeys", values = ["true"] }]
    },
    {
      # Everything on a KMS key but the reads (Describe/Get/List: metadata, never the key's use) is judged on the key's tag. CreateKey has
      # resource "*", so key/* does not match it (TagRequiredOnCreate); aliases are not keys (the alias actions also name the key).
      sid         = "TagKms"
      not_actions = ["kms:Describe*", "kms:Get*", "kms:List*"]
      resources   = ["${local.tag_fence_in["kms"]}:key/*"]
      conditions  = [local.tag_fence_res_cond]
    },
    {
      sid        = "TagAcm"
      actions    = ["acm:Delete*", "acm:Renew*", "acm:Revoke*", "acm:Update*", "acm:Resend*", "acm:AddTags*", "acm:RemoveTags*", "acm:ExportCertificate"]
      resources  = ["${local.tag_fence_in["acm"]}:certificate/*"]
      conditions = [local.tag_fence_res_cond]
    },
    {
      # CloudFront: the taggable types only (the others have no tag to judge).
      sid         = "TagCloudFront"
      not_actions = ["cloudfront:Get*", "cloudfront:List*", "cloudfront:Describe*"]
      resources   = [for t in ["distribution", "streaming-distribution", "distribution-tenant", "function", "vpcorigin"] : "${local.tag_fence_cloudfront}:${t}/*"]
      conditions  = [local.tag_fence_res_cond]
    },
    {
      # Backup plans, frameworks, report plans and recovery points have generated ids (vaults are NAME, below).
      sid         = "TagBackup"
      not_actions = ["backup:Describe*", "backup:Get*", "backup:List*", "backup:Search*"]
      resources   = [for t in ["backup-plan", "framework", "report-plan", "recovery-point"] : "${local.tag_fence_in["backup"]}:${t}:*"]
      conditions  = [local.tag_fence_res_cond]
    },
    {
      # A create of a TAG or NAME resource carries Project = zuz (the provider tags at create from default_tags). These actions name no
      # resource IAM can match, so the request tag is the rule. A create without it, or with another value, is denied.
      sid = "TagRequiredOnCreate"
      actions = [
        "kms:CreateKey", "acm:RequestCertificate", "acm:ImportCertificate", "backup:CreateBackupPlan", "backup:CreateBackupVault",
        "elasticloadbalancing:CreateLoadBalancer", "elasticloadbalancing:CreateTargetGroup", "ecs:CreateCluster", "ecs:CreateService",
        "wafv2:CreateWebACL", "wafv2:CreateIPSet", "wafv2:CreateRuleGroup", "wafv2:CreateRegexPatternSet", "sns:CreateTopic",
      ]
      resources  = ["*"]
      conditions = [local.tag_fence_req_cond]
    },
  ]

  # The name statements: Deny unless every resource the request names is a ZuZ name. The Action lists leave out the actions whose resource is
  # "*" (so Terraform's refresh and ecs:DeregisterTaskDefinition stay open) and the pure creates (TagRequiredOnCreate).
  tag_fence_name_statements = [
    {
      sid = "NameElb"
      actions = [
        "elasticloadbalancing:Add*", "elasticloadbalancing:Apply*", "elasticloadbalancing:Attach*", "elasticloadbalancing:Configure*",
        "elasticloadbalancing:CreateAppCookieStickinessPolicy", "elasticloadbalancing:CreateLBCookieStickinessPolicy",
        "elasticloadbalancing:CreateListener", "elasticloadbalancing:CreateLoadBalancer?*", "elasticloadbalancing:CreateRule",
        "elasticloadbalancing:Delete*", "elasticloadbalancing:Deregister*", "elasticloadbalancing:Detach*", "elasticloadbalancing:Disable*",
        "elasticloadbalancing:Enable*", "elasticloadbalancing:Modify*", "elasticloadbalancing:Register*", "elasticloadbalancing:Remove*",
        "elasticloadbalancing:Set*",
      ]
      not_resources = [
        "${local.tag_fence_in["elasticloadbalancing"]}:loadbalancer/${local.tag_fence_name}*",
        "${local.tag_fence_in["elasticloadbalancing"]}:loadbalancer/*/${local.tag_fence_name}*/*",
        "${local.tag_fence_in["elasticloadbalancing"]}:targetgroup/${local.tag_fence_name}*/*",
        "${local.tag_fence_in["elasticloadbalancing"]}:listener/*/${local.tag_fence_name}*/*",
        "${local.tag_fence_in["elasticloadbalancing"]}:listener-rule/*/${local.tag_fence_name}*/*",
      ]
    },
    {
      sid = "NameEcs"
      actions = [
        "ecs:CreateTaskSet", "ecs:Delete*", "ecs:DeregisterContainerInstance", "ecs:ExecuteCommand", "ecs:Put*", "ecs:RunTask", "ecs:StartTask",
        "ecs:StopTask", "ecs:TagResource", "ecs:UntagResource", "ecs:Update*",
      ]
      not_resources = [
        "${local.tag_fence_in["ecs"]}:cluster/${local.tag_fence_name}*",
        "${local.tag_fence_in["ecs"]}:service/${local.tag_fence_name}*/*",
        "${local.tag_fence_in["ecs"]}:task/${local.tag_fence_name}*/*",
        "${local.tag_fence_in["ecs"]}:task-definition/${local.tag_fence_name}*:*",
        "${local.tag_fence_in["ecs"]}:task-set/${local.tag_fence_name}*/*/*",
        "${local.tag_fence_in["ecs"]}:container-instance/${local.tag_fence_name}*/*",
      ]
    },
    {
      # AssociateWebACL names the web ACL and the ALB it protects: both must be ZuZ's.
      sid     = "NameWaf"
      actions = ["wafv2:Associate*", "wafv2:Delete*", "wafv2:Disassociate*", "wafv2:Put*", "wafv2:TagResource", "wafv2:UntagResource", "wafv2:Update*"]
      not_resources = concat(
        [for t in ["webacl", "ipset", "rulegroup", "regexpatternset"] : "${local.tag_fence_in["wafv2"]}:*/${t}/${local.tag_fence_name}*/*"],
        ["${local.tag_fence_in["elasticloadbalancing"]}:loadbalancer/app/${local.tag_fence_name}*/*"],
      )
    },
    {
      sid = "NameSns"
      actions = [
        "sns:Add*", "sns:Confirm*", "sns:Delete*", "sns:Publish", "sns:Put*", "sns:Remove*", "sns:Set*", "sns:Subscribe", "sns:TagResource",
        "sns:Unsubscribe", "sns:UntagResource",
      ]
      not_resources = ["${local.tag_fence_in["sns"]}:${local.tag_fence_name}*"]
    },
    {
      # The dataset type is left out: PutMetricAlarm names it for metric-math alarms and its ARN has no ZuZ name to match.
      sid     = "NameCloudWatch"
      actions = ["cloudwatch:Delete*", "cloudwatch:Disable*", "cloudwatch:Enable*", "cloudwatch:Put*", "cloudwatch:SetAlarmState", "cloudwatch:TagResource", "cloudwatch:UntagResource"]
      not_resources = [
        "${local.tag_fence_in["cloudwatch"]}:alarm:${local.tag_fence_name}*",
        "arn:${data.aws_partition.current.partition}:cloudwatch::${var.account_id}:dashboard/${local.tag_fence_name}*",
        "${local.tag_fence_in["cloudwatch"]}:dataset/*",
      ]
    },
    {
      sid = "NameBackupVault"
      actions = [
        "backup:AssociateBackupVault*", "backup:CopyIntoBackupVault", "backup:DeleteBackupVault*", "backup:DisassociateBackupVault*",
        "backup:PutBackupVault*", "backup:StartBackupJob",
      ]
      not_resources = ["${local.tag_fence_in["backup"]}:backup-vault:${local.tag_fence_name}*"]
    },
  ]

  # What T-1314's boundary reuses: the fence's Deny statements, both policies.
  tag_fence_statements = concat(local.tag_fence_tag_statements, local.tag_fence_name_statements)

  # The two policy documents, as built below.
  tag_fence_policies = {
    "zuz-prod-tag-fence" = concat(
      [for s in slice(local.tag_fence_tag_statements, 0, 8) : merge({ effect = "Deny" }, s)],
      [
        {
          # zuz-deploy has no iam:CreatePolicyVersion and so on (an Allow would be needed): this is the explicit Deny, in case T-1314 or a
          # later change gives it IAM policy permissions. The operator applies these policies, as it does zuz-iam-scope.
          sid       = "DenyFencePolicyChanges"
          effect    = "Deny"
          actions   = ["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion"]
          resources = values(local.tag_fence_policy_arns)
        },
        {
          # Terraform's refresh of aws_iam_policy: read the two policies, nothing else.
          sid       = "ReadFencePolicies"
          effect    = "Allow"
          actions   = ["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyTags", "iam:ListPolicyVersions"]
          resources = values(local.tag_fence_policy_arns)
        },
      ],
    )
    "zuz-prod-service-fence" = [for s in concat(slice(local.tag_fence_tag_statements, 8, length(local.tag_fence_tag_statements)), local.tag_fence_name_statements) : merge({ effect = "Deny" }, s)]
  }
}

data "aws_iam_policy_document" "tag_fence" {
  dynamic "statement" {
    for_each = local.tag_fence_policies["zuz-prod-tag-fence"]
    content {
      sid           = statement.value.sid
      effect        = statement.value.effect
      actions       = try(statement.value.actions, null)
      not_actions   = try(statement.value.not_actions, null)
      resources     = try(statement.value.resources, null)
      not_resources = try(statement.value.not_resources, null)
      dynamic "condition" {
        for_each = try(statement.value.conditions, [])
        content {
          test     = condition.value.test
          variable = condition.value.variable
          values   = condition.value.values
        }
      }
    }
  }
}

data "aws_iam_policy_document" "service_fence" {
  dynamic "statement" {
    for_each = local.tag_fence_policies["zuz-prod-service-fence"]
    content {
      sid           = statement.value.sid
      effect        = statement.value.effect
      actions       = try(statement.value.actions, null)
      not_actions   = try(statement.value.not_actions, null)
      resources     = try(statement.value.resources, null)
      not_resources = try(statement.value.not_resources, null)
      dynamic "condition" {
        for_each = try(statement.value.conditions, [])
        content {
          test     = condition.value.test
          variable = condition.value.variable
          values   = condition.value.values
        }
      }
    }
  }
}

resource "aws_iam_policy" "deploy_tag_fence" {
  name        = "zuz-prod-tag-fence"
  description = "T-1313: zuz-deploy may change EC2/VPC only where it is tagged Project = zuz, and may not hijack or strip the tag"
  policy      = data.aws_iam_policy_document.tag_fence.json
  tags        = local.tags
}

resource "aws_iam_policy" "deploy_service_fence" {
  name        = "zuz-prod-service-fence"
  description = "T-1313: zuz-deploy may change KMS, ACM, CloudFront and Backup plans only where tagged Project = zuz, and ELB, ECS, WAF, SNS, CloudWatch and Backup vaults only where named zuz-prod*"
  policy      = data.aws_iam_policy_document.service_fence.json
  tags        = local.tags
}

resource "aws_iam_role_policy_attachment" "deploy_tag_fence" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy_tag_fence.arn
}

resource "aws_iam_role_policy_attachment" "deploy_service_fence" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy_service_fence.arn
}

output "tag_fence_policies" {
  description = "The statements of the two managed fence policies (sid, effect, actions or not_actions, resources or not_resources, conditions), for the test that judges them."
  value       = local.tag_fence_policies
}

output "tag_fence_statements" {
  description = "The tag and name fence's Deny statements, for T-1314's boundary."
  value       = local.tag_fence_statements
}

# ---- shared send fence (T-1318) ---------------------------------------------------------------------------------------------------
# Part of the legacy scoping (T-1312 name fence, T-1313 tag fence). The SES identity and the SMS number that legacy systems and ZuZ share
# come in by ARN (var.shared_ses_identity_arn, var.eum_send_resource_arns) and are never created, imported or managed here: no resource
# of this root can destroy them. zuz-deploy may send through them, as the task roles do (module.ses grants the same ARNs), and nothing
# else. Two Deny statements, in a third managed policy (zuz-deploy's inline room and the two tag policies' are spent), attached to it:
#   SendFenceSend    every ses:Send* and sms-voice:Send* on any resource outside the send allow-list: ZuZ's identity, the shared identity,
#                    ZuZ's SES configuration sets (the module's, and var.ses_configuration_set when named), and exactly the SMS ARNs. SES
#                    authorises SendEmail on the identity (required) and the configuration set (optional), so the call names both and both
#                    are listed; SendTextMessage is authorised on the phone number, sender id, pool, configuration set and protect
#                    configuration, none required, so the SMS list is whatever the adapter's call names. T-1312's name rule cannot do this:
#                    a phone number has a generated id.
#   SendFenceManage  every action but the six sends, on the shared identity and the SMS ARNs: no re-verify, DKIM, MAIL FROM, delete, tag,
#                    release, update or re-association. It exists only when a shared ARN is named (an empty Resource is not a statement).
# The statements are locals so T-1314's boundary reuses them (local.send_fence_statements), as it does the other two fences'.
locals {
  send_fence_ses = "arn:${data.aws_partition.current.partition}:ses:*:${var.account_id}"
  # The sends the task roles use (module.ses grants SendEmail and SendTextMessage); the others are the same family, so SendFenceManage
  # leaves them out of its exemption and the shared ARNs refuse every other action.
  send_fence_sends = ["ses:SendEmail", "ses:SendRawEmail", "ses:SendBulkEmail", "ses:SendTemplatedEmail", "ses:SendBulkTemplatedEmail", "sms-voice:SendTextMessage"]
  send_fence_shared = distinct(concat(
    var.shared_ses_identity_arn == null ? [] : [var.shared_ses_identity_arn],
    var.eum_send_resource_arns,
  ))
  send_fence_allowed = distinct(concat(
    ["${local.send_fence_ses}:identity/${var.domain}", "${local.send_fence_ses}:configuration-set/${local.name}"],
    var.ses_configuration_set == null || var.ses_configuration_set == "" ? [] : ["${local.send_fence_ses}:configuration-set/${var.ses_configuration_set}"],
    local.send_fence_shared,
  ))
  send_fence_policy_arn = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:policy/zuz-prod-send-fence"

  send_fence_statements = concat(
    [{
      sid           = "SendFenceSend"
      effect        = "Deny"
      actions       = ["ses:Send*", "sms-voice:Send*"]
      not_resources = local.send_fence_allowed
    }],
    length(local.send_fence_shared) == 0 ? [] : [{
      sid         = "SendFenceManage"
      effect      = "Deny"
      not_actions = local.send_fence_sends
      resources   = local.send_fence_shared
    }],
  )

  send_fence_policy = concat(
    local.send_fence_statements,
    [
      {
        # Like the two tag fences: zuz-deploy has no iam:CreatePolicyVersion and so on; this is the explicit Deny, and the operator applies it.
        sid       = "DenyFencePolicyChanges"
        effect    = "Deny"
        actions   = ["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion"]
        resources = [local.send_fence_policy_arn]
      },
      {
        # Terraform's refresh of aws_iam_policy: read this policy, nothing else.
        sid       = "ReadFencePolicy"
        effect    = "Allow"
        actions   = ["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyTags", "iam:ListPolicyVersions"]
        resources = [local.send_fence_policy_arn]
      },
    ],
  )
}

data "aws_iam_policy_document" "send_fence" {
  dynamic "statement" {
    for_each = local.send_fence_policy
    content {
      sid           = statement.value.sid
      effect        = statement.value.effect
      actions       = try(statement.value.actions, null)
      not_actions   = try(statement.value.not_actions, null)
      resources     = try(statement.value.resources, null)
      not_resources = try(statement.value.not_resources, null)
    }
  }
}

resource "aws_iam_policy" "deploy_send_fence" {
  name        = "zuz-prod-send-fence"
  description = "T-1318: zuz-deploy may send through the shared SES identity and SMS number and ZuZ's own, and may not manage the shared ones"
  policy      = data.aws_iam_policy_document.send_fence.json
  tags        = local.tags
}

resource "aws_iam_role_policy_attachment" "deploy_send_fence" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy_send_fence.arn
}

output "send_fence_policy" {
  description = "The statements of the managed policy zuz-prod-send-fence (sid, effect, actions or not_actions, resources or not_resources), for the test that judges them."
  value       = local.send_fence_policy
}

output "send_fence_statements" {
  description = "The send fence's two Deny statements (without the policy's own protection), for T-1314's boundary."
  value       = local.send_fence_statements
}

# T-0085: the prod pipeline's guard, inline on zuz-deploy. The pipeline's deploy build reaches this role (through zuz-github-ci-prod),
# and PowerUserAccess plus IAM on zuz-* roles would otherwise let a reviewed envs/prod change rewrite the gate it passed through:
# approve, edit or start the pipeline, re-point its roles, or change what Verify reads. The same statements as
# modules/prod-pipeline-base's zuz-prod-pipeline-guard, without DeployedRecord: this role writes /zuz/prod/deployed-*. The pipeline
# lives in another root (envs/prod-pipeline), so its ARNs are composed here from the same default names; the key and secret ids are
# not knowable by name, so the key is matched by its alias (held in place by ArtifactKeyAlias) and the secret by its name and the
# six-character suffix Secrets Manager adds. Removing this policy is an envs/prod diff under infra/, which Verify flags to the approver.
locals {
  pipeline_guard = {
    iam_arn       = "arn:${data.aws_partition.current.partition}:iam::${var.account_id}"
    region_prefix = "${data.aws_partition.current.partition}:%s:${var.region}:${var.account_id}"
    pipeline_arn  = "arn:${data.aws_partition.current.partition}:codepipeline:${var.region}:${var.account_id}:zuz-prod-release"
  }
}

# One list for the inline guard below and for T-1314's boundary, so the boundary carries exactly the same denies: a role zuz-deploy creates (bounded,
# with its own inline policy) and then assumes would otherwise sit outside this guard, which lives on zuz-deploy alone.
locals {
  pipeline_guard_statements = [
    {
      Sid    = "PipelineControl"
      Effect = "Deny"
      Action = [
        "codepipeline:PutApprovalResult", "codepipeline:UpdatePipeline", "codepipeline:DeletePipeline",
        "codepipeline:StartPipelineExecution", "codepipeline:StopPipelineExecution", "codepipeline:RetryStageExecution",
        "codepipeline:OverrideStageCondition", "codepipeline:DisableStageTransition", "codepipeline:EnableStageTransition",
        "codepipeline:RollbackStage", "codepipeline:PutActionRevision",
      ]
      Resource = [local.pipeline_guard.pipeline_arn, "${local.pipeline_guard.pipeline_arn}/*"]
    },
    {
      Sid    = "BuildProjects"
      Effect = "Deny"
      Action = [
        "codebuild:UpdateProject", "codebuild:DeleteProject", "codebuild:StartBuild", "codebuild:StartBuildBatch",
        "codebuild:RetryBuild", "codebuild:RetryBuildBatch", "codebuild:StopBuild", "codebuild:StopBuildBatch",
        "codebuild:CreateWebhook", "codebuild:UpdateWebhook", "codebuild:PutResourcePolicy",
      ]
      Resource = [for p in ["zuz-prod-verify", "zuz-prod-deploy"] : "arn:${format(local.pipeline_guard.region_prefix, "codebuild")}:project/${p}"]
    },
    {
      Sid    = "PipelineRoles"
      Effect = "Deny"
      Action = [
        "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
        "iam:DeleteRolePolicy", "iam:DeleteRole", "iam:UpdateRole", "iam:PutRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole",
      ]
      Resource = ["${local.pipeline_guard.iam_arn}:role/zuz-prod-pipeline*"]
    },
    {
      Sid       = "GuardAndApproverPolicyDetach"
      Effect    = "Deny"
      Action    = ["iam:DetachRolePolicy", "iam:DetachUserPolicy", "iam:DetachGroupPolicy"]
      Resource  = ["${local.pipeline_guard.iam_arn}:role/*", "${local.pipeline_guard.iam_arn}:user/*", "${local.pipeline_guard.iam_arn}:group/*"]
      Condition = { ArnEquals = { "iam:PolicyARN" = ["${local.pipeline_guard.iam_arn}:policy/zuz-prod-pipeline-guard", "${local.pipeline_guard.iam_arn}:policy/zuz-prod-pipeline-approve"] } }
    },
    {
      Sid      = "GuardAndApproverPolicyVersions"
      Effect   = "Deny"
      Action   = ["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:SetDefaultPolicyVersion"]
      Resource = ["${local.pipeline_guard.iam_arn}:policy/zuz-prod-pipeline-guard", "${local.pipeline_guard.iam_arn}:policy/zuz-prod-pipeline-approve"]
    },
    {
      # The approver group's name is an input of envs/prod-pipeline; this role has no IAM group rights at all, so any group.
      Sid      = "ApproverGroupMembership"
      Effect   = "Deny"
      Action   = ["iam:AddUserToGroup", "iam:RemoveUserFromGroup"]
      Resource = ["${local.pipeline_guard.iam_arn}:group/*"]
    },
    {
      Sid    = "PipelineParameters"
      Effect = "Deny"
      Action = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion"]
      Resource = [
        "arn:${format(local.pipeline_guard.region_prefix, "ssm")}:parameter/zuz/prod/pipeline/terraform-vars",
        "arn:${format(local.pipeline_guard.region_prefix, "ssm")}:parameter/zuz/prod/pipeline/pager-endpoint",
      ]
    },
    {
      Sid    = "ArtifactBucket"
      Effect = "Deny"
      Action = [
        "s3:PutBucketPolicy", "s3:DeleteBucketPolicy", "s3:PutObject", "s3:DeleteObject*", "s3:PutBucketVersioning",
        "s3:PutLifecycleConfiguration",
      ]
      Resource = [
        "arn:${data.aws_partition.current.partition}:s3:::zuz-prod-pipeline-artifacts-${var.account_id}",
        "arn:${data.aws_partition.current.partition}:s3:::zuz-prod-pipeline-artifacts-${var.account_id}/*",
      ]
    },
    {
      Sid       = "ArtifactKey"
      Effect    = "Deny"
      Action    = ["kms:PutKeyPolicy", "kms:ScheduleKeyDeletion", "kms:DisableKey"]
      Resource  = ["arn:${format(local.pipeline_guard.region_prefix, "kms")}:key/*"]
      Condition = { "ForAnyValue:StringEquals" = { "kms:ResourceAliases" = ["alias/zuz-prod-pipeline-artifacts"] } }
    },
    {
      Sid      = "ArtifactKeyAlias"
      Effect   = "Deny"
      Action   = ["kms:DeleteAlias", "kms:UpdateAlias"]
      Resource = ["arn:${format(local.pipeline_guard.region_prefix, "kms")}:alias/zuz-prod-pipeline-artifacts"]
    },
    {
      Sid    = "GitHubTokenSecret"
      Effect = "Deny"
      Action = [
        "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecret", "secretsmanager:PutResourcePolicy",
        "secretsmanager:DeleteResourcePolicy", "secretsmanager:DeleteSecret",
      ]
      Resource = ["arn:${format(local.pipeline_guard.region_prefix, "secretsmanager")}:secret:zuz/prod/pipeline/github-read-token-??????"]
    },
    {
      # The administration paths. This role may never assume zuz-break-glass or the organization's access role (T-0085 review);
      # its writes on zuz-break-glass are denied in zuz-iam-scope (T-1326), so break-glass changes are operator applies.
      Sid      = "AdministrationRoles"
      Effect   = "Deny"
      Action   = ["sts:AssumeRole"]
      Resource = ["${local.pipeline_guard.iam_arn}:role/zuz-break-glass", "${local.pipeline_guard.iam_arn}:role/OrganizationAccountAccessRole"]
    },
    {
      # The connection's id is the owner's; this role manages no connection, so any in the account, under both prefixes.
      Sid    = "SourceConnection"
      Effect = "Deny"
      Action = [
        "codeconnections:UpdateConnectionInstallation", "codeconnections:DeleteConnection",
        "codestar-connections:UpdateConnectionInstallation", "codestar-connections:DeleteConnection",
      ]
      Resource = [
        "arn:${format(local.pipeline_guard.region_prefix, "codeconnections")}:connection/*",
        "arn:${format(local.pipeline_guard.region_prefix, "codestar-connections")}:connection/*",
      ]
    },
  ]
}

resource "aws_iam_role_policy" "deploy_pipeline_guard" {
  name = "zuz-prod-pipeline-guard"
  role = aws_iam_role.deploy.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.pipeline_guard_statements
  })
}

# ---- break-glass -------------------------------------------------------------------------------

# T-1297 (owner decision 2026-12-09): an Identity Center session never carries aws:MultiFactorAuthPresent (AWS: the key is absent for
# federated identities), so the old MFA condition made the role impossible to assume. MFA is enforced by Identity Center itself (a
# precondition, docs/setup/prod-pipeline.md). The trust names club-shared's account root as principal and narrows it with ArnLike
# aws:PrincipalArn on the patterns of var.break_glass_principal_arns (a re-provisioned permission set gets a new role id, so a pattern on
# the name keeps working where a principal ARN, resolved to an id, would not), and requires a session name with the break-glass prefix.
# The caller chooses the session name, so the IdP does not verify it; it is an audit aid, not an identity proof.
locals {
  break_glass_session_name_pattern = "break-glass-*"
  break_glass_sso_prefix           = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/aws-reserved/sso.amazonaws.com/"
  break_glass_rule_name            = "${local.name}-break-glass-assumed"
  # T-1311: the access role (envs/prod-access) is administration too; its alarm is guarded by the same statement (DenyBreakGlassAlarm).
  access_role_name      = "OrganizationAccountAccessRole"
  access_role_rule_name = "${local.name}-access-role-assumed"
}

# A principal inside prod would let prod's own roles walk into break-glass (the pin below refuses it too; this says why).
resource "terraform_data" "break_glass_principals_not_in_prod" {
  lifecycle {
    precondition {
      condition     = alltrue([for a in var.break_glass_principal_arns : !contains([var.account_id, data.aws_caller_identity.current.account_id], try(regex("^arn:[^:]+:iam::([0-9]{12}):", a)[0], ""))])
      error_message = "break_glass_principal_arns names a principal inside the prod account; only club-shared Identity Center roles may assume zuz-break-glass."
    }
  }
}

# Each element is one anchored club-shared Identity Center permission-set role pattern: club-shared's account, the
# aws-reserved/sso.amazonaws.com/ path (an optional region segment, or a * for it), AWSReservedSSO_<set name>_ and then the provisioning id as 16 ? (or its 16 hex).
# The id is never a *: ZuzAdmin_* also matches ZuzAdmin_X_<id>, another set (T-1379). The set name holds no *, so a pattern cannot name every set.
resource "terraform_data" "break_glass_principals_are_sso_roles" {
  lifecycle {
    precondition {
      condition     = alltrue([for a in var.break_glass_principal_arns : can(regex("^arn:[a-z-]+:iam::${var.shared_account_id}:role/aws-reserved/sso\\.amazonaws\\.com/(\\*|\\*/|[a-z0-9-]+/)?AWSReservedSSO_[A-Za-z0-9+=,.@-]+_([0-9a-f]{16}|\\?{16})$", a))])
      error_message = "break_glass_principal_arns must each be arn:<partition>:iam::<shared_account_id>:role/aws-reserved/sso.amazonaws.com/<optional region>/AWSReservedSSO_<set>_<id> (a * may stand for the region segment; the id is 16 ? or the 16 hex, never a *, which would also match another set named <set>_X; the set name may not contain _ or *): an Identity Center permission-set role of club-shared."
    }
  }
}

data "aws_iam_policy_document" "break_glass_trust" {
  count = length(var.break_glass_principal_arns) == 0 ? 0 : 1

  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:root"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values   = var.break_glass_principal_arns
    }
    condition {
      test     = "StringLike"
      variable = "sts:RoleSessionName"
      values   = [local.break_glass_session_name_pattern]
    }
  }
}

# One-hour sessions (role chaining is capped at one hour anyway), every call lands in the org CloudTrail; use is an incident by definition.
resource "aws_iam_role" "break_glass" {
  count = length(var.break_glass_principal_arns) == 0 ? 0 : 1

  name                 = "zuz-break-glass"
  assume_role_policy   = data.aws_iam_policy_document.break_glass_trust[0].json
  max_session_duration = 3600

  depends_on = [terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles]
}

# Every AssumeRole of zuz-break-glass pages. sts:AssumeRole is a read-only CloudTrail management event, which EventBridge delivers only
# to a rule in the state below. It sees only STS calls logged in this stack's region; other regions are a follow-up in the card. Both
# the rule and its target are in guard.sh's guarded set and zuz-deploy may not change them (DenyBreakGlassAlarm).
resource "aws_cloudwatch_event_rule" "break_glass_assumed" {
  count = length(var.break_glass_principal_arns) == 0 ? 0 : 1

  name        = local.break_glass_rule_name
  description = "zuz-break-glass was assumed. It is an incident by definition: confirm who and why."
  state       = "ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS"
  tags        = local.tags

  event_pattern = jsonencode({
    source        = ["aws.sts"]
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      eventSource       = ["sts.amazonaws.com"]
      eventName         = ["AssumeRole"]
      requestParameters = { roleArn = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/${aws_iam_role.break_glass[0].name}"] }
    }
  })
}

resource "aws_cloudwatch_event_target" "break_glass_assumed" {
  count = length(var.break_glass_principal_arns) == 0 ? 0 : 1

  rule      = aws_cloudwatch_event_rule.break_glass_assumed[0].name
  target_id = "pages"
  arn       = module.alarms.pages_topic_arn
}

# T-1311 (owner decision 2026-12-09: Identity Center MFA + 1h sessions + a session-name condition + this alarm in place of MFA in the
# trust): every AssumeRole of OrganizationAccountAccessRole (created by envs/prod-access, not here) pages, as break-glass does. The rule
# lives in this stack because the pages topic does; it sees STS calls logged in this stack's region only (other regions: a follow-up).
# Applying envs/prod-access itself as the role pages too: expected, and it is how a later apply is noticed. Guarded like break-glass's.
resource "aws_cloudwatch_event_rule" "access_role_assumed" {
  name        = local.access_role_rule_name
  description = "OrganizationAccountAccessRole (prod's administration role, envs/prod-access) was assumed: confirm who and why."
  state       = "ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS"
  tags        = local.tags

  event_pattern = jsonencode({
    source        = ["aws.sts"]
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      eventSource       = ["sts.amazonaws.com"]
      eventName         = ["AssumeRole"]
      requestParameters = { roleArn = ["arn:${data.aws_partition.current.partition}:iam::${var.account_id}:role/${local.access_role_name}"] }
    }
  })
}

resource "aws_cloudwatch_event_target" "access_role_assumed" {
  rule      = aws_cloudwatch_event_rule.access_role_assumed.name
  target_id = "pages"
  arn       = module.alarms.pages_topic_arn
}

resource "aws_iam_role_policy_attachment" "break_glass" {
  count = length(var.break_glass_principal_arns) == 0 ? 0 : 1

  role       = aws_iam_role.break_glass[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AdministratorAccess"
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
  description = "SES_CONFIGURATION_SET: optional SES configuration set name. In prod (T-1318) it joins the send fence's allow-list, so it must be a ZuZ name (zuz-*): a legacy configuration set cannot be named. The task roles' own policy grants only the configuration set module.ses creates (zuz-prod), so name that one unless another zuz-* set is granted separately."
  type        = string
  default     = null

  validation {
    condition     = var.ses_configuration_set == null || can(regex("^zuz-[a-z0-9-]+$", coalesce(var.ses_configuration_set, "")))
    error_message = "ses_configuration_set must be null or a ZuZ name (zuz-prod, zuz-*): a legacy configuration set must not enter the send allow-list."
  }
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
  description = "ARNs that sms-voice:SendTextMessage is granted on for the api and worker task roles. Full ARNs, no wildcard: the origination identity the adapter sends from (a phone number, sender ID or pool, at least one), and every other SMS resource the call is authorised against when it names one: the configuration set (EUM_CONFIGURATION_SET) and a protect configuration, if used. These are the types the Service Authorization Reference lists for SendTextMessage, none required (it does not list the opt-out list). In prod the number may be shared with legacy systems: it is named here by ARN and never created, imported or managed by this root, and the same list is the send allow-list of zuz-prod-send-fence (T-1318), so zuz-deploy can send through exactly these and manage none of them. Phone numbers have generated ids (phone-number/phone-0123abcd...), so name the number's real ARN. Takes effect with ses_enabled, which builds the policy."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.eum_send_resource_arns : can(regex("^arn:[a-z-]+:sms-voice:[a-z0-9-]+:[0-9]{12}:(phone-number|sender-id|pool|configuration-set|protect-configuration)/[^*?]+$", a))])
    error_message = "eum_send_resource_arns must be full sms-voice ARNs of a phone-number, sender-id, pool, configuration-set or protect-configuration (the types SendTextMessage is authorised on), with no wildcard."
  }

  validation {
    condition     = length(var.eum_send_resource_arns) == 0 || anytrue([for a in var.eum_send_resource_arns : can(regex(":(phone-number|sender-id|pool)/", a))])
    error_message = "eum_send_resource_arns must name the origination identity (a phone-number, sender-id or pool ARN): SendTextMessage is authorised on it."
  }
}
