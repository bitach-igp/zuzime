# RUN-19 The first non-profit on US banking and per-diems
Owner: engineering lead for the release, with two Zuz admins and Zuz compliance · Severity: SEV3 (a planned change; a problem found on the way takes the severity of its own runbook) · Last tested: never
Alert: none pages it. It starts when the first non-profit is ready to be set up in an environment.
Related: REQ-INS-022, REQ-INS-026, REQ-INS-028, REQ-INS-029, REQ-INS-031, REQ-WAL-002, REQ-ADM-002; flags `institutions.usBankingRecon`, `institutions.usBanking`, `wallet.perDiem`, `phase1.joinPage`, `institutions.perDiemFunding`; ports `InstitutionBankingPort`, `MemberAccountPort`, `MemberCardPort`; RUN-03, RUN-09, RUN-14, RUN-18

This page is an order, what is seen when a step worked, and where to stop. Staging goes first, from step 1 to step 13, then production. The next step starts only when the line "Seen" of the step before it is true.

- A flag is changed on its page in the admin console, `/providers`, then the flag. In production one admin proposes and a different admin approves. In staging the same admin may do both, as two separate steps. Proposing and approving each take a passkey.
- These stay off in both environments: `wallet.enabled`, `p2p.enabled`, `wallet.perDiemLoads`, `funding.ach`, `institutions.money` and every shekel flag.
- What a flag's trigger asks of a person outside this repository is answered in the private Project docs. So are the values of an environment and the results of a run: write none of them here, in a card or in a pull request.
- An institution's id is the last part of the address of its page in the admin console, after `/institutions/`. A person's party id is on their page under `/customers`, at "Party id"; search there by phone or name.
- Name an institution or a person by id. No name, phone, email, date of birth or account number goes in `#incidents`, a reason or a note.

## First five minutes
Reading only; nothing here changes anything.
1. Say in `#incidents`: RUN-19, the environment, the step, who drives and who the second admin is.
2. Check that two admins are active on `/team` (RUN-14).
3. For each card that the step names, read its STATUS line in `specs/tasks/` and check that its merge is in the release that runs in the environment. A card under `infra/` is also applied there.
4. On `/providers`, check that the flags of the later steps are off.
5. On `/ops?status=open`, check that no case of the kinds under "Stop and go back" is open.

## Staging, in order
Needs T-2279, T-2280, T-2290, T-2298, T-2299, T-2304, T-2305, T-2308, T-2310, T-2311, T-2319, T-2320 and T-2346 deployed, with the institution's market set (T-2299). Every person is a test person with made-up details.

1. **The bank.** The bank is chosen with the sandbox binding, and its secrets are loaded (`docs/setup/deploy.md`, `docs/setup/secrets.md`). The jobs of T-2298 cover the institution's market. `PERDIEM_TEST_ENROLMENTS` is not set.
   Seen: the API and the worker start, and the smoke test of the deploy is green.
2. **The books.** Engineering runs the read-only SQL check of RUN-18.
   Seen: it answers 0 and 0.
3. **US banking.** T-2308, the US account screen, is deployed. Turn on `institutions.usBankingRecon`, the flag of the nightly reconciliation alone. It stays on from here. Turn on `institutions.usBanking`. Wait for `us-banking-recon`, which starts at 03:00 Israel time.
   Seen: both flags' pages say on. By 06:00 the run has finished, and `/ops?kind=recon_break&status=open` lists nothing. No institution has an account yet, so this night shows that the job runs, and no more.
4. **The institution and its staff.** An admin creates the institution on `/institutions/new`, choosing United States (payments in dollars) at "Country it is registered in". On its Staff page an admin adds one person as admin and one as finance, each by the party id of the Zuz account they already have. A person with no Zuz account first makes one in the app. A different Zuz admin approves each of the two roles. Write down the institution id for step 6: the institution id is the last part of the address of its page.
   Seen: both people are active with their role, no grant is open, and each of them can sign in to the institution console.
