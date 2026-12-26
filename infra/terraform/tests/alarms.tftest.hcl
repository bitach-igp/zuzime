# T-0054: modules/alarms against a mocked AWS provider. Applied (not only planned) so that every computed value is known to the
# assertions. The alert table of docs/runbooks/README.md is checked here by RUN number and alert name; apps/api/src/alarms-contract.test.ts
# reads the table itself and fails when a row has no alarm.

mock_provider "aws" {
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:il-central-1:111111111111:zuz-test" }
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

# The tickets topic has its own ARN, so a page and a ticket differ by value.
override_resource {
  target = aws_sns_topic.this["tickets"]
  values = { arn = "arn:aws:sns:il-central-1:111111111111:zuz-test-tickets" }
}

variables {
  name                   = "zuz-test"
  pager_endpoint         = "https://events.pager.example/integration/test/enqueue"
  budget_limit_usd       = 1000
  db_instance_identifier = "zuz-test"
  db_replica_identifier  = "zuz-test-replica"
  certificate_arns       = { platform = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000" }

  ingress_services = {
    api-il = {
      load_balancer_arn = "arn:aws:elasticloadbalancing:il-central-1:111111111111:loadbalancer/app/zuz-test/0123456789abcdef"
      target_group_arn  = "arn:aws:elasticloadbalancing:il-central-1:111111111111:targetgroup/zuz-test-api-il/0123456789abcdef"
      run               = "RUN-05"
    }
    jit-il = {
      load_balancer_arn = "arn:aws:elasticloadbalancing:il-central-1:111111111111:loadbalancer/app/zuz-test/0123456789abcdef"
      target_group_arn  = "arn:aws:elasticloadbalancing:il-central-1:111111111111:targetgroup/zuz-test-jit-il/fedcba9876543210"
      run               = "RUN-02"
    }
  }

  ecs_services = {
    api-il = { cluster_name = "zuz-test", service_name = "zuz-test-api-il", run = "RUN-05" }
    jit-il = { cluster_name = "zuz-test", service_name = "zuz-test-jit-il", run = "RUN-02" }
  }
}

run "every_alert_row_has_an_alarm_naming_its_run" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "JIT latency") && strcontains(d, "RUN-02")])
    error_message = "the alert table row JIT latency needs an alarm whose description names it and RUN-02"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "JIT errors") && strcontains(d, "RUN-02")])
    error_message = "the alert table row JIT errors needs an alarm whose description names it and RUN-02"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Webhook lag") && strcontains(d, "RUN-05")])
    error_message = "the alert table row Webhook lag needs an alarm whose description names it and RUN-05"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Reconciliation break") && strcontains(d, "RUN-03")])
    error_message = "the alert table row Reconciliation break needs an alarm whose description names it and RUN-03"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Workflow failure") && strcontains(d, "RUN-01") && strcontains(d, "RUN-03")])
    error_message = "the alert table row Workflow failure needs an alarm whose description names it and RUN-01, RUN-03"
  }

  assert {
    condition     = !anytrue([for d in output.alarm_descriptions : strcontains(lower(d), join("", ["tem", "poral"]))])
    error_message = "T-1479: no alarm description mentions the removed workflow engine (its backlog alarm is gone)"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Webhook lag") && strcontains(d, "RUN-05")]) && length(output.alarm_descriptions) > 10
    error_message = "T-1479 positive control: RUN-05 keeps its Webhook lag alarm and the descriptions are not empty"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "RDS CPU") && strcontains(d, "RUN-02")])
    error_message = "the alert table row RDS CPU needs an alarm whose description names it and RUN-02"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Certificate expiry") && strcontains(d, "RUN-07")])
    error_message = "the alert table row Certificate expiry needs an alarm whose description names it and RUN-07"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Port contract check") && strcontains(d, "RUN-01")])
    error_message = "the alert table row Port contract check needs an alarm whose description names it and RUN-01"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "US banking provider") && strcontains(d, "RUN-09")])
    error_message = "the alert table row US banking provider needs an alarm whose description names it and RUN-09"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Staff SSO link written") && strcontains(d, "RUN-11")])
    error_message = "the alert table row Staff SSO link written needs an alarm whose description names it and RUN-11"
  }

  assert {
    condition     = anytrue([for d in output.alarm_descriptions : strcontains(d, "Staff SSO invite accepted") && strcontains(d, "RUN-11")])
    error_message = "the alert table row Staff SSO invite accepted needs an alarm whose description names it and RUN-11"
  }

  # The RUN-10 alarms are read from the resources (outputs.tf is outside T-1117's files and does not list them).
  assert {
    condition     = length([for a in aws_cloudwatch_metric_alarm.staff_deprovision_refused : a if strcontains(a.alarm_description, "Staff removal refused") && strcontains(a.alarm_description, "RUN-10")]) == 2
    error_message = "the alert table row Staff removal refused needs one alarm per paging reason (unknown_org, scim_unauthorized), each naming RUN-10"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_metric_alarm.staff_drift_guard_standing.alarm_description, "Staff drift guard standing") && strcontains(aws_cloudwatch_metric_alarm.staff_drift_guard_standing.alarm_description, "RUN-10")
    error_message = "the alert table row Staff drift guard standing needs an alarm whose description names it and RUN-10"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.alarm_description, "Staff removal abandoned") && strcontains(aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.alarm_description, "RUN-10")
    error_message = "the alert table row Staff removal abandoned needs an alarm whose description names it and RUN-10"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.alarm_description, "(ticket)") && strcontains(aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.alarm_description, "RUN-10") && strcontains(aws_cloudwatch_metric_alarm.staff_deprovision_lag.alarm_description, "(ticket)") && strcontains(aws_cloudwatch_metric_alarm.staff_deprovision_lag.alarm_description, "RUN-10")
    error_message = "the two RUN-10 tickets say they are tickets and name RUN-10"
  }

  assert {
    condition     = alltrue([for d in output.alarm_descriptions : can(regex("RUN-[0-9][0-9]", d))])
    error_message = "every alarm and rule description names a runbook"
  }
}

