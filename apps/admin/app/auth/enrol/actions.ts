'use server';
// Enrolment server actions (T-1491): the invite code goes to the API through the console's server and is never kept, logged or echoed.
import { relayDeps } from '../../../src/auth/relay.ts';
import { finishEnrol as relayFinish, startEnrol as relayStart, type Failed } from '../../../src/auth/sign-in.ts';

export async function startEnrol(code: string): Promise<{ ok: true; options: unknown } | Failed> {
  return relayStart(await relayDeps(), code);
}

export async function finishEnrol(code: string, response: unknown): Promise<{ ok: true } | Failed> {
  return relayFinish(await relayDeps(), code, response);
}