5. **KYB.** On the institution's KYB page compliance adds the people and records the checks. Before the decision each control person has one of two things: an approved T2 identity check of their linked Zuz account (T-2310), or the bank's own identity check, recorded by compliance (T-2311, T-2346). Either is enough.
   For the T2, the person makes the check themselves in the app, with "Verify now" on Home, and it can take a business day, so ask for it when step 4 starts. The engineering lead says how a check is decided in the environment.
   For the bank's check, compliance fills in "Record the bank’s identity check" on the KYB page once the bank says that it passed: the person, the bank's reference if there is one, and where the evidence is kept. No document and no document number is entered. The record counts until the next decision about the institution, whatever it is, so a new one is made after a decision that asks for more information.
   Then compliance decides.
   Seen: for each control person the KYB page shows the tag T2, or a bank's identity check that "counts for the next approval". The page says "Nothing blocks an approval" before the decision, and the outcome approved after it. A high risk also has its second reviewer.
6. **The bank application.** Choose first between the bank's own form and T-2257's setting, which attaches an account that already exists in the bank's sandbox. For the setting, engineering puts the institution id of step 4 and the account holder's id at the bank in `US_BANKING_SANDBOX_LINK` (the variable `us_banking_sandbox_link`, `docs/setup/sandbox-contracts.md`), runs a deploy and waits until it is green. Nobody presses start before that: the setting acts only on an institution that has nothing linked. Then in the institution console the institution's admin opens `/us-banking` and starts the application under the institution's own US entity.
   Seen: the US bank account page says approved and shows the account's balance.
7. **The per-diem.** Turn on `wallet.perDiem`, and no other wallet flag.
   Seen: the flag's page says on, and every other wallet flag is off.
8. **The join page and one person.** Turn on `phase1.joinPage`. On `/roster/join` the institution's staff add one person and open the link, and the person's details are sent from it. A finance or admin person presses Approve, which adds the person to the roster and opens the account with its card.
   The phone number is the one that the person will sign in with, and the phone that gets the code is at hand in step 9.
   Seen: the request is approved, the person's page says that the per-diem account is open, and no case of the kinds under "Stop and go back" opened.
9. **The person signs in.** T-2319, which looks for the card again after the open, is deployed. The approval made the person's account with no passkey, so the first sign-in goes through account recovery, and the person does not create an account. In the app they press "Can't use passkey?", enter the phone number of step 8 in international format, starting with + and the country code, press "Send code", enter the 6-digit code and press "Create passkey". Later sign-ins use that passkey. Without T-2302 and T-2303 deployed, this puts a 24-hour hold on the account: wait it out before this step's card actions. The person opens the account in the app, freezes the card and unfreezes it.
   Seen: the account and its card are shown, the card reads Frozen, then Active.
10. **Money in the home account.** The institution's US account holds sandbox money for the first allowance. No page of Zuz puts it there, and the institution's staff do nothing. Someone in engineering with access to the bank's sandbox sends it, inside the bank's sandbox, from another test account of ours (`docs/vendors/crowded/README.md`, question 45). An account attached by T-2257's setting may hold enough already.
    Seen: `/us-banking` in the institution console shows a balance of at least the amount of the allowance.
11. **Funding.** T-2320, the nightly match of a per-diem credit to its transfer, is deployed. Turn on `institutions.perDiemFunding`. In the institution console, on `/allowances`, finance makes a one-time schedule with the smallest amount that the form takes. A schedule pays every active beneficiary of the institution, and there is one. Before the run, check that Preview shows one beneficiary and that amount. Then press "Run with passkey" once.
    Seen: the run says one beneficiary paid, and the person's account shows the credit once. After a reload of both pages it is still there once.
12. **The night after.** Wait for one night of `us-banking-recon` after the funding (which night: item 4 of "What a clean night has read").
    Seen: the run has finished by 06:00 Israel time, and `/ops?kind=recon_break&status=open` lists nothing. "What a clean night has read" shows that the run read the institution and matched the allowance.
