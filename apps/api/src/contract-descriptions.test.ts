// TST-NOT-002 (REQ-NOT-002, T-2180): the contract is read as written. Inside braces an unquoted comma ends a
// value and the rest of the sentence becomes a key without a value, so no such key may exist in the contract.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// The YAML parser that generates the SDK, reached through the packages that declare it.
const fromSdk = createRequire(new URL('../../../packages/sdk/package.json', import.meta.url));
const fromGenerator = createRequire(fromSdk.resolve('openapi-typescript'));
const fromRedocly = createRequire(fromGenerator.resolve('@redocly/openapi-core'));
const { load } = fromRedocly('js-yaml') as { load: (text: string) => unknown };

/** Keywords of OpenAPI 3.1 and JSON Schema. */
const KEYWORDS = new Set(
  `$anchor $comment $defs $dynamicAnchor $dynamicRef $id $ref $schema $vocabulary additionalProperties allOf allowEmptyValue
  allowReserved anyOf bearerFormat callbacks components const contains contentEncoding contentMediaType contentSchema contact content
  default dependentRequired dependentSchemas deprecated description discriminator else encoding enum example examples
  exclusiveMaximum exclusiveMinimum explode externalDocs externalValue flows format headers if in info items jsonSchemaDialect
  license links maxContains maxItems maxLength maxProperties maximum minContains minItems minLength minProperties minimum
  multipleOf name not nullable oneOf openapi operationId parameters paths pattern patternProperties prefixItems properties
  propertyNames readOnly requestBody required responses schema scheme security servers style summary tags then title type
  unevaluatedItems unevaluatedProperties uniqueItems url value variables webhooks writeOnly xml`.split(/\s+/),
);

/** The keys that hold sample or literal data, whose own keys may be null. */
const DATA = new Set(['const', 'enum', 'example', 'examples']);

/** The path of every key that has no value and is no keyword. */
function keysWithoutValue(node: unknown, path = ''): string[] {
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const at = path ? `${path} > ${key}` : key;
    if (value === null) return KEYWORDS.has(key) ? [] : [at];
    return DATA.has(key) ? [] : keysWithoutValue(value, at);
  });
}

describe('contract descriptions (REQ-NOT-002)', () => {
  it('names an unquoted comma inside braces with its path, and passes the quoted sentence', () => {
    const sample = (description: string) => load(`components:\n  schemas:\n    Phone:\n      type: object\n      properties:\n        phone: { type: string, description: ${description} }\n`);
    expect(keysWithoutValue(sample('International form, like +972501234567'))).toEqual(['components > schemas > Phone > properties > phone > like +972501234567']);
    expect(keysWithoutValue(sample('"International form, like +972501234567"'))).toEqual([]);
  });

  it('the contract has no key without a value', () => {
    const contract = load(fs.readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8')) as { paths: object };
    expect(Object.keys(contract.paths).length).toBeGreaterThan(100);
    expect(keysWithoutValue(contract)).toEqual([]);
  });
});
