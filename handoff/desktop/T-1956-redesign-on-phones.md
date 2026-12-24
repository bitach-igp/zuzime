Task: T-1956 · Branch: claude/t-1956-redesign-sweep · Needs: device
Why: a browser shows no native mirroring, safe areas, native gradients or shadows, phone text size or screen reader words.
Steps (from repo root, PowerShell on Windows):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. In a second window, from the repo root: node tools/screenshots/stack.mjs   (a local stack with the seeded people; leave it running until the end)
4. Note the PC's address on the home network (ipconfig, the Wi-Fi IPv4 address). The phones must be on the same network. Do not write the address into any committed file.
5. cd apps/mobile
6. $env:EXPO_PUBLIC_API_URL = "http://<that address>:3000"; $env:EXPO_PUBLIC_APP_ENV = "development"; npx expo start --dev-client --scheme zuz --port 8082
7. On an Android phone and an iPhone with the installed development build (docs/setup/mobile-release.md, "Starting a development build on a phone"), open it from the QR code, choose Dana Example in the development bar and sign in.
8. Take pictures of: sign-in (signed out), Home, Settings, Send at the amount step (Pay, Send, the number +15555550102, the five answers, then type 50) and the confirm sheet. Do not press Send.
9. Take each in light and in dark, then at the phone's largest text size, then with the phone in Hebrew.
10. With VoiceOver (iPhone) and TalkBack (Android): swipe through Home and through the amount step and write down what is said.
11. Stop both windows with Ctrl-C.
Expected: on the balance card the gradient, the two facets and the rounded corners are drawn and nothing bleeds past a corner; the shadows show on the card and the main buttons; nothing sits under a notch or the home indicator, top or bottom; on the amount step the keyboard covers neither the amount nor Continue; at the largest text size nothing is cut, overlaps or breaks inside a word and the last button can be reached; Hebrew mirrors, numbers stay left to right and the sign stays with its number; the screen reader says the balance with its currency, each action by name and the typed amount once.
Report back: the pictures and one line for each point that differs, with the phone model and its system version. The pictures show the seeded persona only. If a phone or a sign-in is missing, write Blocked.
