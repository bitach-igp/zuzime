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
    large_body_routes = [{
      host       = "api-il.test.example"
      path_regex = "^/v1/institutions/[0-9a-f-]+/rosters$"
    }]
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

  # What the override relaxes is blocked again, everywhere but the one route: after the managed groups, one rule for the host, one for the
  # method of that host and one for the path of that host and method (T-1500 names them by index; with one route that is host, method-0, path-0).
  assert {
    condition = (
      [for r in aws_wafv2_web_acl.this.rule : r.name if startswith(r.name, "body-size-outside-exempt-")] == [for r in aws_wafv2_web_acl.this.rule : r.name if startswith(r.name, "body-size-outside-exempt-")]
      && toset([for r in aws_wafv2_web_acl.this.rule : "${r.name}@${r.priority}" if startswith(r.name, "body-size-outside-exempt-")]) == toset(["body-size-outside-exempt-host@50", "body-size-outside-exempt-method-0@51", "body-size-outside-exempt-path-0@70"])
    )
    error_message = "T-0068: one blocking rule each for host (50), method (51) and path (70), nothing else"
  }

  assert {
    condition = alltrue([
      for r in [for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-")] :
      r.priority > 12 && length(r.action[0].block) == 1 && length(r.statement[0].and_statement[0].statement[0].label_match_statement) == 1 && r.statement[0].and_statement[0].statement[0].label_match_statement[0].key == "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body"
    ])
    error_message = "T-0068: each companion rule blocks after the managed groups, and starts from the SizeRestrictions_BODY label"
  }

  # The host rule: labelled and not the one exempt host.
  assert {
    condition = (
      length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-host"]).statement[0].and_statement[0].statement) == 2
      && one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-host"]).statement[0].and_statement[0].statement[1].not_statement[0].statement[0].regex_match_statement[0].regex_string == "^api-il\\.test\\.example\\.?(:[0-9]+)?$"
    )
    error_message = "T-0068: the host rule blocks a labelled request whose Host is not the exempt one"
  }

  # The path rule: labelled, on that host, with that method, and not that path.
  assert {
    condition = (
      length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-path-0"]).statement[0].and_statement[0].statement) == 4
      && one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-path-0"]).statement[0].and_statement[0].statement[1].regex_match_statement[0].regex_string == "^api-il\\.test\\.example\\.?(:[0-9]+)?$"
      && one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-path-0"]).statement[0].and_statement[0].statement[2].byte_match_statement[0].search_string == "POST"
      && one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-path-0"]).statement[0].and_statement[0].statement[3].not_statement[0].statement[0].regex_match_statement[0].regex_string == "^/v1/institutions/[0-9a-f-]+/rosters$"
    )
    error_message = "T-0068: the path rule blocks a labelled request to the exempt host and method whose path is not the exempt one"
  }
}

