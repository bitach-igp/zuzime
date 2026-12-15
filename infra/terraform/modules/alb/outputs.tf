output "arn" {
  value = aws_lb.this.arn
}

output "dns_name" {
  value = aws_lb.this.dns_name
}

output "zone_id" {
  value = aws_lb.this.zone_id
}

output "security_group_id" {
  value = aws_security_group.this.id
}

output "https_listener_arn" {
  value = aws_lb_listener.https.arn
}

output "webhook_listener_arn" {
  value = var.webhook_listener == null ? null : aws_lb_listener.webhooks[0].arn
}

output "web_acl_arn" {
  value = aws_wafv2_web_acl.this.arn
}

output "security_group_ingress_rule_count" {
  description = "How many security-group-sourced HTTPS ingress rules the ALB has (T-0069)."
  value       = length(aws_vpc_security_group_ingress_rule.https_from_security_group)
}

output "vpc_cidr_ingress" {
  description = "Whether the ALB admits the whole VPC CIDR (internal ALB with no allowed security group)."
  value       = length(aws_vpc_security_group_ingress_rule.https_internal) > 0
}

output "waf_rule_names" {
  description = "The web ACL's rule names, sorted (T-1133: the env tests check which ALBs carry the SSO rate rules)."
  value       = sort([for r in aws_wafv2_web_acl.this.rule : r.name])
}

# T-1307: the certificates the HTTPS listeners serve, so a root test can check they are the regional certificate.
output "listener_certificate_arns" {
  value = concat([aws_lb_listener.https.certificate_arn], aws_lb_listener.webhooks[*].certificate_arn)
}

# T-1541: the TLS policies the HTTPS listeners negotiate, so a root test can check they are the TLS 1.3 + 1.2 restricted policy.
output "listener_ssl_policies" {
  value = concat([aws_lb_listener.https.ssl_policy], aws_lb_listener.webhooks[*].ssl_policy)
}

output "security_group_names" {
  description = "T-1544: the name of every security group this module creates. EC2 allows one group per name in a VPC, so a root's test checks that no two modules in it share one."
  value       = [aws_security_group.this.name]
}

# T-1500: how the load balancer treats the client's X-Forwarded-For header, so a root test can check it is `append` on the public ALB (T-1499's
# console reads the browser's address from the last entry, which only `append` guarantees the ALB wrote).
output "xff_header_processing_mode" {
  value = aws_lb.this.xff_header_processing_mode
}
