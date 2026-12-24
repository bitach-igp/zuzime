Task: T-1956 · Branch: claude/t-1956-redesign-sweep · Needs: device
Why: a browser shows no native mirroring, safe areas, native gradients or shadows, phone text size or screen reader words.
Steps (from repo root, PowerShell on Windows):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. In a second window, from the repo root: node tools/screenshots/stack.mjs   (a local stack with the seeded people; leave it running until the end)
4. Connect an Android phone with the installed development build (docs/setup/mobile-release.md, "Starting a development build on a phone") by USB, with USB debugging on, and check that `adb devices` lists it.
5. adb reverse tcp:3000 tcp:3000; adb reverse tcp:8082 tcp:8082   (the phone's localhost then reaches the PC; the app takes plain http on localhost only)
6. cd apps/mobile
7. $env:EXPO_PUBLIC_API_URL = "http://localhost:3000"; $env:EXPO_PUBLIC_APP_ENV = "development"; npx expo start --dev-client --scheme zuz --port 8082 --localhost
8. On the phone, open the installed app and enter the server http://localhost:8082 (or press a in the Expo window). Choose Dana Example in the development bar and sign in.
9. Take a picture of sign-in (signed out), Home and Settings.
10. Take the amount step: open Pay, press Send, type the number +15555550102 and continue. On "Who is this for?" answer: name Avi; they are: Other; connection to Israel: A friend studying in Israel this year (demo); basis: Something else; organization: Camp Zuz Fund (demo). Press Next, choose Dollars, type 50 and the note Shabbat groceries, and take the picture with the keyboard up.
11. Press Continue and take a picture of the confirm sheet. Do not press Send.
12. Take each of these in light and in dark, then at the phone's largest text size, then with the phone in Hebrew.
13. With TalkBack: swipe through Home and through the amount step and write down what is said.
14. Stop both windows with Ctrl-C, then: adb reverse --remove-all
Expected: on the balance card the gradient, the two facets and the rounded corners are drawn and nothing bleeds past a corner; the shadows show on the card and the main buttons; nothing sits under a notch or the navigation bar, top or bottom; on the amount step the keyboard covers neither the amount nor Continue; at the largest text size nothing is cut, overlaps or breaks inside a word and the last button can be reached; Hebrew mirrors, numbers stay left to right and the sign stays with its number; TalkBack says the balance with its currency, each action by name and the typed amount once.
Report back: commit the pictures in the folder handoff/done/T-1956/ (not directly in handoff/done/, where every PNG must be listed in the screenshot manifest), and one line for each point that differs, with the phone model and its system version. The pictures show the seeded persona only. If the phone, adb or a sign-in is missing, write Blocked.

## Blocked
Needs a physical Android phone with the development build, USB debugging and TalkBack; adb is not installed on the PC and no phone is attached, so none of the steps can run. Needs Zvi by hand. (2026-12-24, desktop checker)
