# Application Load Balancer with an HTTPS-only listener (TLS 1.3 and 1.2 with strong ciphers, T-1541), access logs, a regional
# WAF web ACL (AWS managed rule groups + rate limit) and an optional dedicated webhook listener
# whose security group only admits the provider IP allow-list. Internal ALBs (admin) accept
# traffic only from inside the VPC, which in practice means Client VPN users.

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

# Internal ALB: by default anything inside the VPC (which includes Client VPN users, source-NATed into VPC addresses). With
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

# T-1133: the paths the SSO rate rules count (RE2, matched after URL decoding). Starts: the public sign-in start and the link start. Other: the
# callback and the exchange.
locals {
  sso_start_path_regex = "^/v1/institutions/[^/]+/sso(/link)?/start/?$"
  sso_other_path_regex = "^/v1/sso/(callback|exchange)/?$"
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
            for_each = rule.key == "AWSManagedRulesCommonRuleSet" && var.large_body_route != null ? [1] : []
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

  # T-0068: SizeRestrictions_BODY (counted above for the exempt route) blocks everywhere except POST on the exempt host and path.
  # One rule per condition, each "labelled and not <one leaf>" (the provider allows three statement levels): a labelled request is
  # blocked when the host, the path or the method is not the exempt one.
  dynamic "rule" {
    for_each = var.large_body_route == null ? [] : [var.large_body_route]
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
          statement {
            not_statement {
              statement {
                byte_match_statement {
                  positional_constraint = "EXACTLY"
                  search_string         = lower(rule.value.host)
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
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "body-size-outside-exempt-host"
        sampled_requests_enabled   = true
      }
    }
  }

  dynamic "rule" {
    for_each = var.large_body_route == null ? [] : [var.large_body_route]
    content {
      name     = "body-size-outside-exempt-path"
      priority = 51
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
            not_statement {
              statement {
                regex_match_statement {
                  regex_string = rule.value.path_regex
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
        metric_name                = "body-size-outside-exempt-path"
        sampled_requests_enabled   = true
      }
    }
  }

  dynamic "rule" {
    for_each = var.large_body_route == null ? [] : [var.large_body_route]
    content {
      name     = "body-size-outside-exempt-method"
      priority = 52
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
            not_statement {
              statement {
                byte_match_statement {
                  positional_constraint = "EXACTLY"
                  search_string         = rule.value.method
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
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "body-size-outside-exempt-method"
        sampled_requests_enabled   = true
      }
    }
  }

  # Webhook paths are reachable only from the provider allow-list, whichever listener they hit.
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
            byte_match_statement {
              positional_constraint = "STARTS_WITH"
              search_string         = var.webhook_listener.path_prefix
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

  redacted_fields {
    single_header {
      name = "authorization"
    }
  }
}
