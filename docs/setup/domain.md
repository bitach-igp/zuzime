# Domain and mail records (T-0057)

The public zone lives in club-shared (`envs/shared`). Everything under it (the API hosts, `app.`, `console.`, `admin.`)
is written by the environment roots; the mail and certificate records below are written by the shared root.

## Order

1. **Choose and buy the domain.** Nothing in Terraform can do this. Until you pass it, `envs/shared` refuses the
   `zuz.example` placeholder (and the `.example` root e-mails of the member accounts).
2. **Apply `envs/shared`** with `-var root_domain=<domain>`, `-var dmarc_report_address=<mailbox>` (see `docs/setup/release.md` step 3).
   It creates the zone and, in it: an SPF record that allows Postmark (`include:spf.mtasv.net`), a DMARC record at `p=none` with
   aggregate reports to your mailbox, the Postmark return-path CNAME (`pm-bounces.<domain>` to `pm.mtasv.net`), and CAA records that
   allow only Amazon's certificate authorities (`amazon.com`, `amazontrust.com`; ACM issues the certificates).
3. **Delegate** the domain to the zone's name servers (`terraform output hosted_zone_name_servers`) at the registrar. Nothing resolves
   until you do.
4. **Create the sender in Postmark** for the domain. Postmark shows a DKIM selector and a public-key TXT value: apply `envs/shared`
   again with `-var 'postmark_dkim={selector="<selector>",value="<value>"}'` and verify the sender in Postmark.
5. **Raise DMARC** to `quarantine` (`-var dmarc_policy=quarantine`) after two clean weeks of aggregate reports, and to `reject` once no
   legitimate mail fails. Read the reports before each step.

## Moving an existing domain (zuzime.com from GoDaddy) (T-1381)

`zuzime.com` already sends and receives mail through Google Workspace, with its DNS at GoDaddy. Changing the registrar's name servers to
the Route 53 zone makes the zone the only source of answers, so the zone must carry everything the domain uses **before** the switch.
The old GoDaddy website (apex and `www` A records) and `_domainconnect` (GoDaddy-only) are intentionally **not** copied; no apex or `www`
record is written until a card adds them (the interim Coming soon page, below, writes them while it is on). The values below are the owner's configuration: put them in your own tfvars file, never in the repo.

What to copy from GoDaddy's DNS page (or `dig` against the live name servers):

