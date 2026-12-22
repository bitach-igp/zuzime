#!/usr/bin/env node
// T-1903: writes the domain-association files, and nothing else, for deploy-web's `associations_only` run. Staging only. The content comes
// from apps/web/src/app-ids.ts through the same renderers and serialisation as the site build, so a later full deploy writes the same
// bytes. apple-app-site-association is written only when the Apple ids are real. Node only (22.18+ reads the .ts modules), no install.
// Usage: ENVIRONMENT=staging node tools/release/render-associations.mjs <output directory>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_IDS, appIdProblems } from '../../apps/web/src/app-ids.ts';
import { associationFileBody, renderAppleAppSiteAssociation, renderAssetLinks } from '../../apps/web/src/well-known.ts';

/** File name (under /.well-known/) to body. Throws when the Android ids are not real: there would be nothing safe to publish. */
export function associationFiles(ids) {
  const problems = appIdProblems(ids);
  const android = problems.filter((field) => field.startsWith('android'));
  if (android.length > 0) throw new Error(`placeholder or malformed in apps/web/src/app-ids.ts: ${android.join(', ')}`);
  const files = { 'assetlinks.json': associationFileBody(renderAssetLinks(ids)) };
  if (!problems.includes('appleTeamId') && !problems.includes('iosBundleId')) files['apple-app-site-association'] = associationFileBody(renderAppleAppSiteAssociation(ids));
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (process.env.ENVIRONMENT !== 'staging' || !out) {
    console.error('::error::render-associations is for ENVIRONMENT=staging only, with an output directory.');
    process.exit(1);
  }
  fs.mkdirSync(out, { recursive: true });
  for (const [name, body] of Object.entries(associationFiles(APP_IDS))) {
    fs.writeFileSync(path.join(out, name), body);
    console.log(`Rendered ${name}`);
  }
}
