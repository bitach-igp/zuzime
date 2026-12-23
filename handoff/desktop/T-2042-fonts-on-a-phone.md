Task: T-2042 · Branch: claude/t-2042-fonts · Needs: device
Why: the fonts are built into the app, and the cloud has no phone.
Steps (from repo root, PowerShell on Windows):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. cd apps/mobile
4. npx eas-cli build --profile development --platform android
5. Install the build on the phone from the link the command prints, then: npx expo start --dev-client
6. With the phone in English, open the app and screenshot the sign-in screen. Set the phone to Hebrew, open it again and screenshot.
7. If an Android 9 phone or emulator is at hand, repeat step 6 on it. If an iPhone is set up, repeat steps 4 to 6 with --platform ios.
Expected: English text is in Inter (not the phone's own font), Hebrew text is in Rubik (rounded corners on the letters); titles are clearly bolder than body text with no smeared, made-up bold; nothing is clipped; the app starts without a crash.
Report back: the screenshots, the phone model and its Android version. If EAS asks for a sign-in, write Blocked.
