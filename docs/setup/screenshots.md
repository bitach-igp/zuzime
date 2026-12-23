# Re-taking the committed screenshots (T-0073)

The pictures under `handoff/done/*.png` are evidence for cards (what the member app, the institution console and
the admin console looked like when a card was checked in a browser). After a redesign they go stale, so one script
re-takes all of them from the running product, and one manifest says what each picture is.

- `tools/screenshots/manifest.json` lists every png: the card that first made it, the app, the persona, the route,
  the locale, the viewport, the theme and the state it shows. `status` is `recorded` (the script re-takes it) or
  `not-retaken` (with a `reason`).
- `tools/screenshots/manifest.test.mjs` (part of `pnpm test`) fails when a png under `handoff/done` is not in the
  manifest, or an entry has no file. Adding a screenshot therefore means adding its entry, and a scenario in
  `record.mjs` that takes it.
- `tools/screenshots/record.mjs` starts the stack, drives it with Playwright's Chromium and writes each image under
  its existing file name, so the cards that link them stay valid.
- `tools/screenshots/stack.mjs` starts the stack alone, for trying a flow by hand.

## Run it

Needs Node 22, the workspace installed (`pnpm install`), and Playwright with its Chromium on `NODE_PATH` (the
repository does not install one: `require('playwright')` must resolve). Ports 3000, 3100, 3200, 4010, 4099 and 8081
must be free. No Docker is needed: the stack is the T-0031 process on an in-memory database
(`apps/demo/src/record/stack.ts`, the one the T-0920 recordings use), seeded by T-0032 and T-0034.

```sh
node tools/screenshots/record.mjs
```

It starts the demo process, the member app's web build (T-0033), the admin console (T-0919) and the institution
console (T-0608), re-takes every entry, stops them, and then checks that every `recorded` entry was taken and nothing
else was. It takes about ten minutes, most of it `next dev` compiling. Options:

| Option | Meaning |
|---|---|
| `--only a,b` | only the scenarios named (ids in `SCENARIOS`); later scenarios can need the state earlier ones leave |
| `--out <dir>` | write the images there instead of `handoff/done` |
| `--attach <logDir>` | use the stack `node tools/screenshots/stack.mjs` left running (its `staff.json` holds that run's throwaway key) |

## How the pictures are made

- `deviceScaleFactor: 2`; the viewport is the entry's, in CSS pixels. Console pages are taken full page.
- Light theme and English only, except `T-0610-hebrew.png` (Hebrew, right to left): the originals showed no other
  variant. A dark or Hebrew variant of a picture is a new manifest entry with a suffixed name, taken by a new
  scenario.
- The scenarios run in order on one stack, because state carries on: Dana's purses, the yeshiva's account, the
  clock (the payouts scenario moves it 24 hours). Dana's Home is taken first, with her seeded $500.00.
- Persona sign-in uses the seeded passkeys (the development build's persona bar, the console's local persona
  buttons). Data a screen needs is made through the API as the people who would make it: Zuz finance records and
  approves a deposit, Rivka makes the allowance schedules and the fees, Noa pays one, Shimon decides payouts.
- Next's development badge is hidden by an injected style; it is not part of the product. Page errors are printed.
- The member app opens each screen with an in-app route change (no reload, so the session stays), the way the
  T-0920 recordings do. In this script's run the browser stayed blank at `/` after the passkey sign-in, so the script
  goes to `/home` itself. This was observed in this script's run and not reproduced elsewhere (the T-0920 recorder
  does not need the workaround on main). Nothing in the app was changed.
- Before every shot the page text is checked for a token-shaped string or a 13 to 19 digit run; the shot is refused
  if either is there. Accounts show masked (`•••• 9999`).

## What cannot be re-taken

- `T-0612-bad-iban.png` (T-0612, a payout refused for an IBAN that fails its checksum). Since T-0625 the new-payout
  form asks only for an amount and a reference: every payout goes to the institution's own verified account, so
  there is no IBAN field to get wrong. The file is the pre-redesign picture, kept so the T-0612 link resolves;
  the manifest marks it `not-retaken`.

Other states changed with the product, not only the paint: the payouts pictures now show the institution's own
account as the payee, and the cooling-off, second-approver and decided states are reached with that account.

## Store screenshots (T-1263)

`tools/screenshots/store.mjs` takes the phase 1 store pictures, in English and Hebrew, at the store sizes. It is a
separate script from `record.mjs`: it drives a built member web build (not the demo stack), and its pictures are the
web build of the app (react-native-web). H accepts them or replaces them with device captures (owner question).

```sh
STORE_PHONE=<phone> STORE_OTP_CODE=<code> node tools/screenshots/store.mjs --base <web build URL> --api <API URL> --out <dir>
```

- Needs Node 22 and Playwright with its Chromium (as above), a web build of the staging app (no development persona
  bar), and a phone number that can receive the one-time code. The code is read from `STORE_OTP_CODE` and the phone from
  `STORE_PHONE`: never arguments, never printed. The code is single use, so a run signs up one fresh account, makes its
  passkey with Chromium's virtual authenticator (CDP `WebAuthn`), and reuses that passkey for the Hebrew pass.
