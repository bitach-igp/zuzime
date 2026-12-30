# RUN-19 The first non-profit on US banking and per-diems
Owner: engineering lead for the release, with two Zuz admins and Zuz compliance · Severity: SEV3 (a planned change; a problem found on the way takes the severity of its own runbook) · Last tested: never
Alert: none pages it. It starts when the first non-profit is ready to be set up in an environment.
Related: REQ-INS-022, REQ-INS-026, REQ-INS-028, REQ-INS-029, REQ-INS-031, REQ-WAL-002, REQ-ADM-002; flags `institutions.usBanking`, `wallet.perDiem`, `phase1.joinPage`, `institutions.perDiemFunding`; ports `InstitutionBankingPort`, `MemberAccountPort`, `MemberCardPort`; RUN-03, RUN-09, RUN-14, RUN-18

This page is an order, what is seen when a step worked, and where to stop. Staging goes first, from step 1 to step 13, then production. The next step starts only when the line "Seen" of the step before it is true.

- A flag is changed on its page in the admin console, `/providers`, then the flag. One admin proposes and a different admin approves, each with a passkey.
- These stay off in both environments: `wallet.enabled`, `p2p.enabled`, `wallet.perDiemLoads`, `funding.ach`, `institutions.money` and every shekel flag.
- What a flag's trigger asks of a person outside this repository is answered in the private Project docs. So are the values of an environment and the results of a run: write none of them here, in a card or in a pull request.
- Name an institution or a person by id. No name, phone, email, date of birth or account number goes in `#incidents`, a reason or a note.

## First five minutes
Reading only; nothing here changes anything.
1. Say in `#incidents`: RUN-19, the environment, the step, who drives and who the second admin is.
2. Check that two admins are active on `/team` (RUN-14).
3. For each card that the step names, read its STATUS line in `specs/tasks/` and check that its merge is in the release that runs in the environment. A card under `infra/` is also applied there.
4. On `/providers`, check that the flags of the later steps are off.
5. On `/ops?status=open`, check that no case of the kinds under "Stop and go back" is open.

## Staging, in order
Needs T-2279, T-2280, T-2290, T-2298, T-2299, T-2304, T-2305, T-2308, T-2310, T-2319 and T-2320 deployed, with the institution's market set (T-2299). Every person is a test person with made-up details.

1. **The bank.** The bank is chosen with the sandbox binding, and its secrets are loaded (`docs/setup/deploy.md`, `docs/setup/secrets.md`). The jobs of T-2298 cover the institution's market. `PERDIEM_TEST_ENROLMENTS` is not set.
   Seen: the API and the worker start, and the smoke test of the deploy is green.
2. **The books.** Engineering runs the read-only SQL check of RUN-18.
   Seen: it answers 0 and 0.
3. **US banking.** T-2308, the US account screen, is deployed. Turn on `institutions.usBanking`. Wait for `us-banking-recon`, which starts at 03:00 Israel time.
   Seen: the flag's page says on. By 06:00 the run has finished, and `/ops?kind=recon_break&status=open` lists nothing.
4. **The institution and its staff.** An admin creates the institution on `/institutions/new` with the market US. On its Staff page an admin adds one person as admin and one as finance, each by the party id of the Zuz account they already have. A different Zuz admin approves each of the two roles.
   Seen: both people are active with their role, no grant is open, and each of them can sign in to the institution console.
5. **KYB.** On the institution's KYB page compliance adds the people, each control person linked to their Zuz account (T-2310), records the checks and decides.
   Seen: "Nothing blocks an approval" before the decision, and the outcome approved after it. A high risk also has its second reviewer.
6. **The bank application.** In the institution console the institution's admin opens `/us-banking` and starts the application under the institution's own US entity. T-2257's setting can stand in for the form; it is set before the institution first links (`docs/setup/sandbox-contracts.md`).
   Seen: the US bank account page says approved and shows the account's balance.
7. **The per-diem.** Turn on `wallet.perDiem`, and no other wallet flag.
   Seen: the flag's page says on, and every other wallet flag is off.
8. **The join page and one person.** Turn on `phase1.joinPage`. On `/roster/join` the institution's staff add one person and open the link, and the person's details are sent from it. A finance or admin person presses Approve, which adds the person to the roster and opens the account with its card.
   Seen: the request is approved, the person's page says that the per-diem account is open, and no case of the kinds under "Stop and go back" opened.
9. **The person signs in.** T-2319, which looks for the card again after the open, is deployed. Without T-2302 and T-2303 deployed, wait out the recovery hold after the first sign-in before this step's card actions. The person opens the account in the app, freezes the card and unfreezes it.
   Seen: the account and its card are shown, the card reads Frozen, then Active.
10. **Money in the home account.** The institution's US account holds sandbox money for the first allowance.
    Seen: `/us-banking` in the institution console shows a balance of at least the amount of the allowance.
11. **Funding.** T-2320, the nightly match of a per-diem credit to its transfer, is deployed. Turn on `institutions.perDiemFunding`. Finance makes a one-time allowance for this one person with the smallest amount, and presses "Run with passkey" once.
    Seen: the run says one beneficiary paid, and the person's account shows the credit once. After a reload of both pages it is still there once.
