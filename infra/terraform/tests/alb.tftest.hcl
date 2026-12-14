# T-0068: modules/alb's WAF against a mocked AWS provider. The common rule set stays in, and its SizeRestrictions_BODY rule (bodies
# over 8 KB) is relaxed only for the one route a variable names; a separate rule blocks the same label on every other route.
# apps/api/src/infra-contract.test.ts reads the same .tf files, so the proof also runs where terraform is not installed.

mock_provider "aws" {
}

variables {
  name               = "zuz-test"
  vpc_id             = "vpc-00000000000000000"
  vpc_cidr           = "10.0.0.0/16"
  subnet_ids         = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
  certificate_arn    = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
  access_logs_bucket = "zuz-test-logs"
  log_kms_key_arn    = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
}

run "no_exemption_by_default" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition     = contains([for r in aws_wafv2_web_acl.this.rule : r.name], "AWSManagedRulesCommonRuleSet")
    error_message = "the common rule set stays in the web ACL"
  }

  assert {
    condition     = length(flatten([for r in aws_wafv2_web_acl.this.rule : r.statement[0].managed_rule_group_statement[*].rule_action_override])) == 0
    error_message = "T-0068: with no exempt route no managed rule is overridden, SizeRestrictions_BODY blocks everywhere"
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-")]) == 0
    error_message = "T-0068: no exemption, no companion rule"
  }
}

run "one_route_exempted" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_route = {
      host       = "api-il.test.example"
      path_regex = "^/v1/institutions/[0-9a-f-]+/rosters$"
    }
  }

  # The rule group is still there, with exactly one override: that one rule, to count.
  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if r.name == "AWSManagedRulesCommonRuleSet"]) == 1
    error_message = "T-0068: the rule group is not removed"
  }

  assert {
    condition = (
      [for o in one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "AWSManagedRulesCommonRuleSet"]).statement[0].managed_rule_group_statement[0].rule_action_override : o.name] == ["SizeRestrictions_BODY"]
      && length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "AWSManagedRulesCommonRuleSet"]).statement[0].managed_rule_group_statement[0].rule_action_override[0].action_to_use[0].count) == 1
      && length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "AWSManagedRulesCommonRuleSet"]).statement[0].managed_rule_group_statement[0].rule_action_override[0].action_to_use[0].block) == 0
    )
    error_message = "T-0068: the only override is SizeRestrictions_BODY set to count"
  }

  # The other groups are untouched.
  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.statement[0].managed_rule_group_statement[0].rule_action_override) == 0 if r.name != "AWSManagedRulesCommonRuleSet" && length(r.statement[0].managed_rule_group_statement) > 0])
    error_message = "T-0068: no other managed rule group is overridden"
  }

  # What the override relaxes is blocked again, everywhere but the one route: one rule per condition, after the managed groups.
  # Each assertion filters by name before it indexes, so nothing indexes a rule that lacks the block.
  assert {
    condition = alltrue([
      for n in ["host", "path", "method"] :
      length([for r in aws_wafv2_web_acl.this.rule : r.priority if r.name == "body-size-outside-exempt-${n}"]) == 1
    ])
    error_message = "T-0068: one blocking rule each for host, path and method"
  }

  assert {
    condition = alltrue([
      for r in [for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-")] :
      r.priority > 12 && length(r.action[0].block) == 1 && length(r.statement[0].and_statement[0].statement) == 2 && length(r.statement[0].and_statement[0].statement[0].label_match_statement) == 1 && length(r.statement[0].and_statement[0].statement[1].not_statement) == 1
    ])
    error_message = "T-0068: each companion rule blocks after the managed groups: the label and not one exemption condition"
  }

  assert {
    condition = alltrue([
      for r in [for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-")] :
      r.statement[0].and_statement[0].statement[0].label_match_statement[0].key == "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body"
    ])
    error_message = "T-0068: the companion rules match the SizeRestrictions_BODY label"
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-")]) == 3
    error_message = "T-0068: exactly host, path and method, nothing else"
  }
}

# T-0069: an internal ALB admits the VPC CIDR by default; naming security groups replaces that rule, one rule per group.
run "internal_default_admits_the_vpc" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    internal = true
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.https_internal) == 1 && length(aws_vpc_security_group_ingress_rule.https_from_security_group) == 0
    error_message = "T-0069: with no allowed security group an internal ALB admits the VPC CIDR"
  }
}