# T-1627: five failed passkey sign-ins in a row on one staff account page through RUN-14. One dimensionless count at the fifth failure, so any
# occurrence in five minutes pages; no failures is the normal state, so missing data is quiet.
run "zuz_staff_sign_in_failures_page" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.namespace == "Zuz" && aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.metric_name == "zuz_staff.sign_in_failures" && try(length(aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.dimensions), 0) == 0
    error_message = "the staff sign-in alarm reads the dimensionless zuz_staff.sign_in_failures series the API emits"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.statistic == "Sum" && aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.threshold == 1 && aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.comparison_operator == "GreaterThanOrEqualToThreshold" && aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.period == 300 && aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.evaluation_periods == 1 && aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.datapoints_to_alarm == 1
    error_message = "one zuz_staff.sign_in_failures in five minutes pages"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.treat_missing_data == "notBreaching" && contains(aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.alarm_actions, aws_sns_topic.this["pages"].arn)
    error_message = "missing data is not breaching (no failures is the normal state) and the alarm goes to the pages topic"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.alarm_description, "Zuz staff sign-in failures") && strcontains(aws_cloudwatch_metric_alarm.zuz_staff_sign_in_failures.alarm_description, "RUN-14")
    error_message = "the alert table row Zuz staff sign-in failures needs an alarm whose description names it and RUN-14"
  }
}

run "staff_sso_link_alarms_page_on_any_occurrence" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition = alltrue([
      for a in [aws_cloudwatch_metric_alarm.sso_link_written, aws_cloudwatch_metric_alarm.sso_invite_accepted] :
      a.namespace == "Zuz" && a.statistic == "Sum" && a.threshold == 1 && a.comparison_operator == "GreaterThanOrEqualToThreshold" && a.period == 300 && a.evaluation_periods == 1 && a.datapoints_to_alarm == 1 && a.treat_missing_data == "notBreaching" && contains(a.alarm_actions, aws_sns_topic.this["pages"].arn)
    ])
    error_message = "one staff SSO link or invite acceptance in five minutes pages; missing data is quiet because no link is the normal state"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.sso_link_written.metric_name == "staff.sso_link_written" && aws_cloudwatch_metric_alarm.sso_invite_accepted.metric_name == "staff.sso_invite_accepted" && try(length(aws_cloudwatch_metric_alarm.sso_link_written.dimensions), 0) == 0 && try(length(aws_cloudwatch_metric_alarm.sso_invite_accepted.dimensions), 0) == 0
    error_message = "the link alarms read the dimensionless staff.sso_link_written and staff.sso_invite_accepted series the API emits"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.auth_alert_undelivered.metric_name == "auth.alert_undelivered" && try(length(aws_cloudwatch_metric_alarm.auth_alert_undelivered.dimensions), 0) == 0 && aws_cloudwatch_metric_alarm.auth_alert_undelivered.threshold == 1 && contains(aws_cloudwatch_metric_alarm.auth_alert_undelivered.alarm_actions, aws_sns_topic.this["tickets"].arn)
    error_message = "one security alert given up or expired in five minutes opens a ticket (T-1127)"
  }
}