# T-1500: two routes on two hosts (the public ALB: the roster import on the API host and a legal-text proposal on the admin host). The exemption is an
# OR over the routes: a request passes only when its host, its method for that host and its path for that host and method are listed together, so the
# admin host's path is not exempt on the API host and the reverse.
run "two_routes_on_two_hosts_are_an_or_not_a_mix" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [
      { host = "api-il.test.example", path_regex = "^/v1/institutions/[0-9a-f-]+/rosters$" },
      { host = "admin.test.example", path_regex = "^/legal/documents$" },
    ]
  }

  # Hosts sort admin, api-il: the method rules are 51 (admin) and 52 (api-il), the path rules 70 and 71.
  assert {
    condition = toset([for r in aws_wafv2_web_acl.this.rule : "${r.name}@${r.priority}" if startswith(r.name, "body-size-outside-exempt-")]) == toset([
      "body-size-outside-exempt-host@50",
      "body-size-outside-exempt-method-0@51", "body-size-outside-exempt-method-1@52",
      "body-size-outside-exempt-path-0@70", "body-size-outside-exempt-path-1@71",
    ])
    error_message = "T-1500: one host rule, one method rule per host, one path rule per host and method, with fixed priorities"
  }

  # The host rule exempts both hosts, as "labelled and not host A and not host B".
  assert {
    condition = (
      length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-host"]).statement[0].and_statement[0].statement) == 3
      && toset([for s in slice(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-host"]).statement[0].and_statement[0].statement, 1, 3) : s.not_statement[0].statement[0].regex_match_statement[0].regex_string]) == toset(["^api-il\\.test\\.example\\.?(:[0-9]+)?$", "^admin\\.test\\.example\\.?(:[0-9]+)?$"])
    )
    error_message = "T-1500: the host rule blocks a labelled request whose Host is neither exempt host"
  }

  # Each host's path rule names that host's own path and no other.
  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule : (
        r.statement[0].and_statement[0].statement[1].regex_match_statement[0].regex_string == "^admin\\.test\\.example\\.?(:[0-9]+)?$"
        ? r.statement[0].and_statement[0].statement[3].not_statement[0].statement[0].regex_match_statement[0].regex_string == "^/legal/documents$"
        : r.statement[0].and_statement[0].statement[3].not_statement[0].statement[0].regex_match_statement[0].regex_string == "^/v1/institutions/[0-9a-f-]+/rosters$"
      ) if startswith(r.name, "body-size-outside-exempt-path-")
    ])
    error_message = "T-1500: the admin host's path is exempt only on the admin host, and the roster path only on the API host"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule : (
        length(r.statement[0].and_statement[0].statement) == 3
        && r.statement[0].and_statement[0].statement[2].not_statement[0].statement[0].byte_match_statement[0].search_string == "POST"
      ) if startswith(r.name, "body-size-outside-exempt-method-")
    ])
    error_message = "T-1500: each host's method rule exempts POST and nothing else"
  }
}

# T-1500: two paths on one host and method (the internal ALB: the roster import and the API's legal-text proposal) join into one expression.
run "two_paths_on_one_host_join_into_one_expression" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [
      { host = "api-il-internal.test.example", path_regex = "^/v1/institutions/[0-9a-f-]+/rosters$" },
      { host = "api-il-internal.test.example", path_regex = "^/v1/admin/legal/documents$" },
    ]
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-")]) == 3
    error_message = "T-1500: one host, one method and one path rule, whatever the number of paths"
  }

  assert {
    condition     = one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-path-0"]).statement[0].and_statement[0].statement[3].not_statement[0].statement[0].regex_match_statement[0].regex_string == "(^/v1/institutions/[0-9a-f-]+/rosters$)|(^/v1/admin/legal/documents$)"
    error_message = "T-1500: the two paths are one alternation, each branch anchored"
  }
}

# T-1500: a second method on the same host is its own group, so a path exempt for POST is not exempt for PUT.
run "a_route_with_another_method_is_its_own_group" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [
      { host = "a.test.example", path_regex = "^/one$" },
      { host = "a.test.example", path_regex = "^/two$", method = "PUT" },
    ]
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-path-")]) == 2 && length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-method-")]) == 1
    error_message = "T-1500: one path rule per host and method, one method rule per host"
  }

  assert {
    condition = (
      length(one([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-method-")]).statement[0].and_statement[0].statement) == 4
      && toset([for s in slice(one([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-method-")]).statement[0].and_statement[0].statement, 2, 4) : s.not_statement[0].statement[0].byte_match_statement[0].search_string]) == toset(["POST", "PUT"])
    )
    error_message = "T-1500: the host's method rule exempts the two methods"
  }
}

run "too_many_exempt_hosts_are_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [for i in range(9) : { host = "h${i}.test.example", path_regex = "^/x$" }]
  }

  expect_failures = [var.large_body_routes]
}

# T-1500: the admin host's rules. Off by default; with a host, a per-address limit on /auth/ and, only for a non-empty country list, a geo rule.
run "no_admin_rules_by_default" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "admin-")]) == 0
    error_message = "T-1500: a load balancer with no admin host has no admin rule"
  }

  assert {
    condition     = aws_lb.this.xff_header_processing_mode == "append" && aws_lb.this.drop_invalid_header_fields == true
    error_message = "T-1500: every ALB appends to X-Forwarded-For (the AWS default, pinned) and drops invalid header fields"
  }
}