run "internal_with_allowed_security_groups" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    internal                   = true
    allowed_security_group_ids = ["sg-0000000000000000a", "sg-0000000000000000b"]
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.https_internal) == 0 && length(aws_vpc_security_group_ingress_rule.https_from_security_group) == 2
    error_message = "T-0069: named security groups replace the VPC-CIDR ingress, one rule each"
  }

  assert {
    condition     = [for r in aws_vpc_security_group_ingress_rule.https_from_security_group : r.referenced_security_group_id] == ["sg-0000000000000000a", "sg-0000000000000000b"]
    error_message = "T-0069: each rule admits exactly one named security group"
  }
}

run "public_alb_ignores_allowed_security_groups" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    allowed_security_group_ids = ["sg-0000000000000000a"]
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.https_public) == 1 && length(aws_vpc_security_group_ingress_rule.https_from_security_group) == 0
    error_message = "T-0069: a public ALB keeps its internet ingress and takes no security-group rules"
  }
}

# T-1133: the SSO starts and the SSO callback/exchange carry their own per-IP rate rules (on by default), right after the global one; the
# starts' budget is the tighter one; null turns both off.
run "sso_rate_rules_by_default" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if contains(["sso-start-rate-limit", "sso-rate-limit"], r.name)]) == 2
    error_message = "T-1133: both SSO rate rules are in the web ACL by default"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule : (
        r.priority == 2
        && length(r.action[0].block) == 1
        && r.statement[0].rate_based_statement[0].limit == 20
        && r.statement[0].rate_based_statement[0].aggregate_key_type == "IP"
        && r.statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].regex_string == "^/v1/institutions/[^/]+/sso(/link)?/start/?$"
      ) if r.name == "sso-start-rate-limit"
    ])
    error_message = "T-1133: the start rule blocks past 20 requests per IP in 5 minutes on the SSO start paths only, at priority 2"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule : (
        r.priority == 3
        && length(r.action[0].block) == 1
        && r.statement[0].rate_based_statement[0].limit == 100
        && r.statement[0].rate_based_statement[0].aggregate_key_type == "IP"
        && r.statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].regex_string == "^/v1/sso/(callback|exchange)/?$"
      ) if r.name == "sso-rate-limit"
    ])
    error_message = "T-1133: the callback and exchange keep their own budget of 100 per IP in 5 minutes, at priority 3"
  }

  assert {
    condition     = output.waf_rule_names == sort([for r in aws_wafv2_web_acl.this.rule : r.name]) && contains(output.waf_rule_names, "sso-start-rate-limit")
    error_message = "T-1133: the module reports its rule names"
  }
}

run "sso_rate_rules_off" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    sso_rate_limits = null
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "sso-")]) == 0
    error_message = "T-1133: null turns both SSO rate rules off"
  }
}

run "sso_start_rate_below_waf_minimum" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    sso_rate_limits = { start_per_5_minutes = 5 }
  }

  expect_failures = [var.sso_rate_limits]
}

# T-1541: every listener negotiates TLS 1.3 and TLS 1.2, and TLS 1.2 only with ECDHE and AES-GCM (no CBC, no RSA key exchange). Android 7 to 9 have
# no TLS 1.3, so the floor is 1.2 (owner decision 2026-12-14). ELBSecurityPolicy-TLS13-1-2-Res-2021-06 is the AWS policy with exactly that cipher set
# ("Security policies for your Application Load Balancer"); the plain TLS13-1-2-2021-06 still offers four CBC suites. The deploy smoke check api-tls-modern
# (tools/smoke/checks.mjs) probes the same three things.
run "the_public_listeners_accept_tls_13_and_12_with_strong_ciphers_only" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    webhook_listener = {
      allowed_cidrs = ["203.0.113.0/24"]
    }
  }

  assert {
    condition     = aws_lb_listener.https.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"
    error_message = "T-1541: the 443 listener uses the TLS 1.3 + 1.2 restricted policy (ECDHE with AES-GCM at 1.2), not TLS13-1-2-2021-06 (which has CBC suites), the Ext policies (RSA key exchange) or TLS13-1-3 (no TLS 1.2: Android 7 to 9 could not connect)"
  }

  assert {
    condition     = length(aws_lb_listener.webhooks) == 1 && aws_lb_listener.webhooks[0].ssl_policy == "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"
    error_message = "T-1541: the webhook listener uses the same policy"
  }

  assert {
    condition     = length(output.listener_ssl_policies) == 2 && alltrue([for p in output.listener_ssl_policies : p == "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"])
    error_message = "T-1541: the module reports both listeners' policies and each is the restricted TLS 1.3 + 1.2 one"
  }
}

run "an_internal_load_balancer_takes_the_same_policy" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    internal = true
  }

  assert {
    condition     = aws_lb_listener.https.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-Res-2021-06" && length(aws_lb_listener.webhooks) == 0
    error_message = "T-1541: the module has one policy for every ALB (the README names the one policy); the internal and admin ALBs take it too"
  }
}