- `--base` and `--api` must be an `https` URL that is not on `zuzime.com` (the apex, `api`, `www`, `app` and every
  other subdomain are refused), except `staging.zuzime.com` and its subdomains (`app.staging...`, `api-il.staging...`),
  or `http://localhost`. `--api` is validated for safety only: the script never contacts it (the web build already
  knows its API); it is there so a production API URL cannot be passed by mistake. It writes only under `--out` (never `handoff/done`) and never commits.
- Sizes (`store-lib.mjs`, the one place to change them): iPhone 6.9-inch 1320x2868 (CSS 440x956 at 3x), 6.5-inch
  1242x2688 (414x896 at 3x), Android phone 1080x1920 (360x640 at 3x). No iPad size: `supportsTablet` is false in
  `apps/mobile/app.json`. The sizes each console requires are to be verified before upload.
- `store-manifest.json` lists each screen in both languages (sign-in, consent, profile step, the intent choice, Home,
  request link, invite, Help, Close account) and writes `{locale}/{size}/{nn}-{screen}.png`. Sign-in is taken signed
  out; the other screens by an in-app route change after sign-in.
- Before every shot the page is refused if its text or DOM has the development persona bar, a seeded persona's name
  (read from `apps/demo/src/personas.ts`), "simulator", "sandbox", "demo", "test environment", a staging label or host,
  a token-shaped string, a 13 to 19 digit run, or the run's own `STORE_PHONE` (also digits only). Everything but
  the staging label is checked in the page text and in the DOM too (aria-label, title, alt, hidden elements; scripts and
  styles are stripped first). The staging label is text only, because a staging build's DOM names its host in links. A shot of the wrong pixel size is refused too.
- The committed set lives under `apps/mobile/store/screenshots/` and comes only from the staging run (T-1264), which
  turns manifest entries from `planned` to `recorded`. `store.test.mjs` (part of `pnpm test`) checks that every recorded
  entry has its file at the exact pixel size and that no other png is there.

## Not here

The Hebrew device-matrix pass on real devices (T-0013, T-0058), changing any UI, and screens that need a vendor
sandbox.

## Checking a screen against the design

`look.mjs` (T-1940) takes any screen of the member app in any mix of mode, language, width and text size, to hold
beside the design: `tools/screenshots/design/approved.png` (Home light, Settings, Send and Home dark, with invented
people and amounts). Run `pnpm --filter @zuz/tokens build` once first; without it a console answers 500 and the stack
does not start.

```
node tools/screenshots/look.mjs --screens home --out /tmp/look
node tools/screenshots/look.mjs --screens home,settings --modes light,dark --locales en,he --widths 390,320 --text 1,2 --out <dir>
```

| Option | Default | |
|---|---|---|
| `--out <dir>` | required | outside every checkout of the repository: these pictures are not committed and are not in the manifest |
| `--screens` | every screen | keys from `look-screens.json` |
| `--modes`, `--locales` | `light,dark`, `en,he` | |
| `--widths`, `--text` | `390,320`, `1,2` | a picture is 844 high at 2x; `--full` makes it as high as the screen scrolls |
| `--attach` | off | use the stack that `node tools/screenshots/stack.mjs` left up, so that several runs share one start. Only your own checkout's: it serves that checkout's code |

A file is `<screen>-<locale>-<mode>-<width>-<text>.png`. `NODE_PATH` is not needed: Playwright is `apps/demo`'s.

Without `--attach` the run stops when one of the stack's ports is already answering: it would picture that stack's code.
Two `look.mjs` runs started together are told apart by a lock on the port below the ready port (4098). `stack.mjs` and
`record.mjs` take no lock and do not look at the ports, so do not start one of them while a run is starting.

Ctrl-C, SIGTERM or a closed terminal stops the stack at any moment of the run, also while it is starting.

The run exits 1, after taking the rest, when a screen scrolls sideways (the picture is still written), shows something like
a token or a card number, does not show its test id, sends the member on to another screen, or shows an error or off
state (a test id ending `-error`, `-unavailable`, `-gone`, `-not-found` or `-problem`, or `screen-*-off`) that its entry
does not ask for. A screen with no picture leaves none: one of the same name from an earlier run is removed. An error
banner with no test id is not seen, so look at the pictures.

`look-screens.json` lists each screen: `key`, `persona`, `route`, `wait` (the test id to wait for; a `*` at the end
matches the start), and where needed `steps` (`{"fill": id, "value": text}` or `{"click": id}`), `opens` (the route a
step leads to), `shows` (error or off test ids the seeded data gives this screen), `"signedIn": false`, `"skip"` (why the
seeded data cannot show it) and `"from": "T-NNNN"` (skipped while the app has no file for the route; from then on it fails
like any other).

Large text is an imitation: react-native-web has a fixed font scale, so the tool doubles the computed size and line
height of the text once. It shows how a layout wraps; a phone's own setting is checked on a phone (T-1956). The same
holds for Hebrew fonts: the pictures use the machine's.