run "admin_host_rate_rule_without_countries" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.test.example", auth_per_5_minutes = 100 }
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]) == 0 && length([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]) == 1
    error_message = "T-1500: with no countries the admin host has the rate rule and no geo rule"
  }

  assert {
    condition = (
      one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).priority == 4
      && length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).action[0].block) == 1
      && one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).statement[0].rate_based_statement[0].limit == 100
    )
    error_message = "T-1500: the admin rate rule blocks past 100 requests per address in 5 minutes, at priority 4 (after the SSO rules, before the managed groups)"
  }

  # The key is the address that connected to the ALB; the first X-Forwarded-For entry (FORWARDED_IP) is the client's to write.
  assert {
    condition = (
      one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).statement[0].rate_based_statement[0].aggregate_key_type == "IP"
      && length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).statement[0].rate_based_statement[0].forwarded_ip_config) == 0
    )
    error_message = "T-1500: the admin rate rule counts the connecting address (IP, no forwarded_ip_config), never the X-Forwarded-For header"
  }

  # Scoped by host (lower-cased) and by path (/auth/).
  assert {
    condition = (
      one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).statement[0].rate_based_statement[0].scope_down_statement[0].and_statement[0].statement[0].regex_match_statement[0].regex_string == "^admin\\.test\\.example\\.?(:[0-9]+)?$"
      && one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).statement[0].rate_based_statement[0].scope_down_statement[0].and_statement[0].statement[1].regex_match_statement[0].regex_string == "^/auth/"
    )
    error_message = "T-1500: the admin rate rule counts only the admin host's /auth/ paths"
  }
}

# T-1500: the admin host is matched so a Host variant the listener may still route to the admin service is counted too (fail closed): the Host lower-cased by the WAF (T-1629: the variable itself must already be lower case), an optional
# trailing dot, an optional port; nothing wider than that host.
run "admin_host_match_covers_host_variants" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.test.example", countries = ["IL"] }
  }

  assert {
    condition = (
      alltrue([for h in ["admin.test.example", "admin.test.example.", "admin.test.example:443", "admin.test.example.:8443"] : can(regex(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).statement[0].rate_based_statement[0].scope_down_statement[0].and_statement[0].statement[0].regex_match_statement[0].regex_string, h))])
      && !anytrue([for h in ["xadmin.test.example", "admin.test.example.evil.example", "admin-test.example", "admin.test.example:", "admin.test.example:44a", "api.test.example"] : can(regex(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]).statement[0].rate_based_statement[0].scope_down_statement[0].and_statement[0].statement[0].regex_match_statement[0].regex_string, h))])
    )
    error_message = "T-1500: the admin rate rule matches the admin host with an optional trailing dot and port, and no other host"
  }

  assert {
    condition = (
      alltrue([for h in ["admin.test.example", "admin.test.example.", "admin.test.example:443", "admin.test.example.:8443"] : can(regex(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]).statement[0].and_statement[0].statement[0].regex_match_statement[0].regex_string, h))])
      && !anytrue([for h in ["xadmin.test.example", "admin.test.example.evil.example", "admin-test.example", "admin.test.example:", "admin.test.example:44a", "api.test.example"] : can(regex(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]).statement[0].and_statement[0].statement[0].regex_match_statement[0].regex_string, h))])
    )
    error_message = "T-1500: the country rule matches the admin host with an optional trailing dot and port, and no other host"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule : alltrue([
        for t in r.statement[0].rate_based_statement[0].scope_down_statement[0].and_statement[0].statement[0].regex_match_statement[0].text_transformation : t.type == "LOWERCASE"
      ]) if r.name == "admin-auth-rate-limit"
    ])
    error_message = "T-1500: the Host is lower-cased before it is matched"
  }
}

