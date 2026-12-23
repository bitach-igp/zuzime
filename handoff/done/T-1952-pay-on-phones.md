Task: T-1952 · Branch: claude/t-1952-pay-look · Needs: device
Why: a browser shows no native mirroring, safe areas, phone text size or screen reader words for the new Pay screens.
Steps (from repo root, PowerShell on Windows):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. Use the installed development build on an iPhone and an Android phone, signed in as the seeded persona, and open: Pay, Who is this for,
   the confirm sheet (ready, and with a long amount), Requests, Split a bill, My pay code, Request money.
4. Take each in light and dark, then at the largest text size, then in Hebrew.
5. With VoiceOver and TalkBack: on Requests move to Pay and Decline of one request; on Pay move to the Requests row; on Request money type
   a number of nine digits.
Expected: nothing is cut or overlaps and the last button can be reached; Hebrew mirrors and numbers stay left to right; the large amount of
the confirm sheet is on one line; Pay and Decline say who asks and how much; the Requests row says how many wait; the grouped amount is
under the input.
Report back: the pictures and one line per point that differs. The pictures show the seeded persona only.

## Blocked
Not run (2026-12-23, desktop checker): the steps need a physical iPhone and Android phone with a development build, plus VoiceOver and TalkBack, and screenshots from them. The desktop checker has only a Windows PC and cannot do this, so the request stays for Zvi to do by hand.
