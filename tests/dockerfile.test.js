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

test('the image block passes OS_UPGRADE_DATE to every build', () => {
  assert.match(makefile, /^OS_UPGRADE_DATE \?= \$\(shell date -u \+%Y-%m-%d\)$/m);
  assert.match(makefile, /--build-arg \$\(call sq,OS_UPGRADE_DATE=\$\(OS_UPGRADE_DATE\)\)/);
});
