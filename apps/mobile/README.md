# apps/mobile

Expo app: member mode and funder mode. Screens M01-M34 and P01-P18 (Tab 2).

## Shape

- `app/` — expo-router routes. Each screen is a thin view over a view model; the default export
  builds the model from the app contexts, the named `*View` takes a model (tests and previews).
- `app/**/*.model.ts` — view models: plain objects over a `Store` (`src/model.ts`), driven by
  injected deps (API, authenticator, router, device, opener, clock). Tested without React.
- `src/api.ts` — narrow API surfaces per screen, bound to the `@zuz/sdk` client in `sdkApi()`.
  Screens never see `fetch` or vendor code. What the shell wires as `extras`: a client for a given
  token, the passkey step-up, the token renewal and the saved payment methods (not in the contract yet).
- `src/components/` — the Tab 2 component library on React Native primitives, themed from
  `@zuz/tokens` (light/dark, Dynamic Type, RTL for Hebrew).
- `src/i18n.ts` — en + he screen copy; `{placeholders}` are filled as text, never interpreted.
- Seams the root layout (`app/_layout.tsx`, T-0033) binds: `navigation.ts` (expo-router), `passkeys.ts`
  (WebAuthn on web, seeded passkeys in a development build; `native-passkeys.ts` on a phone), `linking.ts`
  (Linking), `session.ts` (install id in localStorage on web), `device.ts` (`native-device.ts` on a phone) and `push.ts` (`native-push.ts` on a phone; no push on web).
  Still to bind with the native build: `support.ts` (public contact numbers).

## Screens built

| Card | Screens | Route files |
| --- | --- | --- |
| T-0113 | M03 sign in / sign up (passkey first, OTP for sign-up and recovery), M04 invite | `app/(auth)/` |
| T-0713 | M25 club hub, M26 eSIM plans + checkout, M27 install, M28 usage | `app/club/` |
| T-0730 | M31 help hub, M32 emergency (one button that calls the emergency line) | `app/help/` |
| T-1006 | Assistants: grants, one-tap revoke, rate-limit copy | `app/settings/assistants/` |

## Emergency with no session (T-2137)

`/help/emergency` opens signed out and while a consent is owed: it shows the build's emergency number and asks the API for nothing.
Sign-in links to it from every step when the build has `EXPO_PUBLIC_EMERGENCY_PHONE`, and coming back keeps the step and what was typed.
A sign-in that finishes while it is open leaves the member on it, and going back leads into the app.
Every other help screen needs a session.

## Run it in a browser (T-0033)

The Expo project (`app.json`, `metro.config.js`, `app/_layout.tsx`) serves the app with Expo web against
the local demo stack (`docs/setup/demo.md`). Start that stack and seed it (`pnpm --filter @zuz/demo dev`,
then `pnpm --filter @zuz/demo seed`), then:

```sh
EXPO_PUBLIC_API_URL=http://localhost:3000 EXPO_PUBLIC_APP_ENV=development pnpm --filter @zuz/mobile web
```

On Windows PowerShell, set `$env:EXPO_PUBLIC_API_URL` and `$env:EXPO_PUBLIC_APP_ENV` first.

- Open <http://localhost:8081>. Signed out, the root layout routes to sign-in (the emergency screen excepted); signed in, to home.
- Both variables are read at build time and are required. `src/config.ts` refuses a non-`https` API URL
  unless the host is `localhost` (or `127.0.0.1`, `[::1]`). The demo API answers CORS for localhost
  origins only.
- **Development build** (`EXPO_PUBLIC_APP_ENV=development`): sign-in shows a strip of the seeded people
  (T-0032). Pick one, or open `/?persona=dana`, and "Sign in with passkey" signs with that persona's
  seeded passkey (`@zuz/ports/seeded`). No hardware key is needed.
- **Every other build** uses the browser's WebAuthn. The choice is made by the build alone: the bundler
  inlines `process.env.EXPO_PUBLIC_APP_ENV` and drops the development branch. An exported `prod` web
  bundle contains no persona and no seeded-passkey code. Nothing the API answers switches it.