# T-1117: the WorkOS removal path. Counts are pinned: 2 refusal alarms (one per paging reason), 1 guard ticket, 1 standing-guard page,
# 1 abandoned page and 1 lag ticket, i.e. 6 alarms on staff.deprovision_* and staff.drift_* (T-1117 added no job; the job_stale count is pinned in dead_worker_pages).
# Page versus ticket is pinned here by ARN, and textually by apps/api/src/alarms-contract.test.ts (local.pages_arn / local.tickets_arn).
run "staff_removal_path_alarms" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.staff_deprovision_refused) == 2 && toset(keys(aws_cloudwatch_metric_alarm.staff_deprovision_refused)) == toset(["unknown_org", "scim_unauthorized"]) && alltrue([for k, a in aws_cloudwatch_metric_alarm.staff_deprovision_refused : a.metric_name == "staff.deprovision_refused" && a.dimensions["reason"] == k && length(a.dimensions) == 1 && a.statistic == "Sum" && a.threshold == 1 && a.comparison_operator == "GreaterThanOrEqualToThreshold" && a.period == 300 && a.evaluation_periods == 1 && a.datapoints_to_alarm == 1 && a.treat_missing_data == "notBreaching" && contains(a.alarm_actions, aws_sns_topic.this["pages"].arn)])
    error_message = "any staff.deprovision_refused with reason unknown_org or scim_unauthorized pages: config drift silently drops real removals"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.metric_name == "staff.drift_refused" && aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.dimensions["reason"] == "guard_half" && length(aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.dimensions) == 1 && aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.period == 3600 && aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.threshold == 1 && contains(aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.alarm_actions, aws_sns_topic.this["tickets"].arn) && length(aws_cloudwatch_metric_alarm.staff_drift_guard_ticket.alarm_actions) == 1
    error_message = "a guard_half refusal opens a ticket the first day"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.staff_drift_guard_standing.metric_name == "staff.drift_refused" && aws_cloudwatch_metric_alarm.staff_drift_guard_standing.dimensions["reason"] == "guard_half" && length(aws_cloudwatch_metric_alarm.staff_drift_guard_standing.dimensions) == 1 && aws_cloudwatch_metric_alarm.staff_drift_guard_standing.period == 86400 && aws_cloudwatch_metric_alarm.staff_drift_guard_standing.evaluation_periods == 2 && aws_cloudwatch_metric_alarm.staff_drift_guard_standing.datapoints_to_alarm == 2 && aws_cloudwatch_metric_alarm.staff_drift_guard_standing.treat_missing_data == "notBreaching" && contains(aws_cloudwatch_metric_alarm.staff_drift_guard_standing.alarm_actions, aws_sns_topic.this["pages"].arn)
    error_message = "a guard_half refusal in each of two consecutive 24-hour periods pages (trailing CloudWatch periods, not calendar days)"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.metric_name == "staff.drift_finish_abandoned" && try(length(aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.dimensions), 0) == 0 && aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.threshold == 1 && aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.comparison_operator == "GreaterThanOrEqualToThreshold" && aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.period == 300 && aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.treat_missing_data == "notBreaching" && contains(aws_cloudwatch_metric_alarm.staff_drift_finish_abandoned.alarm_actions, aws_sns_topic.this["pages"].arn)
    error_message = "any abandoned drift removal pages: it leaves a live session with no institution access"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.staff_deprovision_lag.metric_name == "staff.deprovision_lag_s" && try(length(aws_cloudwatch_metric_alarm.staff_deprovision_lag.dimensions), 0) == 0 && aws_cloudwatch_metric_alarm.staff_deprovision_lag.statistic == "Maximum" && aws_cloudwatch_metric_alarm.staff_deprovision_lag.threshold == 900 && aws_cloudwatch_metric_alarm.staff_deprovision_lag.comparison_operator == "GreaterThanThreshold" && contains(aws_cloudwatch_metric_alarm.staff_deprovision_lag.alarm_actions, aws_sns_topic.this["tickets"].arn) && length(aws_cloudwatch_metric_alarm.staff_deprovision_lag.alarm_actions) == 1
    error_message = "a removal later than the 15-minute promise is a ticket, not a page (the removal already happened when the metric is emitted)"
  }
}