| Live record | Terraform input |
|---|---|
| MX `1 smtp.google.com.` | `mx_records` |
| apex TXT `google-site-verification=<token>` | `apex_txt_verifications` (same TXT record set as the SPF string: Route 53 allows one per name) |
| apex TXT SPF (GoDaddy's `include:dc-...._spfm.zuzime.com` resolves to `include:_spf.google.com`) | `spf_includes`: write the real includes, `["_spf.google.com", "spf.mtasv.net"]` (Google and Postmark) |
| `google._domainkey` TXT (`v=DKIM1;k=rsa;p=...`, over 255 characters) | `extra_dkim`; the module splits it into chunks of at most 255 characters joined by `""` (the AWS provider adds the outer quotes) |
| `_dmarc` TXT `p=quarantine` | `dmarc_policy = "quarantine"` to match today |

```hcl
# owner.auto.tfvars (not committed)
# dmarc_policy must be "quarantine" to match today: the default "none" would lower it.
dmarc_policy           = "quarantine"
dmarc_report_address   = "<the owner's DMARC mailbox>"
spf_includes           = ["_spf.google.com", "spf.mtasv.net"]
mx_records             = [{ priority = 1, host = "smtp.google.com." }]
apex_txt_verifications = ["google-site-verification=<token>"]
extra_dkim             = { google = "v=DKIM1;k=rsa;p=<2048-bit key, as one string>" }
```

With none of these set the plan is today's: no MX, no extra record, one apex TXT with the Postmark SPF. DMARC's `rua` was GoDaddy's report
box (`dmarc_rua@onsecureserver.net`); the zone's `rua` is `dmarc_report_address`, the owner's DMARC mailbox, so reports move there at the switch.
The zone's DMARC record also carries `fo=1` and relaxed alignment (the module's default, as today's `adkim=r; aspf=r`).

Verify, then switch:

1. Apply `envs/shared` and read the zone's name servers: `terraform output hosted_zone_name_servers`.
2. Ask the Route 53 servers directly (nothing is delegated yet) and compare with the live answers from the current name servers:
   ```
   dig @<aws ns> zuzime.com MX +short
   dig @<aws ns> zuzime.com TXT +short
   dig @<aws ns> google._domainkey.zuzime.com TXT +short
   dig @<aws ns> _dmarc.zuzime.com TXT +short
   ```
   MX must be `1 smtp.google.com.`; the apex TXT must hold the verification string and one SPF string whose includes cover Google;
   the DKIM answer must equal the live key: `dig +short` prints a long key as several quoted strings, so join them (drop the `" "` between them) before comparing. The extra Postmark and CAA records in the zone are expected additions.
3. Compare the whole zone, not only these names: export GoDaddy's full zone file and check it record by record against the Route 53 zone, including the SPF ending (`~all`). Only the records listed above as intentionally dropped may be missing.
4. Check DNSSEC is off at GoDaddy and no DS record exists for the domain: `dig zuzime.com DS +short` must print nothing. A DS record left at the registry makes every resolver reject the new zone, which breaks the whole domain, mail included.
5. Only when they match and both checks pass, change the name servers at GoDaddy to the four from step 1. Keep the old DNS zone at GoDaddy until the TTLs have passed.
6. Send a test mail to and from a Workspace mailbox and check the Workspace admin console's DNS status.

## Interim Coming Soon page (T-1383)

Until the real site is live (`envs/prod`'s `module.web`, see below), `https://zuzime.com` and `https://www.zuzime.com` can show a static
company page from AWS (it began as a "ZuZ, coming soon" page). It lives in `envs/shared` (`interim-site.tf`, the page in `interim-site/index.html`) and is **off by default**:
with `interim_site_enabled` false the plan is unchanged. It is one self-contained HTML page (no external assets, no scripts, light and dark,
English with a Hebrew section).

What turning it on creates, all in `club-shared`: a private S3 bucket `zuz-interim-site-<shared_account_id>` (every public access block on,
SSE-S3, versioning, access logs to the shared log bucket); a CloudFront distribution (Origin Access Control, `http` redirects to `https`,
TLS 1.2 minimum, `index.html` at `/`, security headers, standard logs); an ACM certificate for the apex and `www` in us-east-1 with its DNS
validation records in the zone (the zone's CAA already allows Amazon); alias `A` and `AAAA` records for the apex and `www`; and `index.html`
as `text/html; charset=utf-8` with a 5-minute cache. It needs `region = "us-east-1"` (the default), the only region CloudFront takes certificates from.

Turn it on (after the name servers have moved to the Route 53 zone and `dig NS zuzime.com` shows them; the certificate validates through the zone, so
it would wait for the delegation):

```hcl
# owner.auto.tfvars (not committed)
interim_site_enabled = true
```

Apply `envs/shared`. The certificate validates in a few minutes and the distribution deploys in a few more. Check:

```
curl -sSI http://zuzime.com          # 301 to https://zuzime.com/
curl -sSI https://zuzime.com         # 200, content-type: text/html; charset=utf-8, strict-transport-security
curl -sSI https://www.zuzime.com     # 200
```

**Turn it off before the first `envs/prod` apply that creates `web_apex` (rule, not a nicety).** `envs/prod` writes `aws_route53_record.web_apex` at the
same name in the same zone and gives its web distribution the apex alias. While the interim page is on, CloudFront refuses that alias (an alias
may belong to one distribution, in any account) and Route 53 refuses the record, so the prod apply fails half way. Terraform cannot read another
root's variable, so the guard is this rule and a check you run first:

1. In `envs/shared`: `terraform output interim_site_enabled` must print `false`.
2. To turn it off, remove `interim_site_enabled = true` from the tfvars and apply `envs/shared`: the records, distribution, certificate, validation records,
   object and bucket are destroyed (the bucket is `force_destroy`, so old versions do not stop it).
3. Check it is really gone, not only that the variable is false: `aws cloudfront list-distributions --query "DistributionList.Items[?Comment=='zuz-interim-site (T-1383)'].Id"` must print `[]` (or nothing), and `terraform output interim_site_enabled` must print `false`. Deletion takes a few minutes; wait for it before applying `envs/prod`.

After that `www.zuzime.com` has no record until a card adds one (prod writes only the apex and `app.`).

## What each record does

| Record | Purpose |
|---|---|
| SPF (apex TXT) | names who may send as the domain; everything else soft-fails |
| DKIM (`<selector>._domainkey`) | Postmark signs outgoing mail; receivers check the signature |
| DMARC (`_dmarc`) | tells receivers what to do when SPF and DKIM both fail, and where to report |
| Return path (`pm-bounces`) | bounces come back to Postmark; DMARC alignment is relaxed because this is a subdomain of the From domain |
| CAA (apex) | only the listed authorities may issue certificates for the domain and its subdomains |

A DKIM key longer than 255 characters (a 2048-bit key) is split into chunks of at most 255 characters automatically (T-1382). Until step 4 is done, mail sent through Postmark fails DMARC (harmless at `p=none`; do not raise the policy before the sender is verified).
The apex of each environment is an alias of that environment's static web distribution (T-1178, see below), written by the environment root.
Records for a second sender (a support desk, a newsletter) are added by extending `spf_includes` in `modules/mail-records` through a card.

## The apex serves the static site and `.well-known` (T-1178)

Apple (`apple-app-site-association`) and Google (`assetlinks.json`) fetch `https://<apex>/.well-known/...` over HTTPS and do **not** follow
a redirect. The entitlements and the Android filter name the apex `zuzime.com`, so each environment root now makes its apex
(`var.domain` itself) an alias of the same CloudFront distribution that serves `app.<domain>`:

| Environment | `domain` variable | Apex serving the files |
|---|---|---|
| prod | `zuzime.com` | `https://zuzime.com/.well-known/...` (and `app.zuzime.com`, unchanged) |
| staging | `staging.zuzime.com` | `https://staging.zuzime.com/.well-known/...` (the host the `review` build uses; `app.staging.zuzime.com`, unchanged) |

- **Certificates (T-1307).** Each environment has two ACM certificates with the same names, `domain_name = var.domain` (the apex) and the SAN
  `*.<domain>`: one in the stack's region (`var.region`) for the ALBs, and one in us-east-1 (`var.edge_region`, the `aws.edge`
  provider) for CloudFront, which takes certificates (and CLOUDFRONT-scope WAF) only there. Both cover the apex and `app.`; a wildcard alone would
  not cover the apex, the certificate's own name does. ACM's DNS validation CNAME is per domain and account and works in any region, so both
  certificates validate through the one set of records (`aws_route53_record.acm_validation`).
- **Records.** `aws_route53_record.web_apex`: an `A` and an `AAAA` alias to the distribution, in the zone in `club-shared`. The apex keeps its
  SPF, CAA and any other records; an alias A/AAAA beside them is fine, but the apex must not hold a CNAME.
- **No redirect.** There is no apex-to-`app.` redirect and no CloudFront function on `/.well-known/*`. The only redirect is CloudFront's
  `http` to `https` (port 80), which Apple and Google do not use. `deploy-web.yml` uploads the AASA file as `application/json` and `assetlinks.json` as `application/json`.
- **Not yet real.** The Apple Team ID in `apps/web/src/app-ids.ts` is still a placeholder (a `production` or `staging` site build
  refuses it), so no full site deploy can put the files there. The Android fingerprint is the upload key's (T-1903), and on staging only
  `assetlinks.json` can be published alone with `deploy-web`'s `associations_only` input (`docs/setup/mobile-release.md`, section 2).
  The Play App Signing certificate still has to be added when Google issues it.
  Note that the distribution answers a missing path with `index.html` and status 200 (single-page fallback): check the body and the content type, not only the status.

### Publishing `assetlinks.json` to staging by hand (T-1903)

For staging only, when the `deploy-web` run with `associations_only` cannot be used. Never for prod. On a machine with Node 22.18 or
later, in a checkout of `main`, render the file (in PowerShell set `$env:ENVIRONMENT = 'staging'` first and drop the prefix):

```
ENVIRONMENT=staging node tools/release/render-associations.mjs out-associations
```

In AWS CloudShell, signed in to the staging account in the staging region, upload `out-associations/assetlinks.json` (Actions, Upload
file), then write that one object and invalidate only its path. The bucket and distribution are the `terraform output` values
`web_bucket_name` and `web_distribution_id` of `envs/staging`; do not paste them into the repository, an issue or a pull request.

```
aws s3 cp assetlinks.json "s3://<WEB_BUCKET>/.well-known/assetlinks.json" --content-type "application/json" --cache-control "public, max-age=300"
aws cloudfront create-invalidation --distribution-id "<WEB_DISTRIBUTION_ID>" --paths "/.well-known/assetlinks.json"
```

Upload nothing else from the output folder and never use `aws s3 sync`. Then check the body as in step 4 below.

### Owner steps

1. Delegation: `zuzime.com` must already be delegated to the zone in `club-shared` (step 3 above). `staging.zuzime.com` is a name in the same zone, so it
   needs no second delegation; the staging root writes its records into that zone through the shared CI role (which may change records only under `staging.<root_domain>`;
   the apex of staging is exactly that name). Keep `domain = "staging.zuzime.com"` in the staging variables and `domain = "zuzime.com"` in prod.
2. Apply order: `envs/shared` (zone, if not yet), then `envs/staging`, then `envs/prod`. Each apply updates the distribution's aliases in place
   (CloudFront takes some minutes), then writes the two apex records. CloudFront refuses an alias that another distribution in any account already
   holds; if the apply says so, remove the old alias first. Do not apply before the zone is delegated: the certificate would not validate.
3. Deploy the site (`deploy-web`) once `app-ids.ts` holds the real Team ID (`docs/setup/mobile-release.md`). Before that, staging can take `assetlinks.json` alone (`associations_only`).
4. Verify with no redirect followed (`curl` does not follow without `-L`; do not add it):

   ```
   curl -sSI https://zuzime.com/.well-known/apple-app-site-association
   curl -sSI https://zuzime.com/.well-known/assetlinks.json
   curl -sSI https://staging.zuzime.com/.well-known/apple-app-site-association
   ```

   Each must answer `HTTP/2 200` (not 301 or 302), `content-type: application/json`, and no `location` header. Then
   `curl -sS https://zuzime.com/.well-known/apple-app-site-association` must show JSON naming the app id, not the HTML of the site.