# T-1500: the roots exempt a route on the admin host and give the same host its admin rules; one regular expression serves both.
run "the_admin_host_may_also_be_an_exempt_host" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "admin.test.example", path_regex = "^/legal/documents$" }]
    admin_host_rules  = { host = "admin.test.example", countries = ["IL"] }
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "body-size-outside-exempt-") || startswith(r.name, "admin-")]) == 5
    error_message = "T-1500: the host rule, method rule, path rule, rate rule and country rule all plan together"
  }
}

run "admin_host_country_allow_list" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.test.example", countries = ["IL", "US"] }
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]) == 1 && length([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-auth-rate-limit"]) == 1
    error_message = "T-1500: with countries the admin host has the geo rule beside the rate rule"
  }

  # "The admin host and not one of these countries" is blocked: no other host is touched.
  assert {
    condition = (
      length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]).action[0].block) == 1
      && one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]).statement[0].and_statement[0].statement[0].regex_match_statement[0].regex_string == "^admin\\.test\\.example\\.?(:[0-9]+)?$"
      && toset(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]).statement[0].and_statement[0].statement[1].not_statement[0].statement[0].geo_match_statement[0].country_codes) == toset(["IL", "US"])
    )
    error_message = "T-1500: the geo rule blocks the admin host from any country but IL and US, and matches no other host"
  }

  # Also on the connecting address, not the X-Forwarded-For header.
  assert {
    condition     = length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "admin-country-allow-list"]).statement[0].and_statement[0].statement[1].not_statement[0].statement[0].geo_match_statement[0].forwarded_ip_config) == 0
    error_message = "T-1500: the geo rule has no forwarded_ip_config: it reads the address that connected"
  }
}

run "admin_country_codes_are_two_upper_case_letters" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.test.example", countries = ["il"] }
  }

  expect_failures = [var.admin_host_rules]
}

run "admin_auth_limit_below_waf_minimum" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.test.example", auth_per_5_minutes = 5 }
  }

  expect_failures = [var.admin_host_rules]
}

# T-1629: a host outside lowercase dot-separated labels would widen or break the WAF's lower-cased regular expressions, so the plan refuses it.
run "large_body_host_0_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "Admin.example.com", path_regex = "^/x$" }]
  }

  expect_failures = [var.large_body_routes]
}

run "admin_host_0_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "Admin.example.com" }
  }

  expect_failures = [var.admin_host_rules]
}

run "large_body_host_1_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "admin.example.com:443", path_regex = "^/x$" }]
  }

  expect_failures = [var.large_body_routes]
}

run "admin_host_1_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.example.com:443" }
  }

  expect_failures = [var.admin_host_rules]
}

run "large_body_host_2_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "admin.example.com/", path_regex = "^/x$" }]
  }

  expect_failures = [var.large_body_routes]
}

run "admin_host_2_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.example.com/" }
  }

  expect_failures = [var.admin_host_rules]
}

run "large_body_host_3_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "a(b).example.com", path_regex = "^/x$" }]
  }

  expect_failures = [var.large_body_routes]
}

run "admin_host_3_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "a(b).example.com" }
  }

  expect_failures = [var.admin_host_rules]
}

run "large_body_host_4_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "admin.example.com.", path_regex = "^/x$" }]
  }

  expect_failures = [var.large_body_routes]
}

run "admin_host_4_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "admin.example.com." }
  }

  expect_failures = [var.admin_host_rules]
}

run "large_body_host_5_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "a..b", path_regex = "^/x$" }]
  }

  expect_failures = [var.large_body_routes]
}

run "admin_host_5_is_refused" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    admin_host_rules = { host = "a..b" }
  }

  expect_failures = [var.admin_host_rules]
}

