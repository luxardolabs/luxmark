// The welcome document is replaced on the next visit when the stored one was never edited
// (src/js/storage.js WELCOMES), so every version of it has to be known there.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Storage } from '../src/js/storage.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const welcome = readFileSync(join(root, 'src/welcome-to-luxmark.md'), 'utf8');

test('the current welcome document is known, and an edited one is the visitor\'s own', () => {
  assert.ok(new Storage().isWelcome(welcome), 'add its fingerprint to WELCOMES, after the earlier ones');
  assert.ok(!new Storage().isWelcome(`${welcome}my note`));
});
