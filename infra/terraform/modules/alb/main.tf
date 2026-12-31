# Application Load Balancer with an HTTPS-only listener (TLS 1.3 and 1.2 with strong ciphers, T-1541), access logs, a regional
# WAF web ACL (AWS managed rule groups + rate limit) and an optional dedicated webhook listener
# whose security group only admits the provider IP allow-list. Internal ALBs (the console-to-API hop) admit only the
# security groups the root names. T-1500: the public ALB also serves the admin console's host (no VPN), with two WAF rules of
# its own (`admin_host_rules`) and the X-Forwarded-For handling pinned to append.

resource "aws_security_group" "this" {
  name        = var.name
  description = "${var.name} load balancer"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = var.name })
}

# Public API entry point: this is the single 0.0.0.0/0 ingress the spec allows (ALB 443).
#tfsec:ignore:aws-ec2-no-public-ingress-sgr
resource "aws_vpc_security_group_ingress_rule" "https_public" {
  count = var.internal ? 0 : 1

  security_group_id = aws_security_group.this.id
  description       = "HTTPS from the internet"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

# Internal ALB: by default anything inside the VPC. With
# allowed_security_group_ids it admits only those senders instead (T-0069): the API trusts the address an admitted sender forwards.
resource "aws_vpc_security_group_ingress_rule" "https_internal" {
  count = var.internal && length(var.allowed_security_group_ids) == 0 ? 1 : 0

  security_group_id = aws_security_group.this.id
  description       = "HTTPS from inside the VPC"
  cidr_ipv4         = var.vpc_cidr
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "https_from_security_group" {
  # count, not for_each: the list's length is known at plan time even when an id (a service created in the same apply) is not.
  count = var.internal ? length(var.allowed_security_group_ids) : 0

  security_group_id            = aws_security_group.this.id
  description                  = "HTTPS from an allowed sender"
  referenced_security_group_id = var.allowed_security_group_ids[count.index]
  from_port                    = 443
  to_port                      = 443
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "webhooks" {
  for_each = var.webhook_listener == null ? toset([]) : toset(var.webhook_listener.allowed_cidrs)

  security_group_id = aws_security_group.this.id
  description       = "Webhook listener from provider ${each.key}"
  cidr_ipv4         = each.key
  from_port         = var.webhook_listener.port
  to_port           = var.webhook_listener.port
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "to_vpc" {
  security_group_id = aws_security_group.this.id
  description       = "Targets inside the VPC"
  cidr_ipv4         = var.vpc_cidr
  ip_protocol       = "-1"
}

# Internet-facing when internal=false: the API ALB is the platform's one public entry point (spec §9).
#tfsec:ignore:aws-elb-alb-not-public
resource "aws_lb" "this" {
  name                       = var.name
  internal                   = var.internal
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.this.id]
  subnets                    = var.subnet_ids
  drop_invalid_header_fields = true
  # T-1500: the ALB appends the connecting address to the X-Forwarded-For the client sent (the AWS default, pinned and tested). The admin console
  # (T-1499) reads the browser's address from the LAST entry, which only `append` guarantees is the ALB's own and not the client's; `preserve`
  # would leave the client's header alone and `remove` would drop it.
  xff_header_processing_mode = "append"
  enable_deletion_protection = var.deletion_protection
  idle_timeout               = 60
  tags                       = merge(var.tags, { Name = var.name })

  access_logs {
    bucket  = var.access_logs_bucket
    prefix  = var.name
    enabled = true
  }
}

# T-1541: TLS 1.3 and TLS 1.2, with strong ciphers only, for every listener of every ALB built from this module (owner decision 2026-12-14:
# Android 7 to 9 have no TLS 1.3 and must still connect). ELBSecurityPolicy-TLS13-1-2-Res-2021-06 ("Security policies for your Application Load
# Balancer") offers TLS 1.3 (TLS_AES_128_GCM_SHA256, TLS_AES_256_GCM_SHA384, TLS_CHACHA20_POLY1305_SHA256) and, at TLS 1.2, only
# ECDHE-{ECDSA,RSA}-AES128-GCM-SHA256 and ECDHE-{ECDSA,RSA}-AES256-GCM-SHA384: forward secrecy and AEAD, no CBC, no RSA key exchange. The plain
# TLS13-1-2-2021-06 also offers four ECDHE CBC suites and the Ext policies add RSA key exchange, so neither is used. TLS 1.1 and lower are off in all of
# them. The deploy smoke check api-tls-modern probes the same three things.
locals {
  ssl_policy = "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = local.ssl_policy
  certificate_arn   = var.certificate_arn
  tags              = var.tags

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "application/json"
      message_body = "{\"type\":\"about:blank\",\"title\":\"Not Found\",\"status\":404}"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener" "webhooks" {
  count = var.webhook_listener == null ? 0 : 1

  load_balancer_arn = aws_lb.this.arn
  port              = var.webhook_listener.port
  protocol          = "HTTPS"
  ssl_policy        = local.ssl_policy
  certificate_arn   = var.certificate_arn
  tags              = var.tags

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "application/json"
      message_body = "{\"type\":\"about:blank\",\"title\":\"Not Found\",\"status\":404}"
      status_code  = "404"
    }
  }
}

# ---- WAF ---------------------------------------------------------------------------------------

resource "aws_wafv2_ip_set" "webhook_providers" {
  count = var.webhook_listener == null ? 0 : 1

  name               = "${var.name}-webhook-providers"
  scope              = "REGIONAL"
  ip_address_version = "IPV4"
  addresses          = var.webhook_listener.allowed_cidrs
  tags               = var.tags
}

# T-1133: the paths the SSO rate rules count (RE2). Starts: the public sign-in start and the link start. Other: the callback and the exchange.
# T-2390: the SSO and join rules match the path after two steps: URL_DECODE, then NORMALIZE_PATH_WIN, which reads a backslash as a slash and
# resolves `.`, `..` and repeated slashes. The API's URL parser (apps/api server.ts) reads dot segments and backslashes the same way.
locals {
  sso_start_path_regex = "^(/v1)?/institutions/[^/]+/sso(/link)?/start/?$"
  sso_other_path_regex = "^(/v1)?/sso/(callback|exchange)/?$"
  # T-2297: the public join operations. The API serves a path with and without /v1, so both are counted. The staff's
  # /v1/institutions/{id}/join-requests is not one of them.
  join_path_regex = "^(/v1)?/join/"
  # T-1500: the admin console's ceremonies: sign-in, enrolment and the passkey pages, matched after URL decoding.
  admin_auth_path_regex = "^/auth/"
}

# T-1934: every spelling of a provider webhook path the API serves. apps/api and alb.tftest.hcl check it against tests/webhook-paths.json.
locals {
  webhook_path_regex = "^(/v1)?/webhooks/"
}

# T-1500: the exempt large-body routes, grouped so the WAF can test "one of the listed routes" with the three statement levels the provider allows
# (and -> not -> one leaf): by host, then by method within a host, then by path within a host and method. A request is exempt only when its
# host, its method for that host and its path for that host and method are all listed together, so two routes are never mixed. Keys are sorted
# (a map's keys always are), so the rule priorities are stable: 50 for the host rule, 51 + host index for a host's method rule, 70 + group index
# for a group's path rule (the managed groups take 10 + index, the webhook rule 100).
# T-1500: an admin or exempt host is matched as a regular expression after LOWERCASE, never as exact text: the listener may route a Host that carries a
# port (admin.<domain>:443) or a trailing dot, and an exact match would let that request past a rule written for the host (fail open). The regular
# expression takes the lower-cased name, an optional trailing dot and an optional port, so any variant that reaches the host is also counted.
locals {
  host_regex       = { for h in distinct(concat(local.large_body_hosts, var.admin_host_rules == null ? [] : [lower(var.admin_host_rules.host)])) : h => "^${replace(h, ".", "\\.")}\\.?(:[0-9]+)?$" }
  admin_host_regex = var.admin_host_rules == null ? null : local.host_regex[lower(var.admin_host_rules.host)]
}

locals {
  large_body_hosts = distinct([for r in var.large_body_routes : lower(r.host)])
  large_body_host_rules = {
    for h in local.large_body_hosts : h => {
      index   = index(sort(local.large_body_hosts), h)
      methods = distinct([for r in var.large_body_routes : r.method if lower(r.host) == h])
    }
  }
  large_body_group_keys = sort(distinct([for r in var.large_body_routes : "${lower(r.host)} ${r.method}"]))
  large_body_path_rules = {
    for k in local.large_body_group_keys : k => {
      index  = index(local.large_body_group_keys, k)
      host   = split(" ", k)[0]
      method = split(" ", k)[1]
      paths  = [for r in var.large_body_routes : r.path_regex if "${lower(r.host)} ${r.method}" == k]
    }
  }
}

resource "aws_wafv2_web_acl" "this" {
  name  = var.name
  scope = "REGIONAL"
  tags  = var.tags

  default_action {
    allow {}
  }

  rule {
    name     = "rate-limit"
    priority = 1
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = var.rate_limit_per_5_minutes
        aggregate_key_type = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "rate-limit"
      sampled_requests_enabled   = true
    }
  }

  # T-1133: edge rate rules on the public SSO paths, per client IP, tighter than the global limit; `sso_rate_limits = null` turns both off.
  # The starts have their own, tightest budget: each costs a WorkOS call and holds one of the institution's in-flight login slots for the
  # state TTL (10 minutes), so one IP can hold at most 2 x 20 = 40 of an institution's 1 000 slots (MAX_PENDING_SSO_STATES_PER_ORG). The
  # callback and the exchange keep a separate budget, so a flood of starts never uses up the budget of a person finishing a sign-in.
  dynamic "rule" {
    for_each = var.sso_rate_limits == null ? [] : [var.sso_rate_limits.start_per_5_minutes]
    content {
      name     = "sso-start-rate-limit"
      priority = 2
      action {
        block {}
      }
      statement {
        rate_based_statement {
          limit              = rule.value
          aggregate_key_type = "IP"
          scope_down_statement {
            regex_match_statement {
              regex_string = local.sso_start_path_regex
              field_to_match {
                uri_path {}
              }
              text_transformation {
                priority = 0
                type     = "URL_DECODE"
              }
              text_transformation {
                priority = 1
                type     = "NORMALIZE_PATH_WIN"
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "sso-start-rate-limit"
        sampled_requests_enabled   = true
      }
    }
  }

  dynamic "rule" {
    for_each = var.sso_rate_limits == null ? [] : [var.sso_rate_limits.other_per_5_minutes]
    content {
      name     = "sso-rate-limit"
      priority = 3
      action {
        block {}
      }
      statement {
        rate_based_statement {
          limit              = rule.value
          aggregate_key_type = "IP"
          scope_down_statement {
            regex_match_statement {
              regex_string = local.sso_other_path_regex
              field_to_match {
                uri_path {}
              }
              text_transformation {
                priority = 0
                type     = "URL_DECODE"
              }
              text_transformation {
                priority = 1
                type     = "NORMALIZE_PATH_WIN"
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "sso-rate-limit"
        sampled_requests_enabled   = true
      }
    }
  }

  # T-2297: an edge rate rule on the public join operations, per client IP, beside the application's own limits (T-2076);
  # `join_rate_limits = null` leaves it out. Priority 6: the next free one after the admin host's rules (4 and 5) and before the managed groups (10 on).
  dynamic "rule" {
    for_each = var.join_rate_limits == null ? [] : [var.join_rate_limits.per_5_minutes]
    content {
      name     = "join-rate-limit"
      priority = 6
      action {
        block {}
      }
      statement {
        rate_based_statement {
          limit              = rule.value
          aggregate_key_type = "IP"
          scope_down_statement {
            regex_match_statement {
              regex_string = local.join_path_regex
              field_to_match {
                uri_path {}
              }
              text_transformation {
                priority = 0
                type     = "URL_DECODE"
              }
              text_transformation {
                priority = 1
                type     = "NORMALIZE_PATH_WIN"
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "join-rate-limit"
        sampled_requests_enabled   = true
      }
    }
  }

  # T-1500: the admin console's own rules (admin_host_rules; null adds neither). Both count the address that connected to the ALB: `IP`, and a geo
  # match with no forwarded_ip_config, never FORWARDED_IP (it reads the first X-Forwarded-For entry, which the client writes).
  # The rate rule is per address on the admin host's /auth/ paths (sign-in, enrolment, passkey ceremonies): tighter than the global limit.
  dynamic "rule" {
    for_each = var.admin_host_rules == null ? [] : [var.admin_host_rules]
    content {
      name     = "admin-auth-rate-limit"
      priority = 4
      action {
        block {}
      }
      statement {
        rate_based_statement {
          limit              = rule.value.auth_per_5_minutes
          aggregate_key_type = "IP"
          scope_down_statement {
            and_statement {
              statement {
                regex_match_statement {
                  regex_string = local.admin_host_regex
                  field_to_match {
                    single_header {
                      name = "host"
                    }
                  }
                  text_transformation {
                    priority = 0
                    type     = "LOWERCASE"
                  }
                }
              }
              statement {
                regex_match_statement {
                  regex_string = local.admin_auth_path_regex
                  field_to_match {
                    uri_path {}
                  }
                  text_transformation {
                    priority = 0
                    type     = "URL_DECODE"
                  }
                }
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "admin-auth-rate-limit"
        sampled_requests_enabled   = true
      }
    }
  }

  # The optional country allow-list: the admin host from any country not listed is blocked, no other host is touched (default off).
  dynamic "rule" {
    for_each = var.admin_host_rules != null && try(length(var.admin_host_rules.countries), 0) > 0 ? [var.admin_host_rules] : []
    content {
      name     = "admin-country-allow-list"
      priority = 5
      action {
        block {}
      }
      statement {
        and_statement {
          statement {
            regex_match_statement {
              regex_string = local.admin_host_regex
              field_to_match {
                single_header {
                  name = "host"
                }
              }
              text_transformation {
                priority = 0
                type     = "LOWERCASE"
              }
            }
          }
          statement {
            not_statement {
              statement {
                geo_match_statement {
                  country_codes = rule.value.countries
                }
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "admin-country-allow-list"
        sampled_requests_enabled   = true
      }
    }
  }

  dynamic "rule" {
    for_each = { for i, g in var.managed_rule_groups : g => i + 10 }
    content {
      name     = rule.key
      priority = rule.value
      override_action {
        none {}
      }
      statement {
        managed_rule_group_statement {
          name        = rule.key
          vendor_name = "AWS"

          # T-0068: the one rule counts (and labels) instead of blocking, only for the common rule set and only when a route is
          # exempted. The "body-size-outside-exempt-*" rules below block what carries the label anywhere else.
          dynamic "rule_action_override" {
            for_each = rule.key == "AWSManagedRulesCommonRuleSet" && length(var.large_body_routes) > 0 ? [1] : []
            content {
              name = "SizeRestrictions_BODY"
              action_to_use {
                count {}
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = rule.key
        sampled_requests_enabled   = true
      }
    }
  }

  # T-0068: SizeRestrictions_BODY (counted above for the exempt routes) blocks everywhere except the listed routes (T-1500: a list).
  # A labelled request is blocked when its host is not an exempt one, when its method is not one exempt for its host, or when its path is
  # not one exempt for its host and method; with one route these are the three conditions of T-0068, one rule each, and the provider's three
  # statement levels (and -> not -> leaf) hold for any number of routes.
  dynamic "rule" {
    for_each = length(var.large_body_routes) == 0 ? [] : [1]
    content {
      name     = "body-size-outside-exempt-host"
      priority = 50
      action {
        block {}
      }
      statement {
        and_statement {
          statement {
            label_match_statement {
              scope = "LABEL"
              key   = "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body"
            }
          }
          dynamic "statement" {
            for_each = local.large_body_hosts
            iterator = exempt_host
            content {
              not_statement {
                statement {
                  regex_match_statement {
                    regex_string = local.host_regex[exempt_host.value]
                    field_to_match {
                      single_header {
                        name = "host"
                      }
                    }
                    text_transformation {
                      priority = 0
                      type     = "LOWERCASE"
                    }
                  }
                }
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "body-size-outside-exempt-host"
        sampled_requests_enabled   = true
      }
    }
  }

  dynamic "rule" {
    for_each = local.large_body_host_rules
    iterator = exempt
    content {
      name     = "body-size-outside-exempt-method-${exempt.value.index}"
      priority = 51 + exempt.value.index
      action {
        block {}
      }
      statement {
        and_statement {
          statement {
            label_match_statement {
              scope = "LABEL"
              key   = "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body"
            }
          }
          statement {
            regex_match_statement {
              regex_string = local.host_regex[exempt.key]
              field_to_match {
                single_header {
                  name = "host"
                }
              }
              text_transformation {
                priority = 0
                type     = "LOWERCASE"
              }
            }
          }
          dynamic "statement" {
            for_each = exempt.value.methods
            iterator = exempt_method
            content {
              not_statement {
                statement {
                  byte_match_statement {
                    positional_constraint = "EXACTLY"
                    search_string         = exempt_method.value
                    field_to_match {
                      method {}
                    }
                    text_transformation {
                      priority = 0
                      type     = "NONE"
                    }
                  }
                }
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "body-size-outside-exempt-method-${exempt.value.index}"
        sampled_requests_enabled   = true
      }
    }
  }

  dynamic "rule" {
    for_each = local.large_body_path_rules
    iterator = exempt
    content {
      name     = "body-size-outside-exempt-path-${exempt.value.index}"
      priority = 70 + exempt.value.index
      action {
        block {}
      }
      statement {
        and_statement {
          statement {
            label_match_statement {
              scope = "LABEL"
              key   = "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body"
            }
          }
          statement {
            regex_match_statement {
              regex_string = local.host_regex[exempt.value.host]
              field_to_match {
                single_header {
                  name = "host"
                }
              }
              text_transformation {
                priority = 0
                type     = "LOWERCASE"
              }
            }
          }
          statement {
            byte_match_statement {
              positional_constraint = "EXACTLY"
              search_string         = exempt.value.method
              field_to_match {
                method {}
              }
              text_transformation {
                priority = 0
                type     = "NONE"
              }
            }
          }
          statement {
            not_statement {
              statement {
                regex_match_statement {
                  regex_string = length(exempt.value.paths) == 1 ? exempt.value.paths[0] : join("|", [for p in exempt.value.paths : "(${p})"])
                  field_to_match {
                    uri_path {}
                  }
                  text_transformation {
                    priority = 0
                    type     = "NONE"
                  }
                }
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "body-size-outside-exempt-path-${exempt.value.index}"
        sampled_requests_enabled   = true
      }
    }
  }

  # Webhook paths are reachable only from the provider allow-list, whichever listener they hit: with and without the API's /v1 prefix (T-1934).
  # The expression reads the path as sent; the API serves the receiver only under a path its URL parser left as sent (apps/api server.ts).
  dynamic "rule" {
    for_each = var.webhook_listener == null ? [] : [1]
    content {
      name     = "webhooks-provider-allowlist"
      priority = 100
      action {
        block {}
      }
      statement {
        and_statement {
          statement {
            regex_match_statement {
              regex_string = local.webhook_path_regex
              field_to_match {
                uri_path {}
              }
              text_transformation {
                priority = 0
                type     = "NONE"
              }
            }
          }
          statement {
            not_statement {
              statement {
                ip_set_reference_statement {
                  arn = aws_wafv2_ip_set.webhook_providers[0].arn
                }
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "webhooks-provider-allowlist"
        sampled_requests_enabled   = true
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = var.name
    sampled_requests_enabled   = true
  }
}

resource "aws_wafv2_web_acl_association" "this" {
  resource_arn = aws_lb.this.arn
  web_acl_arn  = aws_wafv2_web_acl.this.arn
}

resource "aws_cloudwatch_log_group" "waf" {
  # WAF requires the aws-waf-logs- prefix.
  name              = "aws-waf-logs-${var.name}"
  retention_in_days = var.log_retention_days
  kms_key_id        = var.log_kms_key_arn
  tags              = var.tags
}

resource "aws_wafv2_web_acl_logging_configuration" "this" {
  resource_arn            = aws_wafv2_web_acl.this.arn
  log_destination_configs = [aws_cloudwatch_log_group.waf.arn]

  # T-2185: the log never holds the query string or these headers. A header that carries a token, a secret or a signature joins this list.
  dynamic "redacted_fields" {
    for_each = toset([
      "authorization",        # access, refresh, staff and assistant tokens, the console assertion
      "cookie",               # the consoles' sessions
      "referer",              # can carry a query string
      "stripe-signature",     # provider webhooks
      "workos-signature",     # provider webhooks
      "x-staff-session",      # the staff session secret
      "x-step-up",            # the step-up token
      "x-webhook-signature",  # provider webhooks
      "x-zuz-console-access", # the console's access token
    ])
    content {
      single_header {
        name = redacted_fields.value
      }
    }
  }
  redacted_fields {
    query_string {}
  }

  # T-2185: only a request a rule blocked or counted is logged. The metrics (visibility_config) count every request, whatever the log keeps.
  logging_filter {
    default_behavior = "DROP"
    filter {
      behavior    = "KEEP"
      requirement = "MEETS_ANY"
      condition {
        action_condition {
          action = "BLOCK"
        }
      }
      condition {
        action_condition {
          action = "COUNT"
        }
      }
    }
  }
}
