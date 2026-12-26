# RUN-05 Webhook backlog
Owner: on-call engineer · Severity: SEV2 · Last tested: never
Alert: `webhook_lag` (newest unprocessed `ops.inbound_event` older than 5 minutes)
Related: REQ-LED-003, REQ-NOT-002; every port that sends webhooks (`/hooks/{provider}`)

## First five minutes
1. Is ingress healthy? Check 5xx on `/hooks/*` and `/webhooks/*` in the API panel. A 5xx means the provider is retrying and we are not storing; a 2xx with lag means we store but do not process.
2. Check worker health: the consumer that drains `ops.inbound_event` is in `apps/worker`; a crashed worker is the usual cause. Restart it; scale the worker service's desired count if the queue is large.
3. Nothing to flip: a backlog is safe. Events are stored first and processed by `(provider, event id)`, so a late event is still an exact event (REQ-LED-003).
4. Tell `#incidents` with the lag and the provider.

## Resolution path
- Replay: unprocessed rows in `ops.inbound_event` are reprocessed by the worker once it is back; for a row the worker refuses, the admin replay path re-runs its verifier and processor with the same event id, so a duplicate is a no-op.
- Verify dedupe after a replay: one journal per event id (`ledger.journal.idempotency_key`), one transfer transition per event.
- If a provider's signature verification is what failed (a rotated secret), rotate ours in the secrets manager and replay; the stored body is intact for forensics.
- A lag that grows without a worker crash can mean a workflow body is looping: find the looping transfer by its idempotency key and read its row in `ops.transfer`; the sweep picks it up by its key.

## Outbound: the deliveries widget
The money path dashboard shows "Webhook deliveries": sums over 5 minutes of what the worker's `outbox-publish` job did. It has no alarm. Look first at:

- `webhook.delivery_succeeded`: the endpoint took it. No line at all means nothing was due, or `webhooks.outbound` is off; with
  the flag on and events being made, check the `outbox-publish` job.
- `webhook.delivery_failed`: a try the endpoint did not take; it is sent again by itself. Look at which endpoints: one is its owner's to repair,
  many at once point to our side (the worker's way out to the internet).
- `webhook.delivery_exhausted`: ended, and not sent again. Read the attempts of the message, have the endpoint's owner repair it, then replay it.
- `webhook.delivery_deferred`: waiting, because the signing secret could not be read. See the next section.

## Outbound: deliveries are deferred
`webhook.delivery_deferred` (and `deferred` on the `outbox-publish` line) counts outbound deliveries handed back because the endpoint's signing
secret could not be read. No request was made: each keeps its place on the retry ladder and is due again after 1, 5, 30 and then every 120
minutes. One whose secret still cannot be read 72 hours after its message was made ends as `exhausted`; a staff replay sends it again.

- One count now and then can be a single slow or refused read. A count that rises run after run means the secret store does not answer the worker: check its status, and
  the worker role's permission to read the webhook secrets.
- A small count that keeps coming back while other deliveries go out means one endpoint's stored secret cannot be read.
- A staff replay answers 503 meanwhile and records nothing: repeat it once deferrals stop.
- When reads work again the deferred deliveries go out by themselves at their next try, up to 120 minutes later, at most 20 a run. Replay only
  those that ended as `exhausted`.

## Notices that failed
Alert: `Notices failed (ticket)` (`notice.failed`, 5 or more in 15 minutes over all templates; alarm `<env>-notice-failed`, tickets topic, no page).
The dashboard shows the same count in "Failed notices". It counts tries, so one notice can count more than once. No data is the healthy state.

1. Look first at the worker's `notice_released` log lines with `outcome` `failed` or `dropped`: each has the notice id and the `template`. One
   template points to that notice; many templates point to the `notify` provider (RUN-01).
2. A `failed` notice stays queued and is tried again by itself, up to 8 tries with a longer wait after each. Nothing to replay: when the
   provider answers again, the queue goes out.
3. A `dropped` notice is not sent again. One the member turned off also ends as `dropped`, and is not in the count. Give the ticket the count and the templates; copy no member data into it.

## Crowded: events we missed
The facts about the sender here are stated by the vendor 2026-12-22, not yet observed.

The sender retries timeouts, 429 and most 5xx answers for about two days, and does not retry 403 or 404. It expects a 2xx within 30 seconds.
The receiver's path is exactly `/webhooks/crowded` or `/v1/webhooks/crowded`.

A person runs this on the desktop, in bash, with `CROWDED_BASE_URL` set (it ends in `/api/v1`). The token is read without echo and goes to
curl on stdin, never on the command line:

    read -rsp "Crowded token: " CROWDED_API_TOKEN; echo; export CROWDED_API_TOKEN

1. Turn on the flag the missed events need, before any replay:
   - institution events (bank application, ACH, and the collections and payments of an institution's chapter): `institutions.usBanking`;
   - wallet events (payments of a member chapter and hosted loads): `wallet.enabled`;
   - transaction events also need `ledger.projection`, and card authorization events `ledger.projection` and `ledger.projection.cardAuthorizations`:
     with these off the event is stored and not applied.
2. List the registrations: `node tools/crowded-webhooks.mjs list`. Several endpoints may be registered; do steps 3 to 5 for each of ours.
3. List what was missed (the list is paged: read every page):

       printf 'header = "Authorization: Bearer %s"\n' "$CROWDED_API_TOKEN" | curl -sS -g -K - "$CROWDED_BASE_URL/webhooks/<webhookId>/events?filter[status]=dlq"

4. Replay each row with the row's `id`, **not** its `eventId`:

       printf 'header = "Authorization: Bearer %s"\n' "$CROWDED_API_TOKEN" | curl -sS -K - -X POST "$CROWDED_BASE_URL/webhooks/<webhookId>/events/<id>/retry"

5. List again until no `dlq` row is left, then check "Verify it is over". A repeat of an event we already hold is a no-op (`eventId`).
   Afterwards: `unset CROWDED_API_TOKEN`.

## Member message
— (none; delays under an hour are inside the product's promises) · Channel: none

## Verify it is over
- Lag under one minute for 15 minutes.
- Zero unprocessed rows older than 5 minutes in `ops.inbound_event`.
- Reconciliation at zero breaks on the next run.