- The install id that every passkey ceremony sends (T-0120) is kept in `localStorage` on web.
- The view models (`*.model.ts`) sit beside their screens under `app/` and are not routes: the router's list of screens
  (`src/router-context.js`) leaves them out. Every other file there is a screen, a layout or a `+` file.
- Known noise, development only: React Native Web logs "Invalid style property of direction" from a dependency.

## Native session store (T-1250)

On iOS and Android the token pair and the install id live in the platform secure store (`expo-secure-store`, pinned 58.0.3), through
`src/secure-session.ts` behind the same `Session` and `InstallIdStore` seams the web build uses.

- `src/native-bindings.native.ts` is the only file that imports a native module. Metro picks it on iOS and Android; Vitest and the web
  bundle resolve `src/native-bindings.ts`, which answers `undefined`, so `createRootDeps` keeps the in-memory session over `localStorage`.
  Import the seam without an extension (`../src/native-bindings`) or Metro cannot choose. Later native cards add their module to the same object.
- The pair is one JSON value under `zuz.session`; the install id is `zuz.installId` and survives sign-out. Every write is
  `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (no iCloud keychain sync, no restore onto another phone). Nothing is passed to `console` or an error message.
- Android: `app.json` adds the `expo-secure-store` plugin with `configureAndroidBackup: true`, whose backup rules keep the secure store out
  of Auto Backup, and `faceIDPermission: false` so no `NSFaceIDUsageDescription` is declared (nothing uses biometrics).
  `src/config.test.ts` fails if either option goes.
- Every operation on the session key runs in order (T-1251): a write made while a delete is pending waits behind it, so a late sign-out
  or bad-pair delete cannot erase a newer pair. With nothing pending, `signIn` still writes before it returns, and writes before the new access token is in memory.
- A stored pair that is not valid JSON or has no `refreshToken` is deleted at start. A good one is left alone and offered through `session.stored()` for the restore below.

## Native passkeys (T-1252)

`src/native-passkeys.ts` is the phone's `Authenticator` over `react-native-passkey` (pinned exactly, 3.6.2): iOS AuthenticationServices,
Android Credential Manager. It imports only types from the library; `native-bindings.native.ts` wraps the module (`passkey` in `NativeBindings`).

- The relying party is the build's own: `expectedRpId(appEnv)` is `zuzime.com` for `prod`, `app.zuzime.com` for `preview` (T-1253) and
  `staging.zuzime.com` for `staging` and `development`. A test reads `AUTH_RP_IDS` in `apps/api/src/config.ts` and
  `STAGING_WEBCREDENTIALS` / `PREVIEW_WEBCREDENTIALS` in `app.config.ts` and fails if they drift.
- Options whose `rp.id` (create) or `rpId` (get) is another host, or missing, are `NoPasskey` before the system sheet or the module is touched.
  Otherwise the server's options go to the module unchanged.
- The answer leaves as `PublicKeyCredential.toJSON()` (base64url, `type: 'public-key'`, `clientExtensionResults` an object).
- Dismissed sheet: `PasskeyCancelled`. Unsupported, no credential, no create option, bad configuration or a domain the OS refuses: `NoPasskey`.
  A create for an account that already has a passkey there: `PasskeyExists`, on web too (T-1747); a get never answers it.
  Anything else is an `Error` that names only the library's code, never the options, the response or the native message.
- `chooseAuthenticator` picks it when native bindings are present and the build is not `development`; web keeps the browser's WebAuthn.
  The step-up signs with whichever is chosen. The web bundle contains none of the library's code.

## Native push token (T-1255)

`src/native-push.ts` is the phone's `PushSource` over `expo-notifications` 58.1.9 (pinned exactly) and `expo-constants`. It imports only types
from them and takes each module as an argument; `native-bindings.native.ts` is the one file that imports the code (`push` in `NativeBindings`).
`src/push.ts` is the seam: `PushRegistrar` (`register(pushToken)`, `remove(accessToken)`) and `withPush(session, registrar, push)`, which
`createRootDeps` wraps around the session on a phone only (web has no push), so every sign-in and sign-out goes through it.

- After sign-in (and after a restored session at launch, T-1251) the app asks for notification permission once if it is undetermined, then
  gets the Expo push token with the EAS `projectId` and calls `registrar.register(token)` once. A permission granted earlier does not
  prompt again; a denial means no token, no call and no later prompt. A build with no `projectId` (no `eas init` yet) skips push with no
  prompt. Android creates the `default` channel once, before the first prompt. A sign-in while signed in (the refresh rotating the pair)
  registers nothing new.
- `signOut()` clears the session first (the member is signed out even offline), then calls `registrar.remove(accessToken)` with the access
  token held before the clear, best effort: a failure is swallowed. Nothing is removed when no token was ever fetched.
- A change of the device's push token (`addPushTokenListener`) fetches the Expo token again and re-registers while signed in; signed out it is ignored.
- Push is never on the sign-in critical path: the permission, the token and the registrar run after the session is set, and whatever they do
  is swallowed. No push token reaches a log, an error message or a route.
- The registrar is `api.push` (T-1258), bound through the SDK: `register(pushToken)` is `POST /me/push-token { pushToken }` with the client's
  current access token; `remove(accessToken)` is `DELETE /me/push-token` sent with the token it is given (a client made for that one token, `clientFor`),
  because the session is already cleared by then. A 401 or a network error on either is swallowed by `withPush`. `Platform.pushRegistrar` lets a test pass a fake.
- Known gap: the server's DELETE clears the device's token by device, not by push token, so a late removal from the old session can land after
  the new session's registration on the same device and clear it. Closing it needs the API to match on the push token (a recommendation for a later API card).
- APNs key and FCM credentials are a person's, set in Expo (`docs/setup/mobile-release.md` section 7).

## Native device facts (T-1254)

`src/native-device.ts` is the phone's `Device` over `expo-device` 58.0.5 and `expo-clipboard` 58.0.4 (pinned exactly). It imports only
types from them and takes each module as an argument; `native-bindings.native.ts` is the one file that imports
the code (`device` in `NativeBindings`), and `createRootDeps` uses it instead of `webDevice` when native bindings are present.

- `info`: `platform` from `Platform.OS`, `osVersion` and `model` from `Device.osVersion` and `Device.modelName`. Never `Device.deviceName`
  (the owner's own name for the phone). `esimCapable` is true only for `DeviceType.PHONE` (a tablet, an unknown type or no answer is false).
  The model name is the passkey's device label (`registerPasskey({ deviceName })`); web sends none.
- `clipboard.copy(text)` writes the text and never reads the clipboard; a module error rejects.
- `camera` is the code scanner and `contacts` the picker of one number (both below).
- `ua-parser-js` (a dependency of `expo-device`) is pinned to 0.7.41 by `pnpm.overrides` in the root `package.json`, because 0.7.42 was
  younger than 14 days when this was added; drop the override once 0.7.42 is older or `expo-device` moves on.

## Scanning a pay code (T-1922)

`src/scanner.ts` (`createScanner`) is the phone's `device.camera` over `expo-camera` 58.0.14 (pinned exactly); `components/ScannerSheet.tsx`
is its full-screen sheet, mounted by the root layout for a signed-in member. `native-bindings.native.ts` is the one file that imports the
module, so the web build has neither the module nor the sheet.

- The permission is asked for on a press of Scan, never at launch. Refused, once or for good, answers `denied`.
- QR codes only; the first code closes the sheet. Close, Android back, the app going to the background and the sheet leaving the tree
  answer `cancelled`; a camera that fails or does not report ready in 10 s answers `unavailable`. A second call gets the first one's answer.
- No picture or video is taken or kept, and a code's content is not logged.
- The camera text is in `app.json` (plugin), its Hebrew in `locales/he.json`; no microphone text or recording permission.
- `barcode-detector` (the module's web-only dependency) is held at 3.2.5 by the lockfile and is in no bundle of this app.
- A build with the camera permission goes to the stores only together with switching `p2p.scanCode` on.

## Picking a contact's number (T-1923)

`modules/contact-picker` is a local Expo module with one function, `pickPhone()`, and `src/native-contact-picker.ts` maps it to the phone's
`device.contacts`. iOS shows `CNContactPickerViewController` with phone numbers only; Android sends `ACTION_PICK` on the phone-number
list and reads the one chosen row. Neither has access to the address book or asks for a permission, so there is no contacts prompt.

- The answer is one number and its display name. Close, a swipe down and a row without a number answer `cancelled`; no screen or app to
  show the picker answers `unavailable`; on Android a chosen row that cannot be read answers `cancelled`. A second call gets the first one's answer.
- On Android, a picker that is gone without an answer is `cancelled` 3 s after the app is in front again.
- Nothing is kept or logged. The web build has no picker, and the button shows only while `p2p.contactPick` is on.
- `mobile-build.yml` compiles the Swift and the Kotlin; before the flag is switched on, a person checks an iPhone and an Android phone.

## Restoring and refreshing the session (T-1251)

`src/session-refresh.ts` (`createSessionRefresher`) is wired by `createRootDeps` when the native secure store is present; web keeps
`memorySession` and restores nothing.

- Launch: `deps.restore` reads the stored pair. A still-valid access token signs in with no network call; one past `accessExpiresAt`, or
  within 60 s of it, makes one `refreshToken` call (the refresh token as bearer, `{ deviceId: <install id> }`) and signs in with the new
  pair. The root layout holds the screen covered and makes no redirect until `restore` settles.
- The SDK's `getAccessToken` is the refresher: a call within 60 s of expiry refreshes first, single-flight (ten concurrent calls, one refresh).
- A refused refresh (401 or 403, including reuse of a rotated token) signs the member out and deletes the stored pair; the install id stays.
  A network error or 5xx keeps the stored pair and leaves this launch signed out (next launch retries); a signed-in session waits 30 s
  before it tries again. Nothing loops.
- The rotated refresh token is stored before the new access token is in memory. No token goes to `console`, an error or a route.

## Deep links (T-1256)

`app/+native-intent.tsx` is expo-router's `redirectSystemPath`: every URL the system opens the app with (the `zuz` scheme, or
`https://zuzime.com`) goes through `systemPathFor` in `src/deep-links.ts`, which answers from an allowlist and otherwise `/` (home,
where the guard decides). It never logs a URL, path or token. The router reads the export by that name (`src/native-intent.test.ts`).
The development client's link (`zuz://expo-development-client/?url=…`) is acted on by the launcher in native code; the app it opens
answers it `/`.