run "plain_lower_case_hosts_plan" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    large_body_routes = [{ host = "api-il.test.example", path_regex = "^/x$" }]
    admin_host_rules  = { host = "admin.test.example" }
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if startswith(r.name, "admin-")]) > 0
    error_message = "T-1629: a plain lower-case host still plans with its admin rules"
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
        && r.statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].regex_string == "^(/v1)?/institutions/[^/]+/sso(/link)?/start/?$"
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
        && r.statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].regex_string == "^(/v1)?/sso/(callback|exchange)/?$"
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

# T-2297: the public join operations carry their own per-IP rate rule beside the application's limits (T-2076); null leaves it out.
run "join_rate_rule_by_default" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if r.name == "join-rate-limit"]) == 1
    error_message = "T-2297: the join rate rule is in the web ACL by default, once"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule : (
        length(r.action[0].block) == 1
        && r.statement[0].rate_based_statement[0].limit == 300
        && r.statement[0].rate_based_statement[0].aggregate_key_type == "IP"
        && length(r.statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].field_to_match[0].uri_path) == 1
        && { for t in r.statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].text_transformation : tostring(t.priority) => t.type } == { "0" = "URL_DECODE", "1" = "NORMALIZE_PATH_WIN" }
      ) if r.name == "join-rate-limit"
    ])
    error_message = "T-2297: the rule blocks past 300 requests per IP in 5 minutes, on the decoded and normalized path"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule : (
        r.visibility_config[0].metric_name == "join-rate-limit"
        && r.visibility_config[0].cloudwatch_metrics_enabled
        && r.visibility_config[0].sampled_requests_enabled
      ) if r.name == "join-rate-limit"
    ])
    error_message = "T-2297: the rule has its own metric and keeps sampled requests"
  }

  # Each row's path is decoded once, as URL_DECODE does (%2F becomes the JSON escape \u002F), then matched.
  assert {
    condition = alltrue([
      for path, counted in {
        "/v1/join/open"                                                              = true
        "/v1/join/code"                                                              = true
        "/v1/join/code/verify"                                                       = true
        "/v1/join/submit"                                                            = true
        "/v1/join/anything"                                                          = true
        "/v1%2Fjoin%2fopen"                                                          = true
        "/v1/join%2Fcode%2Fverify"                                                   = true
        "/v1/%6Aoin/open"                                                            = true
        "/join/open"                                                                 = true
        "/join%2Fsubmit"                                                             = true
        "/v1/institutions/0198f0a1-0000-7000-8000-000000000000/join-requests"        = false
        "/v1/institutions/0198f0a1-0000-7000-8000-000000000000/join-requests/x/link" = false
        "/v1/institutions/0198f0a1-0000-7000-8000-000000000000%2Fjoin-requests"      = false
        "/v1/institutions/x/join/open"                                               = false
        "/v1/join-requests"                                                          = false
        "/v1/join"                                                                   = false
        "/join"                                                                      = false
        "/v1/joined/open"                                                            = false
        "/v2/join/open"                                                              = false
        "/v1/auth/otp/start"                                                         = false
      } :
      can(regex(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "join-rate-limit"]).statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].regex_string, jsondecode("\"${replace(path, "%", "\\u00")}\""))) == counted
    ])
    error_message = "T-2297: the rule counts the public join paths, with and without /v1 and with an encoded slash, and not the staff's join-requests"
  }
}

