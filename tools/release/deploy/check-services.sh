#!/usr/bin/env bash
# Waits for every ECS service to be stable, then proves each one runs the release. Usage: check-services.sh <cluster>
# <ecs_service_names.json> (`terraform output -json ecs_service_names`). Env: TAG (named in messages), DIGESTS (the release record's
# images JSON, {"admin":"sha256:…","api":…,"console":…,"migrate":…,"worker":…}, T-0088). Optional env (T-1563), each a whole number of seconds
# (0, or 1 to 999999 without a leading zero; empty means the default): ROLLOUT_POLL_SECONDS (default 15; 0 is allowed, tests use it, and polls in
# a tight loop), ROLLOUT_TIMEOUT_SECONDS (default 900) and STEP_BUDGET_SECONDS (default 3300), described below; tests set them small.
# "Stable" is not enough: the deployment circuit breaker rolls a failed task set back, and a rolled-back service is stable again. So each
# service must also have exactly one deployment, COMPLETED, whose task definition runs only images of the form …/zuz/<repo>@sha256:<64 hex>
# with that digest equal to DIGESTS[<repo>]. The key is the REPOSITORY parsed from the image, never the service name: the jit service runs
# zuz/api@<DIGESTS.api>. An image on a tag, on another repository's digest, or on a repository not among the five keys is wrong.
# T-1563: with the circuit breaker on, ECS keeps the PRIMARY deployment IN_PROGRESS for a while after services-stable returns (it becomes
# COMPLETED once the deployment has been steady long enough), so reading rolloutState once races it (release run 49444327989). Each service's
# deployments are therefore polled every ROLLOUT_POLL_SECONDS until the PRIMARY one is COMPLETED and it is the only one, a FAILED or ROLLBACK_*
# rollout fails at once, and anything else still there when ROLLOUT_TIMEOUT_SECONDS is spent fails. IN_PROGRESS is never accepted. The timeout is
# one window for the whole check, not one per service: the rollouts run side by side. Every service is looked at least once however little
# time is left. The ROLLBACK_* test is defensive: ECS reports rolloutState COMPLETED, FAILED or IN_PROGRESS, and no ROLLBACK_* state has been seen.
# The step runs in one OIDC role session of 3600 s (max_session_duration of zuz-github-staging-deploy and zuz-deploy; configure-aws-credentials'
# default duration; the deploy profile is chained from it and cannot outlive it) that the workflow opens just before it. The sequential
# services-stable waits (up to 10 minutes each) come first, so the polling window ends at the EARLIER of the end of the waits plus
# ROLLOUT_TIMEOUT_SECONDS and the start of this script plus STEP_BUDGET_SECONDS (3300, 5 minutes inside the session). The budget also bounds each
# wait (`timeout` on the waiter, at least 1 s) and a polling cut short by it says so in its error.
set -euo pipefail
started=$SECONDS
if ! jq -e '(type == "object") and (keys == ["admin", "api", "console", "migrate", "worker"]) and all(.[]; type == "string" and length == 71 and test("^sha256:[0-9a-f]{64}$"))' <<<"${DIGESTS:-}" >/dev/null 2>&1; then
  echo "::error::DIGESTS must be the release record's images: exactly admin, api, console, migrate and worker, each sha256:<64 hex>."
  exit 1
fi
poll_seconds="${ROLLOUT_POLL_SECONDS:-15}"
timeout_seconds="${ROLLOUT_TIMEOUT_SECONDS:-900}"
budget_seconds="${STEP_BUDGET_SECONDS:-3300}"
# No leading zero (08 is octal in $(( ))) and at most six digits (no overflow).
if ! [[ "$poll_seconds" =~ ^(0|[1-9][0-9]{0,5})$ && "$timeout_seconds" =~ ^(0|[1-9][0-9]{0,5})$ && "$budget_seconds" =~ ^(0|[1-9][0-9]{0,5})$ ]]; then
  echo "::error::ROLLOUT_POLL_SECONDS, ROLLOUT_TIMEOUT_SECONDS and STEP_BUDGET_SECONDS must be whole numbers of seconds: 0, or 1 to 999999 with no leading zero."
  exit 1
