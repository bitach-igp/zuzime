#!/usr/bin/env bash
# Create, migrate or drop a preview database on the staging RDS instance by running a staging Fargate task
# (the "db-tool", psql with the RDS-managed master secret, or the "migrate" task) inside the VPC.
#
# Usage: preview-db.sh create|drop|migrate
# Env:   PREVIEW_DB_NAME PREVIEW_CLUSTER PREVIEW_TASK_DEF PREVIEW_SUBNETS (csv)
#        PREVIEW_SECURITY_GROUP PREVIEW_REGION PREVIEW_ROLE_ARN (club-staging deploy role)
#        create and drop: the db-tool task definition and its group.
#        migrate (T-1556): staging's migrate task definition family (zuz-staging-migrate, db/prepare.mjs on the release's zuz/migrate
#        image) and its group. The task's default database is staging's REAL one, so the only change a run makes to it is the container
#        environment override PGDATABASE=<PREVIEW_DB_NAME>, and the script refuses (before any AWS call) every name but preview_app and
#        preview_<digits>, a family that does not end in -migrate, and a response in which ECS did not echo that override.
#
# The caller's ambient credentials are the CI role in club-shared; the script assumes the
# staging deploy role itself because Terraform's provider-level assume_role does not apply to
# local-exec provisioners. Nothing here prints secrets: the task reads them from Secrets Manager.
set -euo pipefail

action="${1:?create|drop|migrate}"
: "${PREVIEW_DB_NAME:?}" "${PREVIEW_CLUSTER:?}" "${PREVIEW_TASK_DEF:?}" "${PREVIEW_SUBNETS:?}"
: "${PREVIEW_SECURITY_GROUP:?}" "${PREVIEW_REGION:?}" "${PREVIEW_ROLE_ARN:?}"

if ! [[ "$PREVIEW_DB_NAME" =~ ^preview_([0-9]+|app)$ ]]; then
  echo "refusing database name '$PREVIEW_DB_NAME' (expected preview_<pr> or preview_app)" >&2
  exit 2
fi

# T-1481: the standing database is never dropped by this script; a person does it.
if [[ "$action" == "drop" && "$PREVIEW_DB_NAME" == "preview_app" ]]; then
  echo "refusing to drop the standing database preview_app" >&2
  exit 2
fi

case "$action" in
  create)
    # Idempotent: a re-run after a failed apply finds the database and does nothing.
    sql="GRANT club_app TO CURRENT_USER;
SELECT format('CREATE DATABASE %I OWNER club_app', '${PREVIEW_DB_NAME}')
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '${PREVIEW_DB_NAME}')\\gexec"
    ;;
  drop)
    sql="DROP DATABASE IF EXISTS \"${PREVIEW_DB_NAME}\" WITH (FORCE);"
    ;;
  migrate)
    # T-1556: no SQL; the task's own command (node db/prepare.mjs) runs, against the database the environment override names.
    if ! [[ "$PREVIEW_TASK_DEF" =~ ^[a-z0-9-]+-migrate(:[0-9]+)?$ ]]; then
      echo "refusing task definition '$PREVIEW_TASK_DEF' for migrate (expected a family ending in -migrate)" >&2
      exit 2
    fi
    ;;
  *)
    echo "unknown action '$action'" >&2
    exit 2
    ;;
esac

creds="$(aws sts assume-role --role-arn "$PREVIEW_ROLE_ARN" --role-session-name "preview-db-${PREVIEW_DB_NAME}" \
  --duration-seconds 900 --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text)"
read -r AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN <<<"$creds"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION="$PREVIEW_REGION"

subnets_json="$(printf '%s' "$PREVIEW_SUBNETS" | jq -R 'split(",")')"
if [[ "$action" == "migrate" ]]; then
  container="migrate"
  overrides="$(jq -cn --arg db "$PREVIEW_DB_NAME" \
    '{containerOverrides: [{name: "migrate", environment: [{name: "PGDATABASE", value: $db}]}]}')"
else
  container="psql"
  overrides="$(jq -cn --arg sql "$sql" \
    '{containerOverrides: [{name: "psql", command: ["sh", "-c", ("printf %s \"$1\" | psql -v ON_ERROR_STOP=1 -q"), "sh", $sql]}]}')"
fi
network="$(jq -cn --argjson subnets "$subnets_json" --arg sg "$PREVIEW_SECURITY_GROUP" \
  '{awsvpcConfiguration: {subnets: $subnets, securityGroups: [$sg], assignPublicIp: "DISABLED"}}')"

started="$(aws ecs run-task --cluster "$PREVIEW_CLUSTER" --task-definition "$PREVIEW_TASK_DEF" \
  --launch-type FARGATE --platform-version 1.4.0 --count 1 \
  --network-configuration "$network" --overrides "$overrides" \
  --started-by "preview-${action}" --output json)"
task_arn="$(jq -r '.tasks[0].taskArn // empty' <<<"$started")"
if [[ -z "$task_arn" ]]; then
  echo "ecs run-task started no task: $(jq -c '.failures' <<<"$started")" >&2
  exit 1
fi

# The migrate task holds the master credentials and defaults to staging's real database: if ECS did not apply the override, stop it.
if [[ "$action" == "migrate" ]]; then
  applied="$(jq -r --arg c "$container" '[.tasks[0].overrides.containerOverrides[]? | select(.name == $c) | .environment[]? | select(.name == "PGDATABASE") | .value][0] // empty' <<<"$started")"
  if [[ "$applied" != "$PREVIEW_DB_NAME" ]]; then
    aws ecs stop-task --cluster "$PREVIEW_CLUSTER" --task "$task_arn" --reason "preview-migrate: PGDATABASE override not applied" >/dev/null || true
    echo "migrate task $task_arn did not report PGDATABASE=$PREVIEW_DB_NAME (got '${applied}'); stopped it" >&2
    exit 1
  fi
fi

echo "$container task $task_arn: $action $PREVIEW_DB_NAME"
# A wait that gives up leaves the task running: stop it, so a re-run never starts a second one beside it.
if ! aws ecs wait tasks-stopped --cluster "$PREVIEW_CLUSTER" --tasks "$task_arn"; then
  aws ecs stop-task --cluster "$PREVIEW_CLUSTER" --task "$task_arn" --reason "preview-${action}: gave up waiting" >/dev/null || true
  echo "$container task $task_arn did not stop in time; stopped it" >&2
  exit 1
fi

exit_code="$(aws ecs describe-tasks --cluster "$PREVIEW_CLUSTER" --tasks "$task_arn" \
  --query 'tasks[0].containers[0].exitCode' --output text)"
if [[ "$exit_code" != "0" ]]; then
  reason="$(aws ecs describe-tasks --cluster "$PREVIEW_CLUSTER" --tasks "$task_arn" \
    --query 'tasks[0].[stoppedReason, containers[0].reason]' --output text)"
  echo "$container task failed (exit $exit_code): $reason" >&2
  exit 1
fi
echo "$action $PREVIEW_DB_NAME: done"