# T-2390: the rules that count by path decode it (priority 0) and then normalize it (priority 1), as the API's URL parser reads dot segments and
# backslashes. The webhook and large-body rules read the path as sent.
run "path_counting_rules_decode_then_normalize_and_the_others_read_the_path_as_sent" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    webhook_listener  = { allowed_cidrs = ["198.51.100.0/24"] }
    large_body_routes = [{ host = "api-il-internal.test.example", path_regex = "^/v1/institutions/[0-9a-f-]+/rosters$" }]
  }

  assert {
    condition = alltrue([
      for name in ["sso-start-rate-limit", "sso-rate-limit", "join-rate-limit"] : {
        for t in one([for r in aws_wafv2_web_acl.this.rule : r if r.name == name]).statement[0].rate_based_statement[0].scope_down_statement[0].regex_match_statement[0].text_transformation :
        tostring(t.priority) => t.type
      } == { "0" = "URL_DECODE", "1" = "NORMALIZE_PATH_WIN" }
    ])
    error_message = "T-2390: each of the three rules decodes the path at priority 0 and normalizes it at priority 1, and does nothing else to it"
  }

  assert {
    condition     = [for t in one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "webhooks-provider-allowlist"]).statement[0].and_statement[0].statement[0].regex_match_statement[0].text_transformation : t.type] == ["NONE"]
    error_message = "T-2390: the webhook allow-list reads the path as sent"
  }

  assert {
    condition     = [for t in one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "body-size-outside-exempt-path-0"]).statement[0].and_statement[0].statement[3].not_statement[0].statement[0].regex_match_statement[0].text_transformation : t.type] == ["NONE"]
    error_message = "T-2390: the large-body path rule reads the path as sent"
  }
}

# With every optional rule in place, no two rules share a priority.
run "the_join_rate_rule_has_a_priority_of_its_own" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    webhook_listener  = { allowed_cidrs = ["198.51.100.0/24"] }
    admin_host_rules  = { host = "admin.example.test", countries = ["IL"] }
    large_body_routes = [{ host = "api.example.test", path_regex = "^/v1/x$" }]
  }

  assert {
    condition     = contains(output.waf_rule_names, "join-rate-limit") && contains(output.waf_rule_names, "admin-country-allow-list") && length(distinct([for r in aws_wafv2_web_acl.this.rule : r.priority])) == length([for r in aws_wafv2_web_acl.this.rule : r.name])
    error_message = "T-2297: every rule of the web ACL has its own priority"
  }

  assert {
    condition     = length(distinct([for r in aws_wafv2_web_acl.this.rule : r.visibility_config[0].metric_name])) == length([for r in aws_wafv2_web_acl.this.rule : r.name])
    error_message = "T-2297: every rule of the web ACL has its own metric"
  }
}

run "join_rate_limit_takes_the_value_given" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    join_rate_limits = { per_5_minutes = 250 }
  }

  assert {
    condition     = one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "join-rate-limit"]).statement[0].rate_based_statement[0].limit == 250
    error_message = "T-2297: the variable sets the limit"
  }
}

run "join_rate_rule_off" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    join_rate_limits = null
  }

  assert {
    condition     = !contains(output.waf_rule_names, "join-rate-limit") && contains(output.waf_rule_names, "sso-rate-limit")
    error_message = "T-2297: null leaves the join rule out and the SSO rules in"
  }
}

run "join_rate_below_waf_minimum" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    join_rate_limits = { per_5_minutes = 9 }
  }

  expect_failures = [var.join_rate_limits]
}

run "join_rate_above_the_global_limit" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    join_rate_limits = { per_5_minutes = 2001 }
  }

  expect_failures = [var.join_rate_limits]
}

# The wiring is read from the files (a child module's resources cannot be read from a root's assert): in each environment the public load
# balancer takes the module's default, and the internal one, the only place the variable is set, passes null.
run "each_environment_limits_joins_on_the_public_load_balancer_only" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition = var.join_rate_limits.per_5_minutes == 300 && alltrue([for e in ["staging", "prod"] :
      length(regexall("\nmodule \"alb\" \\{", file("envs/${e}/main.tf"))) == 1 &&
      length(regexall("join_rate_limits\\s*=", file("envs/${e}/main.tf"))) == 1 &&
      can(regex("\n\\s*join_rate_limits\\s*=\\s*null\n", split("\n}\n", split("\nmodule \"internal_alb\" {", file("envs/${e}/main.tf"))[1])[0]))
    ])
    error_message = "T-2297: envs/staging and envs/prod keep the default limit on the public load balancer and pass null on the internal one"
  }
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