run "dead_worker_pages" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.job_stale) == 45 && contains(keys(aws_cloudwatch_metric_alarm.workflow_failure), "refund-recon") && contains(keys(aws_cloudwatch_metric_alarm.workflow_failure), "projection-recon") && !contains(keys(aws_cloudwatch_metric_alarm.workflow_failure), "projection-backfill") && alltrue([for a in values(aws_cloudwatch_metric_alarm.job_stale) : a.treat_missing_data == "breaching" && a.metric_name == "job.age_s" && a.namespace == "Zuz"])
    error_message = "job.age_s is emitted only when a run finishes, so every job's alarm must treat missing data as breaching"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.job_stale["balance-proof"].period == 3600 && aws_cloudwatch_metric_alarm.job_stale["balance-proof"].evaluation_periods == 30 && aws_cloudwatch_metric_alarm.job_stale["load-sweep"].period == 300
    error_message = "daily jobs alarm over a 30 hour window, minute sweeps over five minutes"
  }
}

# T-2188 (TST-NOT-001, TST-NOT-002).
run "failed_notices_open_a_ticket_and_the_dashboard_shows_deliveries" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition     = aws_sns_topic.this["tickets"].arn != aws_sns_topic.this["pages"].arn && toset(aws_cloudwatch_metric_alarm.notice_failed.alarm_actions) == toset([aws_sns_topic.this["tickets"].arn]) && try(length(aws_cloudwatch_metric_alarm.notice_failed.ok_actions), 0) == 0
    error_message = "failed notices go to the tickets topic and to nothing else"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.notice_failed.namespace == "Zuz" && aws_cloudwatch_metric_alarm.notice_failed.metric_name == "notice.failed" && try(length(aws_cloudwatch_metric_alarm.notice_failed.dimensions), 0) == 0
    error_message = "the alarm reads the dimensionless notice.failed series, so it counts every template"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.notice_failed.statistic == "Sum" && aws_cloudwatch_metric_alarm.notice_failed.period == 900 && aws_cloudwatch_metric_alarm.notice_failed.threshold == 5 && aws_cloudwatch_metric_alarm.notice_failed.comparison_operator == "GreaterThanOrEqualToThreshold" && aws_cloudwatch_metric_alarm.notice_failed.evaluation_periods == 1 && aws_cloudwatch_metric_alarm.notice_failed.datapoints_to_alarm == 1
    error_message = "five or more failed notices in 15 minutes raise the alarm"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.notice_failed.treat_missing_data == "notBreaching"
    error_message = "no data is healthy: the metric is sent only for a failed notice"
  }

  assert {
    condition = anytrue([
      for w in jsondecode(aws_cloudwatch_dashboard.money_path.dashboard_body).widgets :
      jsonencode([for m in w.properties.metrics : [m[0], m[1], try(m[2].stat, "a dimension")]]) == jsonencode([for k in ["succeeded", "failed", "exhausted", "deferred"] : ["Zuz", "webhook.delivery_${k}", "Sum"]])
    ])
    error_message = "one widget shows the webhook deliveries that succeeded, failed, ended and waited, as sums with no dimension"
  }

  assert {
    condition = anytrue([
      for w in jsondecode(aws_cloudwatch_dashboard.money_path.dashboard_body).widgets :
      jsonencode([for m in w.properties.metrics : [m[0], m[1], try(m[2].stat, "a dimension")]]) == jsonencode([["Zuz", "notice.failed", "Sum"]])
    ])
    error_message = "one widget shows the failed notices, as a sum with no dimension"
  }

  assert {
    condition     = length(distinct([for w in jsondecode(aws_cloudwatch_dashboard.money_path.dashboard_body).widgets : "${w.x},${w.y}"])) == length(jsondecode(aws_cloudwatch_dashboard.money_path.dashboard_body).widgets)
    error_message = "no two widgets share a place on the dashboard"
  }
}