13. **Off and on again.** Turn each flag off and on again once, in the reverse order: `institutions.perDiemFunding`, `phase1.joinPage`, `wallet.perDiem`, `institutions.usBanking`. Leave `institutions.usBankingRecon` on. Look at the app and the institution console each time a flag is off.
    Seen: with a flag off its own screens answer that they are not available, with no error page. With it on again the same account, card and balance are back, and nothing was paid twice.

## Production, in order
Production starts when every step of staging is done, the clean night after its funding included. No step starts before the cards it names are merged and deployed, and applied where they are under `infra/`.

1. **The checklist.** T-2294, T-2295 and T-2296 are deployed. From here each flag goes on only with its gates signed off on its page and with two admins.
   Seen: the page of `institutions.usBanking` lists its gates, and offers no switch-on while one of them is not signed off.
2. **The base.** T-2187 (the addresses), T-2298, and T-2299 with the binding `live` and its approval recorded (REQ-INS-028). The secrets are loaded. Engineering runs the read-only SQL check of RUN-18.
   Seen: the API and the worker start, the smoke test of the deploy is green, and the SQL check answers 0 and 0.
3. **US banking.** T-2308 is deployed. Turn on `institutions.usBankingRecon`, which stays on from here. Turn on `institutions.usBanking`. Wait for one night of `us-banking-recon`.
   Seen: the night is clean, as in step 3 of staging.
4. **The institution.** T-2310, T-2311 and T-2346 are deployed. The institution, its staff and its KYB are done as in steps 4 and 5 of staging, with the T2 approved or the bank's check recorded for each control person before the decision. T-2257's setting is not used in production. Then its admin starts the application on `/us-banking`, under its own US entity and through the bank's own form.
   Seen: KYB is approved. The US bank account page says approved; until it does, step 5 does not start.
5. **The per-diem and its card.** T-2279, T-2280, T-2290, T-2302 and T-2303 are deployed, and an app build with T-2303 is in the stores. T-2292 comes before any holder of 14 to 17, and is a prerequisite of this step; it is built on T-2291, which is deployed with it. The SQL check of RUN-18 is run again. Turn on `wallet.perDiem`, and no other wallet flag.
   Seen: the SQL check answered 0 and 0 before the switch-on, the flag's page says on, and every other wallet flag is off.
6. **The join page.** T-2297 and T-2300 are deployed with the cards of step 5, and last T-2317, which lets the flag act in production. Only after T-2317 is deployed: Turn on `phase1.joinPage`.
   Seen: `/roster/join` opens for the institution's finance and admin staff.
7. **One person.** T-2319 is deployed. The institution adds one person, approves the request and opens the account. The person signs in with the app from the store and the phone number that the institution approved. With T-2302 and T-2303 the first sign-in also asks for their date of birth; it does not start with creating an account.
   Seen: the per-diem account is open, and the person sees the account and its card.
8. **Money in the home account.** T-2309 is deployed: with it the institution's finance staff reach the details that they send dollars to. The institution puts money for the first allowance into its own US account.
   Seen: `/us-banking` in the institution console shows a balance of at least the amount of the allowance.
9. **Funding.** T-2304, T-2305 and T-2320 are deployed. Turn on `institutions.perDiemFunding`. Start with the smallest amount, as in staging: finance makes a one-time schedule with the smallest amount that the form takes. Before the run, check that Preview shows one beneficiary and that amount. Then press "Run with passkey" once.
   Seen: the run says one beneficiary paid, and the person's account shows the credit once.
10. **More people.** Wait for two nights of `us-banking-recon`, then add the next people as in step 7.
    Seen: both nights are clean, as in step 12 of staging, "What a clean night has read" shows for each that the run read the institution, the first night after the funding of step 9 shows its allowance with `matched` true (which night: item 4 of "What a clean night has read"), and no case of the kinds below is open.

## What a clean night has read
A night with no case is clean only when the run read the institution. A run covers the institutions of the worker's markets whose own US account the bank approved before 03:00, and it reads the day before. Engineering checks four things.

