#!/bin/sh
# Fills /kit, a docker volume, with what the browser tests need, so the tests themselves run with no
# network: playwright-core, and each script and stylesheet index.html loads, checked against its hash.
set -eu
[ -d /kit/node_modules/playwright-core ] || npm install --prefix /kit --no-audit --no-fund --silent "playwright-core@$1"
node --input-type=module -e '
import { createHash } from "node:crypto"; import fs from "node:fs"; import path from "node:path";
const tags = fs.readFileSync("/w/src/index.html", "utf8").match(/<(script|link)\b[^>]*integrity="[^"]+"[^>]*>/g);
for (const tag of tags) {
  const url = tag.match(/(?:src|href)="([^"]+)"/)[1]; const want = tag.match(/integrity="sha384-([^"]+)"/)[1];
  const file = "/kit/cdn/" + url.slice("https://".length); const hash = (b) => createHash("sha384").update(b).digest("base64");
  if (fs.existsSync(file) && hash(fs.readFileSync(file)) === want) continue;
  const answer = await fetch(url); const body = Buffer.from(await answer.arrayBuffer());
  if (!answer.ok || hash(body) !== want) throw new Error(`${url}: status ${answer.status}, or not the bytes index.html names`);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body);
}
console.log(`browser kit ready: ${tags.length} CDN files`);'
