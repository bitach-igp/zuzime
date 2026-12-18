Task: T-1534 · Branch: claude/handoff-1534 · Needs: other (the owner in person: a targeted `envs/shared` apply in club-shared)
Why: agents never plan or apply against AWS, and `infra/preview/README.md` ("Owner step for T-1534") makes this a person's step. The cloud has no AWS access.

**Desktop checker: do not run these steps.** Write `## Blocked` with "owner-only AWS apply, left for Zvi" and tell Zvi; Zvi runs them and adds the `## Result`.

Do steps 1 to 7 in one sitting. Step 7 must follow step 6 straight away: after T-1534 no standing image goes to `zuz-preview`, whose new rule expires every tagged image 14 days after it was pushed. Any standing image there already older than 14 days becomes eligible for expiry as soon as the apply lands, and the next task restart (a deploy, a scale event, a host replacement) would then fail to pull it. Step 7 moves the standing services onto a kept image.

Steps 1 to 6 and 8: AWS CloudShell (bash) in club-shared with your admin session, as for T-1531 (`docs/setup/release.md` 5a), using the same `~/shared.tfvars` and `~/shared-mail.tfvars.json`. Step 7: on the PC, where `gh` is signed in (CloudShell has no `gh`).

1. `cd ~/zuzime 2>/dev/null || { git clone https://github.com/bitach-igp/zuzime.git ~/zuzime && cd ~/zuzime; }; git switch main && git pull --ff-only && cd infra/terraform/envs/shared && terraform init -backend-config=backend.hcl`
2. Pre-flight: `aws iam get-role --role-name zuz-github-preview-app --query Role.RoleName --output text`. It must print `zuz-github-preview-app`. If it fails with `NoSuchEntity`, T-1482 is not applied yet: **stop here** and report it (T-1482 has its own roll-out order, which this request does not cover).
3. `terraform plan -target=module.ecr -target=module.oidc -var-file=$HOME/shared.tfvars -var-file=$HOME/shared-mail.tfvars.json -out=t1534.tfplan`
4. `terraform show -json t1534.tfplan | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions|join("+")) \(.address)"' | sort`
5. Compare with the expected output (one line each; order may differ):
   ```
   read module.oidc.data.aws_iam_policy_document.preview_app
   create module.ecr.aws_ecr_lifecycle_policy.standing["admin"]
   create module.ecr.aws_ecr_lifecycle_policy.standing["api"]
   create module.ecr.aws_ecr_lifecycle_policy.standing["worker"]
   create module.ecr.aws_ecr_repository.standing["admin"]
   create module.ecr.aws_ecr_repository.standing["api"]
   create module.ecr.aws_ecr_repository.standing["worker"]
   create module.ecr.aws_ecr_repository_policy.standing["admin"]
   create module.ecr.aws_ecr_repository_policy.standing["api"]
   create module.ecr.aws_ecr_repository_policy.standing["worker"]
   update module.ecr.aws_ecr_lifecycle_policy.preview["admin"]
   update module.ecr.aws_ecr_lifecycle_policy.preview["api"]
   update module.ecr.aws_ecr_lifecycle_policy.preview["worker"]
   update module.ecr.aws_ecr_repository_policy.preview["admin"]
   update module.ecr.aws_ecr_repository_policy.preview["api"]
   update module.ecr.aws_ecr_repository_policy.preview["worker"]
   update module.oidc.aws_iam_role_policy.preview_app
   ```
   If T-1531's own apply (5a) is still pending, the output also has its six `update module.oidc.aws_iam_role.<ci|release|handoff|staging_deploy|plan|preview_app>` trust-policy lines; those are expected. The one `read` line is expected: that policy document names the new repositories' ARNs, which exist only after the apply. Any other line, any `delete`, `delete+create` or other `read`, or a missing line: **stop and report the output instead of applying.** In particular none of these may appear: `module.ecr_replica`, any `module.kms_ecr*`, the hosted zone, the organization or its accounts, or `aws_iam_openid_connect_provider.github`.
   If `~/shared.tfvars` sets `preview_ecr_repositories`, the `["..."]` keys follow that list instead of api, worker and admin.
6. `terraform apply t1534.tfplan` (the saved plan, never a fresh one).
7. (PC, PowerShell 7 `pwsh` or bash; not Windows PowerShell 5.1, which has no `&&`) `gh workflow run preview-app.yml --repo bitach-igp/zuzime --ref main && sleep 15 && gh run watch --repo bitach-igp/zuzime --exit-status "$(gh run list --repo bitach-igp/zuzime --workflow preview-app.yml --event workflow_dispatch --branch main --limit 1 --json databaseId --jq '.[0].databaseId')"`
8. `aws ecr describe-images --region us-east-1 --repository-name zuz-preview-standing/api --query 'imageDetails[].imageTags' --output text`

Expected: step 4 prints exactly the lines in step 5 (plus T-1531's, if pending); step 6 ends with "Apply complete! Resources: 9 added, 7 changed, 0 destroyed." (more changed if T-1531's lines were there); step 7's run is for the commit `main` is on (check the run URL; if it shows an older run, GitHub had not registered the new one yet, so watch the newest `workflow_dispatch` run instead) and ends green (the describe check, both pushes and the standing deploy); step 8 lists a `standing-<sha>` tag for the commit `main` is on.

Report back: step 2's output; step 4's output; the last lines of step 6; the run URL and outcome from step 7; step 8's output. **If step 7 fails, report it at once:** the standing services are still on the image that is now expiring. A failure at "describe" means the apply did not take (the check fails closed).

## Blocked
Owner-only AWS apply, left for Zvi. The desktop checker does not run terraform apply or touch AWS (hard limit), and the request itself says not to run these steps. Nothing was executed. Zvi runs steps 1 to 8 (step 7 straight after step 6) and adds the `## Result`.
Date: 2026-12-14

## Result
PASSED, confirmed by a plan on 2026-12-18 (the original step outputs were not kept). The apply and the standing deploy ran on 2026-12-14 to 2026-12-15: on 2026-12-18 the standing repository for the api held five `standing-<sha>` images pushed on 2026-12-15, and a targeted plan of `module.ecr` and `module.oidc` in the shared account (steps 1 to 5 of this request, run from a fresh clone of `main`, with nothing applied) answered "No changes. Your infrastructure matches the configuration." Steps 6 to 8 need no re-run. The plan file and the temporary clone were removed afterwards.
Date: 2026-12-18
