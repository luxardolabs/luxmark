// The About dialog: the one place in the app that says who makes it and where its source is, once the
// welcome document is replaced. (The source link is also how a hosted copy offers its AGPL source.)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'src/index.html'), 'utf8');
const dialog = (html.match(/<dialog id="about-dialog"[\s\S]*?<\/dialog>/) || [''])[0];

test('About names the maker and links the source, releases, issues and license', () => {
  assert.match(html, /<button id="btn-about"/);
  for (const url of [
    'https://www.luxardolabs.com/',
    'https://github.com/luxardolabs/luxmark',
    'https://github.com/luxardolabs/luxmark/releases',
    'https://github.com/luxardolabs/luxmark/issues',
    'https://github.com/luxardolabs/luxmark/blob/main/LICENSE',
  ]) {
    assert.ok(dialog.includes(`href="${url}"`), `About has no link to ${url}`);
  }
});

test('every About link opens a new tab, so the document in the editor stays put', () => {
  const links = dialog.match(/<a\b[^>]*>/g) || [];
  assert.ok(links.length > 0);
  for (const link of links) {
    assert.match(link, /target="_blank" rel="noopener"/);
  }
});