# T-1934: the webhook rule's expression against the table the API test also reads (webhook-paths.json). `rule` is what the rule matches,
# `receiver` what the API serves as the provider webhook. The WAF's URI path holds no query or fragment, so both are cut before matching.
run "every_spelling_of_the_webhook_takes_the_provider_allow_list" {
  command = plan

  module {
    source = "./modules/alb"
  }

  variables {
    webhook_listener = { allowed_cidrs = ["198.51.100.0/24"] }
  }

  assert {
    condition = alltrue([
      for row in jsondecode(file("./tests/webhook-paths.json")) :
      can(regex(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "webhooks-provider-allowlist"]).statement[0].and_statement[0].statement[0].regex_match_statement[0].regex_string, regex("^[^?#]*", row.path))) == row.rule
    ])
    error_message = "T-1934: the rule matches exactly the rows of webhook-paths.json marked `rule`"
  }

  assert {
    condition     = length(aws_lb_listener.webhooks) == 1 && alltrue([for row in jsondecode(file("./tests/webhook-paths.json")) : row.rule if row.receiver])
    error_message = "T-1934: every spelling that reaches the receiver is matched by the rule"
  }

  assert {
    condition = (
      one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "webhooks-provider-allowlist"]).priority == 100
      && length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "webhooks-provider-allowlist"]).action[0].block) == 1
      && length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "webhooks-provider-allowlist"]).statement[0].and_statement[0].statement) == 2
      && length(one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "webhooks-provider-allowlist"]).statement[0].and_statement[0].statement[1].not_statement[0].statement[0].ip_set_reference_statement) == 1
    )
    error_message = "T-1934: it still blocks, at priority 100, every caller outside the provider list"
  }
}

run "no_webhook_rule_without_an_allow_list" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r if r.name == "webhooks-provider-allowlist"]) == 0 && length(aws_wafv2_ip_set.webhook_providers) == 0 && length(aws_lb_listener.webhooks) == 0
    error_message = "T-1934: an empty allow-list creates no rule, no IP set and no listener, as before"
  }
}

# T-2185: what the firewall's log holds, and how long the load balancers' own logs are kept.
run "the_firewall_log_redacts_the_query_string_and_the_headers_that_can_carry_one_or_a_credential" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition = toset(flatten([for f in aws_wafv2_web_acl_logging_configuration.this.redacted_fields : [for h in f.single_header : h.name]])) == toset([
      "authorization", "cookie", "referer", "stripe-signature", "workos-signature", "x-staff-session", "x-step-up", "x-webhook-signature", "x-zuz-console-access",
    ])
    error_message = "T-2185: every header that carries a token, a session secret, a signature or a query string is redacted"
  }

  assert {
    condition     = length([for f in aws_wafv2_web_acl_logging_configuration.this.redacted_fields : f if length(f.query_string) == 1]) == 1
    error_message = "T-2185: the query string is redacted"
  }

  assert {
    condition     = length(aws_wafv2_web_acl_logging_configuration.this.redacted_fields) == 10
    error_message = "T-2185: exactly ten fields are redacted; the path and the method stay readable"
  }
}