fi
cluster="$1"
mapfile -t services < <(jq -r 'to_entries[] | .value' "$2")
if [ "${#services[@]}" -eq 0 ]; then
  echo "::error::terraform output ecs_service_names is empty."
  exit 1
fi
for service in "${services[@]}"; do
  echo "Waiting for ${service} to be stable."
  remaining=$((started + budget_seconds - SECONDS))
  if [ "$remaining" -lt 1 ]; then
    remaining=1
  fi
  wait_status=0
  timeout "$remaining" aws ecs wait services-stable --profile deploy --cluster "$cluster" --services "$service" || wait_status=$?
  if [ "$wait_status" -ne 0 ]; then
    if [ "$wait_status" -eq 124 ]; then
      echo "::error::${service}: not stable within the ${budget_seconds}s budget of this step (it has to end inside the 3600 s role session)."
    fi
    exit "$wait_status"
  fi
done
failed=0
poll_started=$SECONDS
deadline=$((poll_started + timeout_seconds))
budget_deadline=$((started + budget_seconds))
budget_cut=0
if [ "$budget_deadline" -lt "$deadline" ]; then
  deadline=$budget_deadline
  budget_cut=1
fi
for service in "${services[@]}"; do
  polls=0
  out_of_time=0
  while :; do
    described="$(aws ecs describe-services --profile deploy --cluster "$cluster" --services "$service" --output json)"
    polls=$((polls + 1))
    primary="$(jq -c '[.services[0].deployments[]? | select(.status == "PRIMARY")][0]' <<<"$described")"
    count="$(jq '.services[0].deployments | length' <<<"$described")"
    state="$(jq -r '.rolloutState // "none"' <<<"$primary")"
    if [ "$state" = "COMPLETED" ] && [ "$count" = "1" ]; then
      break
    fi
    if [ "$state" = "FAILED" ] || [[ "$state" == ROLLBACK_* ]]; then
      break
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      out_of_time=1
      break
    fi
    echo "${service}: ${count} deployment(s), rollout ${state}; checking again in ${poll_seconds}s."
    sleep "$poll_seconds"
  done
  definition_arn="$(jq -r '.taskDefinition // empty' <<<"$primary")"
  wrong=0
  images=()
  if [ -z "$definition_arn" ]; then
    wrong=1
  else
    definition="$(aws ecs describe-task-definition --profile deploy --task-definition "$definition_arn" --output json)"
    mapfile -t images < <(jq -r '.taskDefinition.containerDefinitions[].image' <<<"$definition")
    if [ "${#images[@]}" -eq 0 ]; then
      wrong=1
    fi
    for image in "${images[@]}"; do
      if [[ "$image" =~ /zuz/([a-z]+)@(sha256:[0-9a-f]{64})$ ]]; then
        want="$(jq -r --arg repo "${BASH_REMATCH[1]}" 'if has($repo) then .[$repo] else "" end' <<<"$DIGESTS")"
        if [ -z "$want" ] || [ "${BASH_REMATCH[2]}" != "$want" ]; then
          wrong=1
        fi
      else
        wrong=1
      fi
    done
  fi
  if [ "$count" != "1" ] || [ "$state" != "COMPLETED" ] || [ "$wrong" -ne 0 ]; then
    window="of ${timeout_seconds}s"
    if [ "$budget_cut" -eq 1 ] && [ "$out_of_time" -eq 1 ]; then
      window="cut short by the ${budget_seconds}s budget of this step, which has to end inside the 3600 s role session; the ${timeout_seconds}s window was not spent"
    fi
    echo "::error::${service}: ${count} deployment(s), rollout ${state} (last observed, ${polls} poll(s) over $((SECONDS - poll_started))s ${window}), images ${images[*]:-none}; wanted one COMPLETED deployment on the digests of ${TAG} (the circuit breaker may have rolled it back)."
    failed=1
  else
    echo "${service}: stable on ${TAG} (by digest)."
  fi
done
if [ "$failed" -ne 0 ]; then
  exit 1
fi
