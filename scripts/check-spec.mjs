// The MCP's types come from vendor/hertwill.openapi.json, a copy of the live /v1 spec.
//   node scripts/check-spec.mjs          fails when the copy differs from the live spec
//   node scripts/check-spec.mjs --write  replaces the copy (then run `pnpm build` and commit)
// So a change that needs a new /v1 route cannot merge before that route is live.
import { readFileSync, writeFileSync } from "node:fs";

const URL = "https://api.hertwill.com/v1/openapi.json";
const FILE = "vendor/hertwill.openapi.json";

let live;
try {
  const res = await fetch(URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  live = await res.json();
} catch (err) {
  // No answer is not a difference: do not block a pull request on an API restart.
  // A refresh that did not happen is a failure.
  console.warn(`SKIPPED: could not read ${URL} (${err.message}).`);
  process.exit(process.argv.includes("--write") ? 1 : 0);
}

if (process.argv.includes("--write")) {
  writeFileSync(FILE, `${JSON.stringify(live, null, 2)}\n`);
  console.log(`${FILE} replaced. Run \`pnpm build\` and commit the result.`);
} else if (JSON.stringify(live) !== JSON.stringify(JSON.parse(readFileSync(FILE, "utf8")))) {
  console.error(`ERROR: ${FILE} differs from the live spec at ${URL}.`);
  console.error("Run `pnpm spec:refresh && pnpm build`, fix what the new types show, and commit.");
  process.exit(1);
} else {
  console.log("API spec gate passed: the vendored copy equals the live /v1 spec.");
}