run "the_firewall_log_keeps_blocked_and_counted_requests_only" {
  command = plan

  module {
    source = "./modules/alb"
  }

  assert {
    condition     = [for f in aws_wafv2_web_acl_logging_configuration.this.logging_filter : f.default_behavior] == ["DROP"]
    error_message = "T-2185: a request no filter keeps is not logged"
  }

  assert {
    condition     = [for f in flatten([for l in aws_wafv2_web_acl_logging_configuration.this.logging_filter : [for x in l.filter : x]]) : "${f.behavior} ${f.requirement}"] == ["KEEP MEETS_ANY"]
    error_message = "T-2185: the one filter keeps a request that meets any of its conditions"
  }

  assert {
    condition     = toset(flatten([for l in aws_wafv2_web_acl_logging_configuration.this.logging_filter : [for f in l.filter : [for c in f.condition : [for a in c.action_condition : a.action]]]])) == toset(["BLOCK", "COUNT"])
    error_message = "T-2185: a blocked request and a counted request are kept, an allowed one is not"
  }

  assert {
    condition     = alltrue([for v in concat(aws_wafv2_web_acl.this.visibility_config[*], flatten([for r in aws_wafv2_web_acl.this.rule : r.visibility_config[*]])) : v.cloudwatch_metrics_enabled])
    error_message = "T-2185: the web ACL and every rule still publish their metrics, whatever the log keeps"
  }
}

run "load_balancer_logs_expire_after_30_days_and_other_logs_keep_their_time" {
  command = plan

  module {
    source = "./modules/log-bucket"
  }

  variables {
    name                = "zuz-test-logs"
    access_log_prefixes = ["zuz-test", "zuz-test-internal"]
  }

  assert {
    condition = { for r in aws_s3_bucket_lifecycle_configuration.this.rule : r.id => [r.status, r.filter[0].prefix, r.expiration[0].days, r.noncurrent_version_expiration[0].noncurrent_days] if r.id != "expire" } == {
      "expire-access-logs-zuz-test"          = ["Enabled", "zuz-test/AWSLogs/", 30, 1]
      "expire-access-logs-zuz-test-internal" = ["Enabled", "zuz-test-internal/AWSLogs/", 30, 1]
    }
    error_message = "T-2185: each load balancer's prefix, and no other, expires at 30 days, and the versioned copy goes a day later"
  }

  assert {
    condition     = [for r in aws_s3_bucket_lifecycle_configuration.this.rule : [r.status, r.expiration[0].days, r.noncurrent_version_expiration[0].noncurrent_days] if r.id == "expire"] == [["Enabled", 400, 30]]
    error_message = "T-2185: the bucket-wide rule keeps its times for every other log"
  }
}

run "a_log_bucket_without_load_balancers_has_the_bucket_wide_rule_only" {
  command = plan

  module {
    source = "./modules/log-bucket"
  }

  variables {
    name = "zuz-test-logs"
  }

  assert {
    condition     = [for r in aws_s3_bucket_lifecycle_configuration.this.rule : r.id] == ["expire"]
    error_message = "T-2185: no prefix named, no extra rule"
  }
}

run "an_empty_access_log_prefix_is_refused" {
  command = plan

  module {
    source = "./modules/log-bucket"
  }

  variables {
    name                = "zuz-test-logs"
    access_log_prefixes = [""]
  }

  expect_failures = [var.access_log_prefixes]
}

# A child module's resources cannot be read from a root's assert, so the wiring is read from the files: the names of the load balancers a root
# builds are the prefixes its log bucket expires.
run "each_environment_names_all_its_load_balancers_to_its_log_bucket" {
  command = plan

  module {
    source = "./modules/log-bucket"
  }

  variables {
    name = "zuz-test-logs"
  }

  assert {
    condition = var.name != "" && alltrue([for e in ["staging", "prod"] :
      length(regexall("modules/alb\"", file("envs/${e}/main.tf"))) == 2 &&
      join(", ", flatten(regexall("modules/alb\"\\s+name\\s+=\\s+([^\\n]+)", file("envs/${e}/main.tf")))) ==
      try(regex("modules/log-bucket\"\\s+name[^\\n]+\\s+access_log_prefixes\\s+=\\s+\\[([^\\]]+)\\]", file("envs/${e}/main.tf"))[0], "")
    ])
    error_message = "T-2185: envs/staging and envs/prod pass the name of every load balancer they build to the log bucket"
  }
}
