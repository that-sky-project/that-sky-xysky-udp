import { writeFileSync } from 'node:fs';
import { z } from 'zod/v4';
import { configSchema, debugFileSchema } from './schema.ts';

// Native Zod conversion keeps object strictness, defaults, bounds and descriptions
// synchronized. URL superRefine checks remain authoritative at runtime and are
// explained in the emitted descriptions (JSON Schema cannot serialize callbacks).
const entries: ReadonlyArray<readonly [typeof configSchema | typeof debugFileSchema, string]> = [[configSchema, 'config.schema.json'], [debugFileSchema, 'debug.schema.json']];
for (const [schema, name] of entries) {
  const target = new URL(`../../${name}`, import.meta.url);
  writeFileSync(target, `${JSON.stringify(z.toJSONSchema(schema, { io: 'input' }), null, 2)}\n`);
  console.log(`Generated ${target.pathname}`);
}