run "metrics_match_exactly" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition     = try(length(aws_cloudwatch_metric_alarm.jit_latency.dimensions), 0) == 0 && try(length(aws_cloudwatch_metric_alarm.jit_errors.dimensions), 0) == 0 && aws_cloudwatch_metric_alarm.jit_latency.extended_statistic == "p99"
    error_message = "jit.decision_ms and jit.error carry no dimensions"
  }

  assert {
    condition     = toset(keys(aws_cloudwatch_metric_alarm.webhook_lag["IL"].dimensions)) == toset(["market"]) && toset(keys(aws_cloudwatch_metric_alarm.transfer_stuck["pending_hold-il"].dimensions)) == toset(["state", "market"])
    error_message = "webhook.lag_s carries market; transfer.stuck carries state and market"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.transfer_stuck["pending_hold-il"].threshold > aws_cloudwatch_metric_alarm.transfer_stuck["pending-il"].threshold && aws_cloudwatch_metric_alarm.transfer_stuck["pending_hold-il"].threshold >= 259200
    error_message = "pending_hold holds last days (payout cool-off 24 hours, ACH 3 business days), so its threshold is at least 3 days and above the pending one"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.transfer_stuck) == 8 && length(aws_cloudwatch_metric_alarm.webhook_lag) == 2
    error_message = "one alarm per market and per non-terminal state"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.alb_5xx["jit-il"].dimensions["TargetGroup"] == "targetgroup/zuz-test-jit-il/fedcba9876543210" && aws_cloudwatch_metric_alarm.alb_5xx["jit-il"].dimensions["LoadBalancer"] == "app/zuz-test/0123456789abcdef"
    error_message = "ALB alarms use the ARN suffixes CloudWatch expects as dimensions"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.alb_5xx) == 2 && length(aws_cloudwatch_metric_alarm.alb_unhealthy) == 2 && length(aws_cloudwatch_metric_alarm.ecs_tasks) == 2
    error_message = "one 5xx, unhealthy-host and desired-versus-running alarm per service"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.cert_expiry["platform"].threshold == 14 && aws_cloudwatch_metric_alarm.cert_expiry["platform"].metric_name == "DaysToExpiry" && length(aws_cloudwatch_metric_alarm.rds_replica_lag) == 1
    error_message = "certificates alarm at 14 days to expiry; the replica has a lag alarm"
  }
}

run "paging_budget_and_backups" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  assert {
    condition     = aws_sns_topic_subscription.pager.protocol == "https" && aws_sns_topic_subscription.pager.endpoint == var.pager_endpoint
    error_message = "exactly one pager subscription, to the endpoint variable"
  }

  # T-1544: with endpoint_auto_confirms = true the provider waits for the endpoint to confirm and fails the apply after
  # confirmation_timeout_in_minutes (staging's first apply did, on a pager that does not confirm by itself). False: the subscription is
  # created pending and an operator (or the pager) confirms it.
  assert {
    condition     = aws_sns_topic_subscription.pager.endpoint_auto_confirms == false
    error_message = "T-1544: the pager subscription must not make the apply wait for a confirmation a human may have to give"
  }

  assert {
    condition     = toset(keys(aws_sns_topic.this)) == toset(["pages", "tickets"]) && alltrue([for t in values(aws_sns_topic.this) : t.kms_master_key_id != "alias/aws/sns" && t.kms_master_key_id != null && t.kms_master_key_id != ""])
    error_message = "both topics are encrypted with a CMK, never the AWS-managed alias/aws/sns key that CloudWatch cannot publish to"
  }

  assert {
    condition     = toset([for n in aws_budgets_budget.monthly.notification : n.threshold]) == toset([50, 80, 100]) && aws_budgets_budget.monthly.limit_amount == "1000"
    error_message = "budget notices at 50, 80 and 100 percent"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_event_rule.backup_failed.event_pattern, "aws.backup") && aws_cloudwatch_event_target.backup_failed.arn == aws_sns_topic.this["pages"].arn
    error_message = "a failed AWS Backup job reaches the page topic"
  }

  assert {
    condition     = length(output.dashboard_names) == 2
    error_message = "two dashboards: money path and infrastructure"
  }
}

run "no_replica_no_lag_alarm" {
  command = apply

  module {
    source = "./modules/alarms"
  }

  variables {
    db_replica_identifier = null
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.rds_replica_lag) == 0
    error_message = "an environment without a replica has no replica-lag alarm"
  }
}
