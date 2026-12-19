# Prod access: creating the role Terraform signs in with (T-1311)

This page is a copy-paste guide. You do it once, by hand, from your own computer. Nothing here is done by a pipeline.

## The words used on this page

- **AWS account.** A separate box in AWS with its own users, bills and resources. ZuZ has three: **club-shared** (the
  management account: it owns the AWS Organization and holds shared things such as the container registry), **staging** (a
  test copy of the app) and **prod** (the real one, which joined the Organization by invitation).
- **Role.** A set of permissions that a person or program can "put on" for a while, instead of having their own password in that account.
  Putting one on is called *assuming* it.
- **`OrganizationAccountAccessRole`.** The usual name of the administrator role that lets club-shared in. AWS creates it
  by itself only in accounts the Organization creates. Prod joined by invitation, so it probably has none, and this page creates it.
- **Terraform.** A program that reads text files in this repository (`infra/terraform/...`) and makes AWS match them. You type
  `terraform plan` (show me what you would do) and then `terraform apply` (do it).
- **`envs/...` folders ("roots").** Each folder under `infra/terraform/envs/` is one set of files Terraform applies on its own.
  `envs/shared` describes club-shared (the Organization, container registry, CI roles); `envs/prod` describes the real app in prod;
  **`envs/prod-access`** (this page) only creates the one role that lets `envs/prod` be applied in the first place.
- **Identity Center / SSO.** AWS's single sign-on. It is how you sign in to club-shared, with multi-factor authentication (MFA). A
  **permission set** is the named set of permissions your sign-in gets (for example `ZuzAdmin`).
- **Profile.** A named bundle of AWS sign-in settings kept on your computer, so a command can say "use this one".
- **State file (`terraform.tfstate`).** Terraform's notebook of what it created. Lose it and Terraform forgets the role exists.

## Where this sits in your order

1. Prod accepted the Organization's invitation, and `envs/shared` was applied again afterwards (`docs/setup/release.md`, step 3).
2. **This page: `envs/prod-access`.**
3. Only then the first apply of `envs/prod` (`infra/terraform/README.md`, step 4), which signs in as this role.

