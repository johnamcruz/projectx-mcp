/**
 * Writes vectors/config/bar-fields.json: get_server_config's barFields at the default large-print threshold (10) and
 * one other, from today's code. The input is server-neutral ({ largePrint }), so backtester-mcp can copy the file and
 * check its own words against it. Run it only for an approved change to the words:
 *   npx tsx test/gen-bar-fields.ts
 * test/barfields.test.ts then checks the code still reproduces the file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BAR_FIELDS_VECTOR_SCHEMA, barFields } from "../src/config.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors", "config");
mkdirSync(dir, { recursive: true });
const vector = {
  schema: BAR_FIELDS_VECTOR_SCHEMA,
  name: "bar-fields",
  description:
    "get_server_config's barFields for a large-print threshold (config.largePrint: PROJECTX_FLOW_LARGE_PRINT here, the replay server's own setting there; both default 10 and must be set equal): the default and one other.",
  cases: [10, 25].map((largePrint) => ({ config: { largePrint }, barFields: barFields(largePrint) })),
};
writeFileSync(join(dir, "bar-fields.json"), `${JSON.stringify(vector, null, 1)}\n`);
console.error(`wrote ${join(dir, "bar-fields.json")}`);
