/**
 * Writes vectors/config/level-fields.json: get_server_config's levelFields words (schema projectx-level-fields-vector/1),
 * which backtester-mcp copies and checks its own words against. Run only for an approved change to the words:
 *   npx tsx test/gen-level-fields.ts
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { levelFields } from "../src/config.js";

const file = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors", "config", "level-fields.json");
writeFileSync(file, `${JSON.stringify({ schema: "projectx-level-fields-vector/1", levelFields: levelFields() }, null, 1)}\n`);
process.stderr.write(`wrote ${file}\n`);
