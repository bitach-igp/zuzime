# Security

Where the security evidence for Zuz lives (T-0014, CLUB-38). Start here, then follow the link
for the reader you are.

| Reader | Start at |
|---|---|
| External penetration testers | [pentest/README.md](pentest/README.md): scope, rules of engagement, where findings go |
| SOC 2 auditor | [soc2/README.md](soc2/README.md): control → artefact → owner |
| On-call engineer | [../runbooks/README.md](../runbooks/README.md): one runbook per paging alert |

## What runs on every pull request

| Check | Where | Fails the PR when |
|---|---|---|
| Semgrep | `.github/workflows/ci.yml`, job "Semgrep" | a rule matches |
| `pnpm audit` | `.github/workflows/ci.yml`, job "pnpm audit" | a dependency advisory at the configured level |
| tfsec | `.github/workflows/ci.yml`, job "tfsec (infra/terraform)" | an infrastructure misconfiguration |
| OpenAPI lint and breaking-change check | `.github/workflows/ci.yml`, job "Spectral + oasdiff" | the contract breaks or a rule fails |
| Schemathesis | `.github/workflows/preview.yml`, job "Schemathesis against the preview" | the live API disagrees with `contracts/openapi.yaml` |
| OWASP ZAP baseline | `.github/workflows/preview.yml`, job "ZAP baseline against the preview" | any alert of High risk |

The two preview jobs run once the preview environment exists, which needs the shared infrastructure
applied and its outputs stored as repository variables (`vars.AWS_CI_ROLE_ARN`). Until then GitHub
shows them as skipped.

### Accepted dependency advisories

`pnpm.auditConfig.ignoreGhsas` in `package.json` lists each advisory the audit job accepts. Each one sits
in developer tooling that never reaches an app bundle or a server, and has no patched release on the line
that tooling uses. An entry comes out once its tool ships a fix. Where a patched release exists but the tool's own
range has not reached it, `pnpm.overrides` pins the patched line instead (2026-10-31: `node-forge`, now ^1.5.0, through
`@expo/cli`, for GHSA-7wch-p9px-956x, -jc66-7q78-782g, -8hrf-8g6f-7xwp, -hqq3-7jhf-c5jx, -5x38-2vff-x55p and the
earlier -86w9-cpqp-85rv; 2026-12-29 adds -9qhm-wq3j-j774 and -q5xr-2c22-5qfr).

| Advisory | Package, and who brings it | Why it is accepted | Added |
|---|---|---|---|
| GHSA-mrhx-c7xc-m3w5 (high, memory exhaustion validating oversized collections) | `zod` 3.25.76, through `@expo/cli` 58.x as locked; no 3.x release is patched, and the `@expo/cli` release that drops it needs a newer `@expo/log-box`, a native package | It validates the CLI's own config and manifests on the developer's machine. The app and the API use `zod` 4.6.7, which is patched | 2026-10-30, accepted by Zvi |

## Rules the code already enforces

These come from `docs/constitution.md` and are worth knowing before testing anything.

- Ports before vendors (article 1): no vendor SDK outside `packages/adapters`.
- Ledger is law (article 3): `ledger.*` is insert-only; corrections are reversing journals.
- Fail secure (article 6): missing configuration stops the process at boot.
- Least data (article 9): vendor ids live only in `ops.external_ref`; secrets are wrapped so they print as `[redacted]` (`packages/domain/src/config.ts`).
