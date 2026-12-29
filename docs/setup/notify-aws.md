# Amazon SES and End User Messaging SMS: identity, DNS and send permission (T-1153)

T-1150 and T-1151 built the adapters and T-1152 binds them (`provider_notify_email = "ses"`, `provider_notify_sms = "eum-sms"`). This
card adds what AWS needs before they can send: a verified sending identity, the DNS that proves and aligns it, and the IAM permission
on the api and worker task roles. **Nothing here applies until an operator runs `terraform apply`**; merging the card changes no
account. Everything is off by default (`ses_enabled = false`, no SES record, no policy).

## What Terraform creates

| Where | What |
|---|---|
| `modules/ses`, from `envs/staging` and `envs/prod` when `ses_enabled = true` | SES domain identity for `var.domain` in `ses_region`, Easy DKIM (2048-bit), custom MAIL FROM `mail.<domain>`, configuration set `zuz-<env>` (the identity's default; reputation metrics on, bounce and complaint suppression), and the task policy |
| `modules/mail-records`, from `envs/shared` | Per identity: three DKIM CNAMEs (`<token>._domainkey.<domain>` to `<token>.dkim.amazonses.com`), an MX on the MAIL FROM domain (`10 feedback-smtp.<region>.amazonses.com`) and its SPF TXT (`v=spf1 include:amazonses.com ~all`) |

SPF for SES lives on the MAIL FROM subdomain, not the apex. The apex SPF still lists only Postmark (`spf.mtasv.net`); add a sender
there only if it sends as the bare domain. Postmark's records (apex SPF, DKIM TXT, `pm-bounces` return path) are unchanged while
`provider_notify_email = "postmark"` stays selectable. DMARC stays relaxed (no `aspf` or `adkim`): the MAIL FROM and return-path
domains are subdomains, so DMARC passes on DKIM alone if SPF alignment fails.

## Send permission

The inline policy goes to the `api` and `worker` task roles of every market through the ecs-service module's `task_policy_json`. The
authorisation service (`jit`) is given none: it runs notify on `sim`.

| Action | Resources |
|---|---|
| `ses:SendEmail` | the domain identity ARN (or prod's `shared_ses_identity_arn`) and the configuration set ARN of that environment, nothing else |
| `sms-voice:SendTextMessage` | only the ARNs listed in `eum_send_resource_arns` (the origination identity: phone number, sender ID or pool; and the configuration set or opt-out list if used). No ARN, no statement |

No wildcard resource and no secret: the adapters sign with the task role. `eum_send_resource_arns` takes full ARNs and refuses `*`.
The SMS statement is built by the same module, so it takes effect with `ses_enabled = true`.

## Order of operations (a person, not an agent)

1. **Region.** The environments run in eu-west-1 (T-1308). `SES_REGION` and `EUM_REGION` come only from `ses_region` and
   `eum_region`; nothing falls back to the stack region, so pass the region you mean (`ses_enabled = true` without `ses_region` fails the
   plan; nothing checks `eum_region`). The Organization's guardrail allows only `allowed_regions` (`envs/shared`, default `eu-west-1`, `eu-central-1` and
   `us-east-1`; it binds staging, and prod once `attach_region_scp_to_prod` is set, T-1306). If
   `ses_region` is elsewhere, add it there and apply `envs/shared` first, or SES calls are denied.
2. **Apply the environment** with `-var ses_enabled=true -var ses_region=<region>` (and `-var 'eum_send_resource_arns=["arn:..."]'`
   once the origination identity exists). Read `terraform output ses_identity`.
   `ses_enabled = true` without `ses_region` (unset or empty) fails the plan in both roots (`terraform_data.ses_region_required`, T-1172),
   because the identity would land in the stack region while `SES_REGION` stayed unset; with it set, the identity and the adapter's
   `SES_REGION` name the same region.
3. **Publish the DNS.** Paste that object into `envs/shared` as `ses_identities`, under `staging` or `prod`, and apply `envs/shared`.
   The three DKIM tokens exist only after step 2, which is why the zone is applied second. Check the domain shows `DKIM: SUCCESS` and
   `MAIL FROM: SUCCESS` in the SES console (`aws sesv2 get-email-identity --email-identity <domain> --region <region>`).
4. **Production access** (a person, per region): until SES leaves its sandbox it sends only to verified recipients, about 200 a day. File
   the request with a use-case description (transactional one-time codes, receipts and statements to members who signed up).
5. **Bind the adapter**: `provider_notify_email = "ses"`, `ses_region`, `ses_from` (an address under the identity's domain),
   `ses_templates`, and `ses_configuration_set = "zuz-<env>"` (the module's `configuration_set_name`; another name is denied by the
   policy). `tools/notify-copy.mjs` prints the map, the three `zuz_staff.*` templates of "Zuz staff mails" included ("The template maps" below). Same for SMS: `provider_notify_sms = "eum-sms"` with `eum_region`, `eum_origination_identity`, `eum_sms_templates`.
6. **DMARC**: read the aggregate reports for two clean weeks, then raise `dmarc_policy` as in `docs/setup/domain.md`.

## Prod's shared identity and number

In prod the SES identity (`bpaybitach.com`) and the toll-free SMS number already exist and serve the legacy systems as well as ZuZ.
`envs/prod` never creates, imports or manages either: they come in by ARN in tfvars, and nothing in ZuZ's state can change or destroy
them (T-1318).

1. **Email.** Set `shared_ses_identity_arn = "arn:<partition>:ses:<ses_region>:<account>:identity/<domain>"` (the ARN must be in
   `ses_region`; the plan refuses another region). `module.ses` then plans no identity, DKIM or MAIL FROM resource and publishes no
   `ses_identity` output (there is nothing for the zone owner to copy); it still creates ZuZ's own configuration set `zuz-prod`, and
   the task roles get `ses:SendEmail` on the shared ARN and that configuration set only. Set `ses_configuration_set = "zuz-prod"` so
   every send names it: the shared identity's own default configuration set is not ZuZ's, and the policy does not cover it.
2. **SMS.** `eum_send_resource_arns` lists the number's real ARN (`phone-number/phone-0123abcd...`: the id is generated, not a name)
   and, when the adapter names them, the configuration set (`EUM_CONFIGURATION_SET`) and any protect configuration. AWS authorises
   `SendTextMessage` against the phone number, sender id, pool, configuration set and protect configuration, none of them marked
   required (Service Authorization Reference, AWS End User Messaging SMS and voice v2, read 2026-12-10); the opt-out list is not in that
   row, so the variable refuses it, a wildcard, an ARN of another type, and a list with no origination identity. The adapter's call
   passes the origination identity and, if set, the configuration set, so those are the two to list.
3. **Rotation and changes.** Rotating the identity's DKIM keys, its DNS records, the number's registration or opt-out list is the
   owner's process, outside Terraform. Do not `terraform import` either resource into `envs/prod`.
4. **Open owner question** (T-1318): who owns the number and the identity: legacy (ZuZ only sends, as built here), ZuZ (a later card
   imports them and moves the manage rights), or a split (ZuZ gets its own, and this goes away). Until it is answered, treat both as
   legacy's.
5. **The fence.** `zuz-deploy` (and, with T-1314, every `zuz-*` role) may send through these ARNs and ZuZ's own, and may not manage
   them: `zuz-prod-send-fence`, in `docs/setup/prod-legacy.md` part 3. The allow-list is the same two variables, so a new number or
   configuration set is one tfvars change; set `shared_ses_identity_arn` before `ses_enabled` in prod.

Owner question (not code): should the send fence also pin the From address (`ses:FromAddress`) so `zuz-deploy` and the task roles cannot send as the legacy systems' addresses from the shared identity?

## Delivery events, two applies around a redeploy (T-1428, T-1435, T-1154 slice 6)

Off unless `delivery_events` is set (it needs `ses_enabled`, `provider_notify_email = "ses"` and `ses_configuration_set` equal to the
environment's name). Staging first, after T-1426 and T-1427 are deployed. A person runs it; nothing here is applied by an agent.

1. **Apply 1**: `delivery_events = { endpoint_base_url = "https://<api host>" }` (staging and prod). It creates a customer-managed key (rotation on, alias
   `alias/<name>-notify-events`; SES and End User Messaging may use it only for this account), the SNS topic `<name>-ses-events` (signature
   version 2) with a policy that lets only `ses.amazonaws.com` publish from the configuration set, and the SES event destination
   (`DELIVERY`, `BOUNCE`, `COMPLAINT`, `REJECT`). It puts `SES_EVENTS_TOPIC_ARN` in the api and worker task env from this first apply. No
   subscription exists yet, so events published before the subscription slice is applied are dropped (status then comes from `send`).
2. **SMS**: with `provider_notify_sms = "eum-sms"` and an `eum_configuration_set` (a name or an ARN; it must be `zuz-*`, in `eum_region`, which must be
   the SES region), the same apply adds `<name>-eum-sms-events` and `EUM_EVENTS_TOPIC_ARN`. The pinned AWS provider has no End User Messaging
   event-destination resource, so an operator runs the module's output `eum_event_destination_command` once. In prod, if the configuration set is
   also in `eum_send_resource_arns`, `SendFenceManage` denies `zuz-deploy` everything on it but the sends, so the command is the operator's anyway.
3. **Prod, the key**: the fence's creation of a tagged KMS key from the pipeline is UNVERIFIED. If apply 1 is denied `kms:CreateKey` or its tagging, an
   operator creates a key in the SES region with tag `Project = zuz`, the policy in the module output `delivery_events_key_policy` and the alias,
   and passes its ARN as `delivery_events.kms_key_arn`. The rendered key policy has the End User Messaging statement only when an EUM configuration set is configured, so if the key was created by hand and SMS is turned on later, update that key policy by hand to add it.
4. **Redeploy** the api (staging: the apply's own service update; prod: the release pipeline) and check that `POST <base>/hooks/ses-events` with a
   `text/plain` body `{}` answers anything but 404 (a 422 means the route is bound and the verifier refused the body). 404 means the old task still serves: stop.
5. **Apply 2 (T-1435)**: the same `delivery_events` with `subscribe = true`, plus the alarm topic (`alarm_topic_arn`, wired to the environment's tickets topic, which must
   be in the SES region: the plan refuses another). It adds, per provider, an HTTPS subscription to `<base>/hooks/ses-events` (resp.
   `/hooks/eum-sms-events`) with `endpoint_auto_confirms`, a five-minute confirmation timeout (a backstop: if the api is not serving the topic the apply fails
   instead of hanging), no raw delivery, and a pinned HTTP/S retry policy (12 retries: 2 at once, 2 at 10 s, 3 backing off, 5 at the 300 s cap; worst case 2,615 s,
   refused above 3,000 s; AWS's own limit is 3,600 s and the verifier accepts a message for one hour from its SNS `Timestamp`). SNS posts the
   SubscriptionConfirmation, the api verifies it against its pinned topic and GETs the SubscribeURL. Check `aws sns get-subscription-attributes` shows
   `PendingConfirmation` `false`; if the apply timed out, confirm the redeploy and run it again (idempotent: the pending subscription is replaced).
   It also adds an encrypted dead-letter queue per subscription (`<name>-<topic>-dlq`, SQS-managed encryption, a queue policy that lets only that
   topic's SNS send), an alarm on any visible message in it, and an alarm on the api metric `notify.delivery_events.cert_unavailable{provider}` (Sum at least 5 in each of
   three 5-minute periods; quiet until the api emits it). A message SNS drops after the last retry lands in the queue; read or redrive it by hand.
6. Turning off is the reverse: `subscribe = false` first, then `delivery_events = null` (topics, destination and env together).

## Placeholders of the notices with an amount (T-1848)

The data keys each of these templates is given; nothing else is passed. `amount` is text, ready to show: the number with its currency sign, in the language of
the notice (`$1,234.50` or `₪1,234.50` in English; `1,234.50 $` or `1,234.50 ₪` in Hebrew, inside direction isolates). It is never negative, so the words around it say
which way the money went. There is no `currency` key: do not put a sign or a currency code beside `{{amount}}`. `reason` is a code, `transferId` an id.

| Template | Channels | Data keys |
|---|---|---|
| `money.p2p_received` | SMS | `amount`, `transferId` |
| `p2p.request_received` | SMS | `amount`, `requestId` |
| `p2p.request_declined` | SMS | `amount`, `requestId` |
| `money.payout_checking` | push | `amount`, `transferId` |
| `money.payout_failed` | push | `amount`, `reason`, `transferId` |
| `money.per_diem_send_returned` | SMS | `amount` |
| `money.per_diem_send_failed` | SMS | `amount` |
| `money.per_diem_send_cancelled` | SMS | `amount` |
| `wallet.load.receipt` | email | `amount`, `transferId` |
| `wallet.load.released` | push, SMS | `amount`, `transferId` |
| `wallet.load.returned` | push, SMS | `amount`, `transferId` |
| `wallet.load.failed` | push, SMS | `amount`, `transferId` |
| `wallet.perdiem.debit` | push, SMS | `amount` |
| `wallet.perdiem.credit` | push, SMS | `amount` |

- Order when the data keys change: the release first, then the templates bound in the environment (`eum_sms_templates` or the Twilio map for SMS, the Expo map
  for push). On a rollback, the templates first, then the release. A placeholder with no data key renders as nothing, and a data key with no placeholder is
  ignored: neither fails the send.
- `p2p.request_received` goes to a member another member asked for money, `p2p.request_declined` to the member who asked (T-1752). Add both, in `en` and `he`, to the
  SMS map of the environment before the release that needs them: with a real SMS provider bound, a process does not start without them. A text the provider's adapter
  still refuses leaves the call answering as usual, with one line per text in the log (`payment_request.received_text_failed`,
  `payment_request.declined_text_failed`) with the request id. A text that waited for the end of quiet hours is refused by the `notice-release` job instead, whose
  line `notice_released` has the outcome `dropped`.
- `money.per_diem_send_returned`, `money.per_diem_send_failed` and `money.per_diem_send_cancelled` tell a sender that a per-diem send came back or never left
  (T-1901). Add all three, in `en` and `he`, to the SMS map of the environment before the release that needs them: with a real SMS provider bound, a process does not
  start without them. A text the adapter still refuses is dropped and the send is still marked, so it is not asked for again. The drop is otherwise silent (the job's counts are not logged): its one
  signal is the warn line `per_diem_send.notice_dropped`, with the send id. A text that waited for the end of quiet hours is refused by the `notice-release` job
  instead, whose line `notice_released` has the outcome `dropped`.
- `account.per_diem_opened` (no data) and `wallet.load.receipt` are the two emails of `notify.memberMail` (T-2098). A process starts without them while the flag is off
  (`TEMPLATES_LEFT_OUT` in `apps/api/src/config.ts`). The order is the email map first (`ses_templates`, or the Postmark map), with both names in `en` and `he`, then
  the flag. With the flag on and a name absent from the map, the adapter refuses the mail, the row is marked and the mail is not sent later.
- Size: a dollar amount keeps an English SMS in the GSM alphabet (160 characters, 153 in each part of a longer one). The shekel sign is not in that alphabet, so an
  English SMS with a shekel amount is counted as a Hebrew one is: 70 characters, 67 in each part. The two isolates count as one character each.

`apps/api/src/notify/amount-scan.test.ts` holds the data keys of this table to the senders in the source.

## The template maps (T-1850)

The words of every SMS, push notice and email are in `config/notify-copy.json`, and those of the staff mails are in the next section. The tool below makes the map of
one binding from them. It reads those two files, writes none and calls no service.

```sh
node tools/notify-copy.mjs --target ses       # SES_TEMPLATES      -> ses_templates
node tools/notify-copy.mjs --target eum-sms   # EUM_SMS_TEMPLATES  -> eum_sms_templates
node tools/notify-copy.mjs --target expo      # EXPO_TEMPLATES
node tools/notify-copy.mjs --list             # template, channel and bytes of each
```

- Standard output is the JSON value and nothing else, so it can go straight to a file. The size goes to standard error.
- The configuration takes at most 8192 bytes for the SES map and for the SMS map. Over that the tool prints no map and exits 1: shorten the copy.
- While the file has its review mark, the tool says on standard error that the text is a draft. Bind the words in an environment that members use only when the mark is gone.
- An email's `html` is a fragment: the SES adapter puts it in a document with the language and the direction, and escapes every value for HTML. A value may stand in
  text or be the whole of a quoted `href`, never part of a tag name, a style or a script, and an `href` takes only `inviteUrl`, a link the service builds.
- In the copy, `<bdi>` holds a name, `<p dir="auto">` the words a member wrote, and `<span dir="ltr">` an id, a code or a phone number, so each reads in its own direction.
- A release that sends a new push template goes out after its template is in the Expo map of the environment (`security.passkey_removed` with T-2008): make the map with
  the tool, set `EXPO_TEMPLATES`, then release.
- The same order holds for any new template on any channel bound to a real provider: the maps first, then the release. A process does not start while a name the
  notice copy has for that channel is absent from the provider's map, and the message names the absent names and the setting.
- Postmark keeps its templates at Postmark, so this file is not its map (`POSTMARK_TEMPLATES` holds aliases). There, write a value as `{{key}}`, which Postmark escapes in
  an HTML body, never as `{{{key}}}`.

`apps/api/src/notify/copy.test.ts` holds the copy to the senders in the source, and `tools/notify-copy.test.mjs` the maps to the configuration.

## Zuz staff mails (T-1627)

Three mails go to `STAFF_ALERT_EMAIL` through the notify port: `zuz_staff.sign_in_failures`, `zuz_staff.suspended` and
`zuz_staff.founding_issued`. Under SES a send whose template name is missing from `ses_templates` fails, so merge this block into
the map (step 5); `tools/notify-copy.mjs` does. The `he` copy is the English copy on purpose: the mailbox is the security lead's and the console has no Hebrew.
The text part is optional and left out to keep the block small. Placeholders are only the data keys each send passes (ids, a display name, a time); no member data, no address, no code. The values
are HTML-escaped in `html`. The block is checked by `apps/api/src/staff-mail-templates.test.ts` against the sends in the source, and a
process with `STAFF_ALERT_EMAIL` set refuses to boot when its email binding's map lacks any of the three names (for Postmark, the same
names in `POSTMARK_TEMPLATES`, mapped to your own template aliases).

```json
{
  "zuz_staff.sign_in_failures": {
    "en": {
      "subject": "Zuz staff: five failed sign-ins",
      "html": "<p>Five failed passkey sign-ins in a row on the staff account {{displayName}} ({{staffId}}). Open the team page, then follow RUN-14 case D.</p>"
    },
    "he": {
      "subject": "Zuz staff: five failed sign-ins",
      "html": "<p>Five failed passkey sign-ins in a row on the staff account {{displayName}} ({{staffId}}). Open the team page, then follow RUN-14 case D.</p>"
    }
  },
  "zuz_staff.suspended": {
    "en": {
      "subject": "Zuz staff: account suspended",
      "html": "<p>The staff account {{staffId}} was suspended by {{actorId}}. Follow RUN-14 if this was not expected.</p>"
    },
    "he": {
      "subject": "Zuz staff: account suspended",
      "html": "<p>The staff account {{staffId}} was suspended by {{actorId}}. Follow RUN-14 if this was not expected.</p>"
    }
  },
  "zuz_staff.founding_issued": {
    "en": {
      "subject": "Zuz staff: founding code issued",
      "html": "<p>A founding code was issued for {{displayName}} (invite {{inviteId}}), valid until {{expiresAt}}. Tell the other admins in person. Follow RUN-14 case E.</p>"
    },
    "he": {
      "subject": "Zuz staff: founding code issued",
      "html": "<p>A founding code was issued for {{displayName}} (invite {{inviteId}}), valid until {{expiresAt}}. Tell the other admins in person. Follow RUN-14 case E.</p>"
    }
  }
}
```

## Sign-in codes (T-1692)

- `PROVIDER_AUTH_OTP` picks the one-time-code leg of the `auth` port: `sim` (the default, the simulator's fixed code; staging keeps it for the store reviewer, R2) or `eum-sms`. Production boots only with `eum-sms` and a real passkey leg (`PROVIDER_AUTH_PASSKEY=webauthn`): the auth port is bound `sandbox` only then, and the T-1176 guard refuses `sim`.
- `eum-sms` sends through the End User Messaging adapter above, so it needs `PROVIDER_NOTIFY_SMS=eum-sms` with `EUM_REGION`, `EUM_ORIGINATION_IDENTITY` and `EUM_SMS_TEMPLATES`; `EUM_CONFIGURATION_SET` and `EUM_EVENTS_TOPIC_ARN` are optional, as under "Delivery events". The sender must be registered for every country a member's number is in, where that country requires it.
- `EUM_SMS_TEMPLATES` must hold the template `auth.otp` in `en` and `he`, with `{{code}}` as its only variable; the config refuses a map without it. The message carries the code and nothing else.
- No new secret and no new IAM: the code hash and the sealed phone use `PII_INDEX_KEY` and `PII_DATA_KEY`, and the send uses the task role's `sms-voice:SendTextMessage` above.
- Apply migrations `identity/0019_otp_challenge.sql` and `identity/0020_otp_start_release.sql` before any process starts with `eum-sms`: the first holds the hashed codes, so every API instance and a restart see the same challenge; the second lets a refused start take its own row back.
- Set both of these in the AWS account before `PROVIDER_AUTH_OTP=eum-sms` is bound (a code to a premium or far-away number is paid fraud): a protect configuration whose country rule set allows only the destination countries of `AUTH_OTP_ALLOWED_PREFIXES`, associated with the configuration set named by `EUM_CONFIGURATION_SET` (so that key is set too); and the account's monthly text message spend limit (`MonthlySpendLimit`) at the most the sign-in codes may cost in a month.
- The protect configuration's country rule set is the first line of defence; `AUTH_OTP_ALLOWED_PREFIXES` is the second. The prefix `+1` is the North American Numbering Plan, which covers the United States, Canada and many other countries and territories (Caribbean ones among them), so one prefix in the application list admits all of them. The country rule set is therefore the control that decides which of those countries receive a code: it must list each country by itself, and the application list is never relied on to narrow `+1`. The country rule set's values live in the account, not in this repository.
- The leg refuses before it sends, in this order: a destination that is not E.164 or not under a prefix in `AUTH_OTP_ALLOWED_PREFIXES` (default `+972,+1`), more than `AUTH_OTP_PHONE_DAILY_CAP` codes (default 10) to one phone in 24 hours, more than `AUTH_OTP_HOURLY_CEILING` codes (default 200) in an hour for the leg. A malformed number answers `VALIDATION_FAILED` (no `reason`); a well-formed number outside the list answers `VALIDATION_FAILED` with `field: phone` and `reason: phone_unsupported`, one fixed text that names no country or prefix; the daily cap answers as a rate limit (`RATE_LIMITED`, one text, never naming the rule); the ceiling answers `PROVIDER_UNAVAILABLE` and adds one to the metric `auth.otp_ceiling_refused` (read it on the dashboard: a rising count is saturation or a bulk send). Failed sends count against both caps.
- A code is six digits, valid 5 minutes, 5 attempts per code; at most 3 starts per phone in 10 minutes (a start is recorded before it is sent; a start that was sent or whose send failed stays counted, and a refused one is taken back, so repeated taps on resend while throttled do not extend the throttle) and 10 per source address per minute (an IPv6 address counts as its /64). A send that fails answers `PROVIDER_UNAVAILABLE` and the code is closed.
- Check: a start on a test number sends one SMS, the code verifies once, and the API log has no phone number and no code.

## Not here

The SMS origination identity and sender ID registration, SES production
access, and any change to the Postmark records.