**Why it must come before the safety rule (the SCP).** The SCP is a rule on the whole account that refuses some actions. Once it
binds prod (`attach_region_scp_to_prod`, which stays false until T-1316's audit), only this role may change itself. So:

- the **first** apply, now, uses your own local administrator sign-in in prod, and nothing refuses it;
- every **later** apply of `envs/prod-access`, after the SCP binds prod, must be done **as this role** (assumed from club-shared; see
  "Later changes"), never with local credentials.

## What you need before starting

- The prod account id and the club-shared account id (12 digits each; the console shows an account id under your name, top right).
- A way to sign in to prod as its own administrator (its **root user** or an IAM administrator user), and to create an access key.
- A way to sign in to club-shared through Identity Center (your usual sign-in), and the name of your permission set (below).

## 1. Look around in the console

1. Open the AWS sign-in page and choose **Root user** (or **IAM user**), then enter prod's account id or root e-mail and password. Finish MFA.
2. Top right, click your name: the account id shown must be **prod's**. If it is not, sign out and start again.
3. Find your Identity Center permission-set name: sign in to club-shared the way you normally do, open the **AWS access portal**, and
   look at the role name next to club-shared (for example `ZuzAdmin`). Write it down: it is `admin_permission_set_names` below. If the
   name contains an underscore (`_`), stop and ask: the trust cannot use it.

## 2. Install the tools (once)

You need Terraform (1.7 or newer), the AWS command-line tool (`aws`) and `jq`. Check what you have:

```sh
terraform version
aws --version
jq --version
```

Each prints a version number. A "command not found" means install it:

- macOS (with Homebrew): `brew tap hashicorp/tap && brew install hashicorp/tap/terraform awscli jq`
- Windows: use WSL (Ubuntu) and follow the Linux line, or `winget install Hashicorp.Terraform Amazon.AWSCLI jqlang.jq`
- Linux: Terraform from developer.hashicorp.com/terraform/install, AWS CLI from docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html, `jq` from your package manager.

Then get the repository (once) and go to this root:

```sh
git clone https://github.com/bitach-igp/zuzime.git
cd zuzime/infra/terraform/envs/prod-access
```

## 3. Give your computer a prod sign-in (the "local admin" profile)

1. In the prod console: your name (top right) -> **Security credentials** -> **Access keys** -> **Create access key** (CLI use). Copy both
   values. For a root user AWS warns against keys: that is why you delete this key in step 8.
2. In your terminal:

   ```sh
   aws configure --profile zuz-prod-admin
   ```

   It asks four questions: **AWS Access Key ID** (paste), **AWS Secret Access Key** (paste), **Default region name** (`eu-west-1`),
   **Default output format** (press Enter).
3. Check it is prod:

   ```sh
   export AWS_PROFILE=zuz-prod-admin
   aws sts get-caller-identity
   ```

   It prints `Account`: that must be **prod's** id. If not, stop.

## Step 0: check whether the role already exists

An account that was once in another Organization may already hold a role with this name. Check:

```sh
aws iam get-role --role-name OrganizationAccountAccessRole
```

- **`NoSuchEntity`** ("cannot be found"): the normal case. Go on to step 4 and apply.
- **A block of JSON** (the role exists): do the import below *before* step 4's apply. Terraform will then **replace the role's trust
  policy, `max_session_duration` and description** with this root's values. Its other attached and inline policies **stay** (this root
  declares only its own `AdministratorAccess` attachment). List them and note them down:

  ```sh
  aws iam list-attached-role-policies --role-name OrganizationAccountAccessRole
  aws iam list-role-policies --role-name OrganizationAccountAccessRole
  ```

  The import itself (it needs step 4's `init` and `VARS` first) is in step 4. After it, the plan in step 5 may change only the role's
  trust policy, session length, description and tags; the check there stops on anything else (for example a permissions boundary the
  old role had, which this root would remove).

## 4. Set the values and start Terraform

Fill the four values and paste the block. The `VARS` list is reused by every command (it is just a saved list of `-var` options):

```sh
export AWS_PROFILE=zuz-prod-admin
VARS=(
  -var prod_account_id=<prod account id>
  -var shared_account_id=<club-shared account id>
  -var 'admin_permission_set_names=["<your permission set name>"]'
)
terraform init
```

`terraform init` downloads the AWS plug-in and prepares the folder. Success looks like **"Terraform has been successfully initialized!"**.
Terraform keeps its notebook in a file `terraform.tfstate` here, on your computer, on purpose: prod's sign-in must not write club-shared's
shared state bucket, and club-shared's roles must not be needed to create the way in.

**Only if step 0 found an existing role**, import it now (a one-time command; not an `import` block, because Terraform allows those
only in a root module and this root's tests load it as a module). Paste it as one block; it stops by itself if the role is not in state
afterwards:

```sh
(
  terraform import "${VARS[@]}" aws_iam_role.access OrganizationAccountAccessRole || exit 1
  terraform state show aws_iam_role.access >/dev/null || { echo "role not in state: stop"; exit 1; }
)
```

Success: "Import successful!". If the role did not exist, skip this.

## 5. Plan, check, apply

```sh
(
  terraform plan -out prod-access.tfplan "${VARS[@]}" || exit 1
  terraform show -json prod-access.tfplan | jq -e '
    def allowed: ["assume_role_policy","max_session_duration","description","tags","tags_all"];
    [.resource_changes[] | select(.address=="aws_iam_role.access")] as $r
    | ($r | length) == 1 and ($r[0].change | (.actions == ["create"]) or (.actions == ["no-op"])
        or (.actions == ["update"] and ((.before | del(.[allowed[]])) as $b | (.after | del(.[allowed[]])) as $a | ($a | keys) | all(. as $k | $b[$k] == $a[$k]))))' >/dev/null || { echo "unexpected plan for the role: stop"; exit 1; }
  terraform show -json prod-access.tfplan | jq -e '[.resource_changes[] | select(.change.actions | index("delete"))] | length == 0' >/dev/null || { echo "plan would delete something: stop"; exit 1; }
)
```

What you see: a list of resources with `+` (to create). For a fresh account the last line reads **"Plan: 6 to add, 0 to change, 0 to destroy."**:
the role, its `AdministratorAccess` attachment, and four small checks (`terraform_data`) that stop the plan if an account id or a
permission-set name is wrong. After an import (step 0) the role is shown as `~` (update: trust, session length, description, tags)
instead of `+`, so the plan reads "Plan: 5 to add, 1 to change, 0 to destroy." (the attachment and the four checks are new). On a later
run with nothing to change it reads "No changes." and the check passes. The two `jq` commands are the mechanical checks: they print
nothing when they pass. They stop (the word "stop" is printed and the block ends) if the role is anything but a create, a no-change or
an update of only those listed fields (so a permissions boundary the old role had, which this root would remove, stops you), or if
anything would be deleted. If one stops you, do not apply; read the plan or ask. Read the role's trust once with your own eyes: it must
name `...:root` of **club-shared**, with an `ArnLike` condition on your permission set and a session name `prod-access-*`.

Now apply **that saved plan** (never a fresh `terraform apply`):

```sh
terraform apply prod-access.tfplan
```

Success: **"Apply complete! Resources: 6 added, 0 changed, 0 destroyed."** (after an import: "5 added, 1 changed, 0 destroyed") followed by `access_role_arn`, `access_role_name` and
`session_name_pattern`. Confirm from the command line:

```sh
aws iam get-role --role-name OrganizationAccountAccessRole --query 'Role.[RoleName,MaxSessionDuration]'
```

It prints `OrganizationAccountAccessRole` and `3600`.

## 6. Rehearse: can club-shared really use it?

Sign in to club-shared with your usual Identity Center sign-in (`aws sso login --profile <your club-shared profile>`), then, with that
profile (not the prod key), assume the new role. The session name **must** start with `prod-access-`:

```sh
unset AWS_PROFILE
aws sts assume-role --profile <your club-shared profile> \
  --role-arn arn:aws:iam::<prod account id>:role/OrganizationAccountAccessRole \
  --role-session-name prod-access-rehearsal --duration-seconds 900 \
  --query 'AssumedRoleUser.Arn'
```

Success prints an ARN ending in `assumed-role/OrganizationAccountAccessRole/prod-access-rehearsal`. An **AccessDenied** means the trust
does not match your sign-in: re-check the permission-set name (step 1), the session name, and that you used the club-shared profile.

## 7. Keep the state file

Copy `terraform.tfstate` (and `prod-access.tfplan` is not needed) from `infra/terraform/envs/prod-access/` into the team password
manager as a secure note or attachment. It has no passwords, but without it Terraform cannot manage the role again (it would try to
create it, and fail because it exists; step 0's import fixes that).

## 8. Clean up the local key

Delete the access key you made in step 3 (console -> Security credentials -> the key -> **Deactivate**, then **Delete**), and remove the
profile: `aws configure --profile zuz-prod-admin` can be left empty, or delete its lines from `~/.aws/credentials`. From here on, you
get into prod through the role.

Next: the first `envs/prod` apply (`infra/terraform/README.md`, step 4) with `-var assume_role_name=OrganizationAccountAccessRole`.

## Later changes to this root (after the SCP binds prod)

Add this to `~/.aws/config`, naming your own club-shared profile:

```ini
[profile zuz-prod-access]
role_arn = arn:aws:iam::<prod account id>:role/OrganizationAccountAccessRole
source_profile = <your club-shared profile>
role_session_name = prod-access-terraform
region = eu-west-1
sts_regional_endpoints = regional
```

The last two lines keep the call on the regional STS endpoint (the same region as the fast-path rule). They are no longer needed for the alarm to see
the call: the organization trail's alarms in club-shared (T-1380) see `AssumeRole` of `OrganizationAccountAccessRole` from any region and the global
endpoint, up to about 15 minutes later (while the alarm stays in ALARM, a second assume in the same period gives no new page). A call in eu-west-1 may page twice (the EventBridge rule and the shared alarm): expected. After the first `envs/prod` and
`envs/shared` applies, **check it pages**: run one assume through this profile (`aws sts get-caller-identity --profile zuz-prod-access`, after
`aws sso login`) and confirm the page arrives (an alert naming `OrganizationAccountAccessRole`, within about 15 minutes). If nothing arrives: confirm that the `zuz-shared-pages` subscription is confirmed, and look in the console (CloudTrail -> Event history,
event name `AssumeRole`) for the call. Treat a silent alarm as broken: tell the engineer on call before relying on it.

Then `export AWS_PROFILE=zuz-prod-access` (after `aws sso login`) and run the plan/apply of step 5 again. Sessions last at most one hour.
Keep `terraform.tfstate` in the folder you ran it from (copy it back from the password manager first, and save it again afterwards).

## What the trust allows, in plain terms

- Who: sign-ins to **club-shared**, through Identity Center, on the permission sets in `admin_permission_set_names` (or the patterns in
  `admin_role_arns`). The pattern is `...:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_<set>_????????????????`, matched on the sign-in's role
  name, not its ARN id, because Identity Center gives the role a new suffix whenever the permission set is re-provisioned. The leading `*`
  also covers the region part, so a session with no region still matches (a pattern with `/*/` would not), and the 16 `?` are exactly
  the length of the id, so a permission set named `<set>_X` does not match `<set>`.
- How: only a session named `prod-access-...` (an audit aid you choose, not proof of identity).
- How long: one hour at most.
- No MFA condition in the trust: Identity Center sessions never carry the `aws:MultiFactorAuthPresent` flag. Identity Center
  must itself require MFA (its settings; the same precondition as for break-glass, `docs/setup/prod-pipeline.md`).
- Nothing in prod itself can assume it: a role ARN inside prod in `admin_role_arns` is refused at plan time.
- It pages: an EventBridge rule in `envs/prod` (applied with `envs/prod`; `zuz-deploy` may not change it) sends an alert to the alarms module's pages topic when this role is assumed in the prod region; an alarm in `envs/shared` on the organization trail covers every other region and the global endpoint (T-1380), so a call in the prod region may page twice. Until `envs/prod` is applied there is no alert. Applying this root as the role pages too: expected. Confirm it with the check in "Later changes".

## The alternative: create the same role by hand

If you prefer not to use Terraform for this, in the prod console (IAM -> Roles -> Create role -> Custom trust policy), create:

- **Name:** `OrganizationAccountAccessRole` (exactly).
- **Trust policy:** principal `arn:aws:iam::<club-shared id>:root`, action `sts:AssumeRole`, condition `ArnLike` on `aws:PrincipalArn` with
  `arn:aws:iam::<club-shared id>:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_<your permission set>_????????????????`, and condition
  `StringLike` on `sts:RoleSessionName` with `prod-access-*`.
- **Permissions:** the AWS managed policy `AdministratorAccess`.
- **Maximum session duration:** 1 hour.

Do the rehearsal (step 6). If you later want this root to manage it, follow step 0 (the import).
