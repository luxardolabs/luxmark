// Opening a file (src/js/file-open.js): what is accepted, how it is decoded, and which drags the
// window claims. The module touches no browser global but TextDecoder, so it runs in node as it is.

import assert from 'node:assert/strict';
import test from 'node:test';

import { FileOpenError, MAX_FILE_BYTES, decodeText, looksLikeMarkdown, readDocument, setupFileDrop } from '../src/js/file-open.js';

const refused = (message) => (error) => error instanceof FileOpenError && message.test(error.message);

test('markdown and text files are accepted, whatever type the OS reports', () => {
  for (const name of ['a.md', 'A.MD', 'a.markdown', 'a.b.txt', 'a.mdx']) {
    assert.ok(looksLikeMarkdown({ name, type: '' }), name);
    assert.ok(looksLikeMarkdown({ name, type: 'application/octet-stream' }), name);
  }
  assert.ok(looksLikeMarkdown({ name: 'README', type: '' }));
  assert.ok(looksLikeMarkdown({ name: 'README', type: 'text/plain' }));
});

test('other files are refused', () => {
  for (const [name, type] of [['a.png', 'image/png'], ['a.html', 'text/html'], ['a.docx', ''], ['photo', 'image/png']]) {
    assert.ok(!looksLikeMarkdown({ name, type }), name);
  }
});

test('text is decoded from UTF-8, UTF-16 with a mark, and Windows-1252; binary is not text', () => {
  assert.equal(decodeText(Uint8Array.of()), '');
  assert.equal(decodeText(new TextEncoder().encode('# héllo 🚀')), '# héllo 🚀');
  assert.equal(decodeText(Uint8Array.of(0xef, 0xbb, 0xbf, 0x23)), '#');
  assert.equal(decodeText(Uint8Array.of(0xff, 0xfe, 0x23, 0x00, 0xe9, 0x00)), '#é');
  assert.equal(decodeText(Uint8Array.of(0xfe, 0xff, 0x00, 0x23)), '#');
  assert.equal(decodeText(Uint8Array.of(0x63, 0x61, 0x66, 0xe9)), 'café');
  assert.equal(decodeText(Uint8Array.of(0x89, 0x50, 0x00, 0x01)), null);
});

test('readDocument returns the name and text of one file', async () => {
  assert.deepEqual(await readDocument([new File(['# Hi'], 'notes.md')]), { name: 'notes.md', text: '# Hi' });
  assert.deepEqual(await readDocument([new File([], 'empty.md')]), { name: 'empty.md', text: '' });
});

test('readDocument refuses with a message naming the reason', async () => {
  const md = new File(['a'], 'a.md');
  await assert.rejects(readDocument([md, md]), refused(/one file at a time/));
  await assert.rejects(readDocument([]), refused(/one file at a time/));
  await assert.rejects(readDocument([new File(['a'], 'a.png')]), refused(/a\.png is not a markdown/));
  await assert.rejects(readDocument([new File([Uint8Array.of(1, 0, 2)], 'a.md')]), refused(/not a text file/));
  await assert.rejects(readDocument([new File([new Uint8Array(MAX_FILE_BYTES + 1)], 'a.md')]), refused(/too big/));
  const folder = { name: 'docs', type: '', size: 0, arrayBuffer: () => Promise.reject(new Error('NotFoundError')) };
  await assert.rejects(readDocument([folder]), refused(/docs could not be read/));
});

test('a file of exactly the limit opens', async () => {
  const { text } = await readDocument([new File(['a'.repeat(MAX_FILE_BYTES)], 'a.md')]);
  assert.equal(text.length, MAX_FILE_BYTES);
});

/** A window with file drop set up; `drag` dispatches one drag event and returns it. */
function dropWindow() {
  const target = new EventTarget();
  const shown = new Set();
  const opened = [];
  let reachedPage = 0;
  setupFileDrop(target, { classList: { add: (c) => shown.add(c), remove: (c) => shown.delete(c) } }, (f) => opened.push(f));
  const drag = (type, { types = ['Files'], files = [], relatedTarget = null } = {}) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, { dataTransfer: { types, files, dropEffect: 'none' }, relatedTarget });
    const stop = event.stopPropagation.bind(event);
    let stopped = false;
    event.stopPropagation = () => { stopped = true; stop(); };
    target.dispatchEvent(event);
    if (!stopped) reachedPage += 1;
    return event;
  };
  return { drag, opened, visible: () => shown.has('show'), reachedPage: () => reachedPage };
}

test('a dragged file shows the landing zone, and its drop opens it and nothing else', () => {
  const w = dropWindow();
  const file = { name: 'a.md' };
  w.drag('dragenter');
  assert.ok(w.visible());
  const over = w.drag('dragover');
  assert.ok(over.defaultPrevented);
  assert.equal(over.dataTransfer.dropEffect, 'copy');
  const drop = w.drag('drop', { files: [file] });
  assert.ok(drop.defaultPrevented, 'the browser would navigate to the file');
  assert.equal(w.reachedPage(), 0, "CodeMirror's own drop handler would insert the file too");
  assert.deepEqual(w.opened, [[file]]);
  assert.ok(!w.visible());
});

test('the landing zone hides only when the drag leaves the window', () => {
  const w = dropWindow();
  w.drag('dragenter');
  w.drag('dragleave', { relatedTarget: {} });
  assert.ok(w.visible());
  w.drag('dragleave');
  assert.ok(!w.visible());
});

test('dragged text is left to the editor', () => {
  const w = dropWindow();
  for (const type of ['dragenter', 'dragover', 'drop']) {
    assert.ok(!w.drag(type, { types: ['text/plain'] }).defaultPrevented, type);
  }
  assert.ok(!w.visible());
  assert.deepEqual(w.opened, []);
  assert.equal(w.reachedPage(), 3);
});

test('a guessed or damaged encoding comes with a warning; clean text has none', async () => {
  const damaged = new Uint8Array([...new TextEncoder().encode('café 你好 '), 0xff]);
  const kept = await readDocument([new File([damaged], 'a.md')]);
  assert.equal(kept.text, 'café 你好 \uFFFD');
  assert.match(kept.warning, /1 damaged character /);
  const old = await readDocument([new File([Uint8Array.of(0x63, 0x61, 0x66, 0xe9)], 'a.md')]);
  assert.equal(old.text, 'café');
  assert.match(old.warning, /Windows-1252/);
  assert.equal((await readDocument([new File(['café'], 'a.md')])).warning, undefined);
});
