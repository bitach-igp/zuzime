// T-1612: an interim guard until the public-text lint (T-1574) lands. No tracked doc or spec carries a real
// AWS account id inside an ARN or an ECR host name. Fixtures (one repeated digit, 123456789012, zeros ending
// in one digit) are fine. The test never holds a real id: it only matches the shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ARN = /arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12}):/g;
const ECR = /(\d{12})\.dkr\.ecr/g;

export function isFixture(id) {
  return /^(\d)\1{11}$/.test(id) || id === '123456789012' || /^0{11}\d$/.test(id);
}

export function findIds(text) {
  const hits = [];
  for (const re of [ARN, ECR]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!isFixture(m[1])) hits.push(m[0].replace(m[1], '<id>'));
    }
  }
  return hits;
}

const tracked = () =>
  execFileSync('git', ['ls-files', '--', 'docs', 'specs'], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => f.endsWith('.md'));

test('the detector flags a real-looking id in an ARN and in an ECR host, and passes fixtures', () => {
  assert.deepEqual(findIds('arn:aws:iam::987654321098:role/x'), ['arn:aws:iam::<id>:']);
  assert.deepEqual(findIds('987654321098.dkr.ecr.eu-west-1.amazonaws.com'), ['<id>.dkr.ecr']);
  assert.deepEqual(findIds('arn:aws:iam::222222222222:role/x arn:aws:iam::123456789012:root arn:aws:iam::000000000001:root'), []);
  assert.deepEqual(findIds('a 12-digit phone 972501234567 and no arn'), []);
});

test('no tracked doc or spec holds a non-fixture account id in an ARN or an ECR host', () => {
  const bad = [];
  for (const f of tracked()) {
    const hits = findIds(readFileSync(f, 'utf8'));
    if (hits.length > 0) bad.push(`${f}: ${hits.length}`);
  }
  assert.deepEqual(bad, [], `replace the id with <account-id> in: ${bad.join(', ')}`);
});