12. **The night after.** Wait for one night of `us-banking-recon` after the funding.
    Seen: the run has finished by 06:00 Israel time, and `/ops?kind=recon_break&status=open` lists nothing.
13. **Off and on again.** Turn each flag off and on again once, in the reverse order: `institutions.perDiemFunding`, `phase1.joinPage`, `wallet.perDiem`, `institutions.usBanking`. Look at the app and the institution console each time a flag is off.
    Seen: with a flag off its own screens answer that they are not available, with no error page. With it on again the same account, card and balance are back, and nothing was paid twice.

## Production, in order
Production starts when every step of staging is done, the clean night after its funding included. No step starts before the cards it names are merged and deployed, and applied where they are under `infra/`.

1. **The checklist.** T-2294, T-2295 and T-2296 are deployed. From here each flag goes on only with its gates signed off on its page and with two admins.
   Seen: the page of `institutions.usBanking` lists its gates, and offers no switch-on while one of them is not signed off.
2. **The base.** T-2187 (the addresses), T-2298, and T-2299 with the binding `live` and its approval recorded (REQ-INS-028). The secrets are loaded. Engineering runs the read-only SQL check of RUN-18.
   Seen: the API and the worker start, the smoke test of the deploy is green, and the SQL check answers 0 and 0.
3. **US banking.** T-2308 is deployed. Turn on `institutions.usBanking`. Wait for one night of `us-banking-recon`.
   Seen: the night is clean, as in step 3 of staging.
4. **The institution.** T-2310 and T-2311 are deployed. The institution, its staff and its KYB are done as in steps 4 and 5 of staging. Then its admin starts the application on `/us-banking`, under its own US entity and through the bank's own form.
   Seen: KYB is approved. The US bank account page says approved; until it does, step 5 does not start.
5. **The per-diem and its card.** T-2279, T-2280, T-2290, T-2302 and T-2303 are deployed, and an app build with T-2303 is in the stores. T-2292 comes before any holder of 14 to 17, and is a prerequisite of this step; it is built on T-2291, which is deployed with it. The SQL check of RUN-18 is run again. Turn on `wallet.perDiem`, and no other wallet flag.
   Seen: the SQL check answered 0 and 0 before the switch-on, the flag's page says on, and every other wallet flag is off.
6. **The join page.** T-2297 and T-2300 are deployed with the cards of step 5, and last T-2317, which lets the flag act in production. Only after T-2317 is deployed: Turn on `phase1.joinPage`.
   Seen: `/roster/join` opens for the institution's finance and admin staff.
7. **One person.** T-2319 is deployed. The institution adds one person, approves the request and opens the account. The person signs in with the app from the store.
   Seen: the per-diem account is open, and the person sees the account and its card.
8. **Money in the home account.** The institution puts money for the first allowance into its own US account.
   Seen: `/us-banking` in the institution console shows a balance of at least the amount of the allowance.
9. **Funding.** T-2304, T-2305 and T-2320 are deployed. Turn on `institutions.perDiemFunding`. Finance funds the one account, once.
   Seen: the run says one beneficiary paid, and the person's account shows the credit once.
10. **More people.** Wait for two nights of `us-banking-recon`, then add the next people as in step 7.
    Seen: both nights are clean, as in step 3 of staging, and no case of the kinds below is open.

## Stop and go back
An open case of one of these kinds stops the next step until it is decided. Each is on `/ops?status=open`, with a hint that says how to decide it.

| Kind | Where to go |
|---|---|
| `per_diem_open_unconfirmed` | the case's hint; RUN-18 when the phone number is the cause |
| `perdiem_owner_rejected` | the case's hint |
| `per_diem_credit_stuck` | the case's hint, with finance; the payment is never sent again under a new key |
| `recon_break` | RUN-03, and RUN-09 for the US account |

- Stop too when what is seen differs from the line "Seen", or when the SQL check answers anything but 0 and 0.
- To go back, turn off the flag of the last step first, then the one before it: `institutions.perDiemFunding`, `phase1.joinPage`, `wallet.perDiem`, `institutions.usBanking`. Turning a flag off takes two admins and no gate.
- Turning a flag off strands no payment that has started: it ends on its own rail. An open account stays open, and its money stays at the bank.
- Nobody edits a row by hand. A money correction is a reversing journal with two approvals (RUN-03).
- Go on again from the step that stopped, once the case is decided and the line "Seen" is true. In production a flag that went off starts its checklist again (T-2294).

## Member message
None while the steps go well. If a flag goes off after a person has an account: "Your account is not available in the app right now. We are working on it." · Channel: through the institution or a support reply. Say that money is safe only once finance has read the account at the bank.

## Verify it is over
- Staging: step 13 is done, and all four flags are on.
- Production: step 10's two nights are clean, and no case of the four kinds is open.
- On `/providers` the four flags are on, and the flags that stay off are off.
- `Last tested` on this page has the date of the staging run. The results are in the private Project docs.
