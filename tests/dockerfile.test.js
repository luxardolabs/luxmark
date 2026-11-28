// Locks the Dockerfile's OS package layer to a daily rebuild (repo.os_packages_refreshed).
//
// `RUN apk upgrade` is cached by its text, so without a build arg that changes daily the layer is served
// as first built and the image keeps shipping packages with fixed CVEs. The image block passes
// `--build-arg OS_UPGRADE_DATE=<today, UTC>` on every build; declaring the ARG right above the RUN makes
// the date part of that layer's cache key.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
const makefile = readFileSync(join(root, 'Makefile'), 'utf8');

test('ARG OS_UPGRADE_DATE sits directly above the apk upgrade RUN', () => {
  const lines = dockerfile.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
  const i = lines.findIndex((l) => /^RUN\s+apk\s+upgrade\b/.test(l));
  assert.ok(i > 0, 'Dockerfile has no `RUN apk upgrade`');
  assert.equal(lines[i - 1].trim(), 'ARG OS_UPGRADE_DATE');
});

// Every recipe command that builds a stage of this repo's Dockerfile (`docker build` or `docker buildx
// build` with a `--target`), joined across its backslash-continued lines, as `Makefile:<line>` and its
// text. A build with no --target (the gitleaks context scan) builds a scratch Dockerfile, not the app.
function buildCommands(text) {
  const lines = text.split('\n');
  const commands = [];
  lines.forEach((line, i) => {
    if (!/^\t.*\bdocker (buildx )?build\b/.test(line)) return;
    let command = line;
    for (let j = i; command.endsWith('\\') && j + 1 < lines.length; j += 1) command += `\n${lines[j + 1]}`;
    if (/--target\b/.test(command)) commands.push({ at: `Makefile:${i + 1}`, command });
  });
  return commands;
}

const missingDate = (text) => buildCommands(text).filter((c) => !/OS_UPGRADE_DATE=\$\(OS_UPGRADE_DATE\)/.test(c.command)).map((c) => c.at);

test('every docker build the Makefile runs passes OS_UPGRADE_DATE', () => {
  assert.match(makefile, /^OS_UPGRADE_DATE \?= \$\(shell date -u \+%Y-%m-%d\)$/m);
  assert.ok(buildCommands(makefile).length >= 3, 'no build commands found');
  assert.deepEqual(missingDate(makefile), []);
  const dropped = makefile.replace(/^\t+--build-arg OS_UPGRADE_DATE=\$\(OS_UPGRADE_DATE\) \\\n/m, '');
  assert.notEqual(dropped, makefile, 'no hand-written build passes the arg to drop');
  assert.equal(missingDate(dropped).length, 1, 'a build without the arg goes unnoticed');
  const added = (recipe) => missingDate(`${makefile}\nx:\n\t${recipe}\n`).length;
  assert.equal(added('@set -f; docker build --target production .'), 1, 'a build after `set -f;`');
  assert.equal(added('cd docker && docker buildx build --target production .'), 1, 'a build after `cd … &&`');
});