- `/invite?token=…`, `/link?token=…` and `/join?token=…` (route groups such as `(auth)` are not in a URL) and `/connect/<id>` (id percent-encoded).
- A request link `https://zuzime.com/r#<token>` answers `/`: the token never enters a route or query string. The link holder (T-1136)
  reads the full URL from `Linking`. `zuz://r#…` is not a request link.
- Anything else (unknown path, other host, `http:`, userinfo, a port, a malformed or over-2 KB URL) answers `/`.
- The link host is `zuzime.com` for every build.

## A phone's language (T-1931)

The app speaks Hebrew or English. On a phone `src/device-language.ts` reads React Native's own modules (Android
`I18nManager`'s `localeIdentifier`; iOS `Settings`, the first of `AppleLanguages`), so on an iPhone a language
picked for this app in the settings wins over the phone's own. `he` and `iw`, with any region, are Hebrew. A browser uses `navigator.language`. It is read at
start. The layout direction is the platform's, from the first start.

## Tests

`pnpm --filter @zuz/mobile test` runs the view-model tests on Node and screen smoke tests
through react-native-web in jsdom (`// @vitest-environment jsdom`). The Maestro rows of
TST-AUTH-001 and TST-ESIM-001 need an Expo dev build and a phone; they are not in the repo yet
(the Expo project config and the Maestro flows come with the first dev build).
