// Admin shell (T-0901, T-0615, T-0931, T-1139): the areas the staff member's roles allow in the side nav, environment banner, signed-in admin.
import type { ReactNode } from 'react';
import '@zuz/tokens/css';
import './styles.css';
import { getConfig } from '../src/config.ts';
import { currentActor } from '../src/ui/actor.ts';
import { visibleAreas } from '../src/ui/nav.ts';
import { HELD_HREF, seesHeldPayouts } from '../src/payouts/view.ts';
import { seesTopUpEnds, TOPUP_ENDS_HREF } from '../src/loads/topup-ends.ts';
import { StepUpPrompt } from './StepUpPrompt.tsx';

export const metadata = { title: 'Zuz admin' };
// Every page renders per request and reads its config then, never at build: one image serves every
// environment and the build needs no settings or secrets (T-0915).
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const cfg = getConfig();
  const actor = await currentActor().catch(() => undefined);
  return (
    <html lang="en">
      <body>
        <div className={`banner ${cfg.ADMIN_ENVIRONMENT}`} role="status">
          {cfg.ADMIN_ENVIRONMENT.toUpperCase()} · {actor ? `signed in as ${actor.subject}` : 'not signed in'}
          {actor ? (
            <>
              {' · '}
              <a href="/account/passkeys">My passkeys</a>
              {' · '}
              <form method="post" action="/auth/sign-out" className="inline">
                <button type="submit">Sign out</button>
              </form>
            </>
          ) : null}
        </div>
        <div className="shell">
          <nav aria-label="Areas">
            <a href="/">
              <strong>Zuz admin</strong>
            </a>
            {visibleAreas(actor ? actor.roles : []).map((a) => (
              <a key={a.code} href={a.href}>
                <span className="code">{a.code}</span>
                {a.label}
              </a>
            ))}
            {actor && seesHeldPayouts(actor.roles) ? <a href={HELD_HREF}>Held payouts</a> : null}
            {actor && seesTopUpEnds(actor.roles) ? <a href={TOPUP_ENDS_HREF}>Per-diem loads</a> : null}
          </nav>
          <main>
            <StepUpPrompt />
            {children}
          </main>
        </div>
      </body>
    </html>
  );
}
