// Prints the template map of one notify binding from config/notify-copy.json (T-1850, REQ-NOT-001), ready for the environment value.
//
//   node tools/notify-copy.mjs --target ses|eum-sms|expo   the JSON of SES_TEMPLATES, EUM_SMS_TEMPLATES or EXPO_TEMPLATES
//   node tools/notify-copy.mjs --list                      template, channel and bytes, one line each
//
// Standard output holds the map and nothing else, with no line end, so it is the value byte for byte. The size, and a notice while the words are a
// draft, go to standard error. Exit codes: 0 printed; 1 the map is over the bytes the configuration takes, or a file cannot be read; 2 a wrong call.
// The SES map also has the staff mails, read from docs/setup/notify-aws.md. It reads those two files and no environment value, writes no file and
// calls no service.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadNoticeCopy } from '../apps/api/src/notify/copy.ts';

export const DOC = fileURLToPath(new URL('../docs/setup/notify-aws.md', import.meta.url));
/** MAX_TEMPLATE_MAP_BYTES in apps/api/src/config.ts, which the push map is not held to. */
const MAX_BYTES = 8192;
const TARGETS = new Map([
  ['ses', { key: 'SES_TEMPLATES', channel: 'email', max: MAX_BYTES }],
  ['eum-sms', { key: 'EUM_SMS_TEMPLATES', channel: 'sms', max: MAX_BYTES }],
  ['expo', { key: 'EXPO_TEMPLATES', channel: 'push', max: Infinity }],
]);
const USAGE = 'usage: node tools/notify-copy.mjs --target ses|eum-sms|expo, or --list\n';
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));

/** The staff mails of the document's "Zuz staff mails" block, which must be the ones named. */
export function staffMailCopy(doc, names) {
  const section = doc.split(/^## Zuz staff mails.*$/m)[1]?.split(/^## /m)[0];
  if (section === undefined) throw new Error('docs/setup/notify-aws.md has no "Zuz staff mails" section');
  const blocks = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  if (blocks.length !== 1) throw new Error(`"Zuz staff mails" must have one json block, and has ${blocks.length}`);
  const mails = JSON.parse(blocks[0]);
  const odd = [...names.filter((n) => !Object.hasOwn(mails, n)), ...Object.keys(mails).filter((n) => !names.includes(n))];
  if (odd.length > 0) throw new Error(`the staff mails of the document and of the copy file differ: ${odd.join(', ')}`);
  return mails;
}

/** The templates of one channel, in the shape its binding takes. */
function channelMap(copy, doc, channel) {
  const own = Object.entries(copy.templates).flatMap(([name, parts]) => (parts[channel] ? [[name, parts[channel]]] : []));
  return { ...Object.fromEntries(own), ...(channel === 'email' ? staffMailCopy(doc, copy.staffMails) : {}) };
}

/** What a call prints and answers. */
export function run(args, copy, doc) {
  const target = args.length === 2 && args[0] === '--target' ? TARGETS.get(args[1]) : undefined;
  const list = args.length === 1 && args[0] === '--list';
  if (!target && !list) return { code: 2, out: '', err: USAGE };
  const draft = copy.review === '' ? '' : `The text is a draft, not for members yet: ${copy.review}\n`;
  if (list) {
    const rows = [...TARGETS.values()].flatMap(({ channel }) => Object.entries(channelMap(copy, doc, channel)).map(([name, v]) => `${name} ${channel} ${bytes(v)}\n`));
    return { code: 0, out: rows.join(''), err: draft };
  }
  const map = channelMap(copy, doc, target.channel);
  const size = `${target.key}: ${bytes(map)} bytes`;
  if (bytes(map) > target.max) return { code: 1, out: '', err: `${draft}${size}, over the ${target.max} the configuration takes. Nothing printed: shorten the copy.\n` };
  return { code: 0, out: JSON.stringify(map), err: `${draft}${size}\n` };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { code, out, err } = run(process.argv.slice(2), loadNoticeCopy(), readFileSync(DOC, 'utf8'));
    process.stderr.write(err);
    process.stdout.write(out);
    process.exitCode = code;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : 'failed'}\n`);
    process.exitCode = 1;
  }
}