1. **The markets.** Where one market's services are built, the worker's `INSTITUTION_MARKETS` contains `US` (`docs/setup/secrets.md`, T-2299). Where the services of both are built, it is not set, and the worker of the market `US` covers the institution.
2. **The run.** In the worker's log the line `job_ran` of that night with the job `us-banking-recon` has no `skipped`. A line with `flag_off` read nothing: both flags were off at 03:00. That night does not count; see that `institutions.usBankingRecon` is on, and wait for the next one.
3. **The institution.** Run the SQL below, as a role that may read these tables. The first answer has a row with the institution's id and the market `US`, with a time before the run started. The second has the run of that night, finished before 06:00 Israel time.
4. **The allowance**, on the night after a funding: the first run that starts after the Israel day of the funding has ended. A funding between 00:00 and 03:00 Israel time is read by the run of the next date, not by the one a few hours later. The third answer has the row of the allowance with `matched` true: the run found its debit in the institution's account.

```sql
begin transaction read only;
-- the institutions that a run reads, and since when
select e.institution_id, i.market, e.at
from (select distinct on (institution_id) institution_id, status, shares_platform_account, at
      from org.institution_us_banking_event order by institution_id, seq desc) e
join org.institution i on i.id = e.institution_id
join ops.external_ref x on x.entity_type = 'institution_us_banking' and x.entity_id = e.institution_id
where e.status = 'approved' and not e.shares_platform_account;
-- the last runs
select job, run_date, started_at, finished_at from ops.job_run
where job like '%:us-banking-recon' order by run_date desc, job limit 4;
-- the allowances, and whether a run matched each to its debit
select t.id, t.state, t.created_at, w.value is not null as matched
from ops.transfer t
left join ops.workflow_marker w on w.kind = 'us_recon_allowance' and w.subject_id = t.id and w.seq = 0
where t.kind = 'allowance' and t.note like 'pda1:%' order by t.created_at desc limit 20;
rollback;
```

When one of the four is not so, the night does not count: the next step waits, and the engineering lead finds the cause first.

## Stop and go back
An open case of one of these kinds stops the next step until it is decided. Each is on `/ops?status=open`, with a hint that says how to decide it.

| Kind | Where to go |
|---|---|
| `per_diem_open_unconfirmed` | the case's hint; RUN-18 when the phone number is the cause |
| `perdiem_owner_rejected` | the case's hint |
| `per_diem_credit_stuck` | the case's hint, with finance; the payment is never sent again under a new key |
| `recon_break` | RUN-03, and RUN-09 for the US account |

- Stop too when what is seen differs from the line "Seen", or when the SQL check answers anything but 0 and 0.
- To go back, turn off the flag of the last step first, then the one before it: `institutions.perDiemFunding`, `phase1.joinPage`, `wallet.perDiem`, `institutions.usBanking`. Before the last one, check that `institutions.usBankingRecon` is on; if it is off, turn it on first. Leave it on: the nightly reconciliation runs while either of the two flags is on, and each night reads the day before once. Turning a flag off takes two admins and no gate.
- After going back, look at the next nights as in "What a clean night has read", until no payment is under way and finance has read the account at the bank.
- Turning a flag off strands no payment that has started: it ends on its own rail. An open account stays open, and its money stays at the bank.
- Nobody edits a row by hand. A money correction is a reversing journal with two approvals (RUN-03).
- Go on again from the step that stopped, once the case is decided and the line "Seen" is true. In production a flag that went off starts its checklist again (T-2294).

## Member message
None while the steps go well. If a flag goes off after a person has an account: "Your account is not available in the app right now. We are working on it." · Channel: through the institution or a support reply. Say that money is safe only once finance has read the account at the bank.

## Verify it is over
- Staging: step 13 is done, and `institutions.usBankingRecon` and the four flags of step 13 are on.
- Production: step 10's two nights are clean, and no case of the four kinds is open.
- On `/providers` `institutions.usBankingRecon` and the four flags are on, and the flags that stay off are off.
- `Last tested` on this page has the date of the staging run. The results are in the private Project docs.
