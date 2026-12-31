// The app in Chromium, Firefox and WebKit (`make test-browser`, part of `make test`): what happens to
// the visitor's document, what a hostile one can do, and what the preview and the exports contain.
import assert from 'node:assert/strict';
import test, { after, before, describe } from 'node:test';

import { launch, until } from './harness.mjs';

const RUNNING = 'markdown-editor-preview-running';

for (const name of ['chromium', 'firefox', 'webkit']) {
  describe(name, { concurrency: false }, () => {
    let app;
    before(async () => { app = await launch(name); });
    after(() => app.close());
    const scenario = (title, run, { stored = 'MINE', init } = {}) => test(title, { timeout: 90000 }, async () => {
      const visitor = await app.visitor(stored, init);
      try { await run(visitor); } finally { app.site.page = (html) => html; await visitor.close(); }
    });

    scenario('a page closed while it starts keeps the document', async ({ store, tab }) => {
      for (let n = 0; n < 3; n++) await (await tab({ wait: false })).leave();
      await new Promise((done) => { setTimeout(done, 300); });
      assert.equal(await store.get(), 'MINE');
    });

    scenario('undo after a load does not empty the document', async ({ store, tab }) => {
      const { editor, text } = await tab();
      await editor('undo');
      assert.equal(await text(), 'MINE');
      assert.equal(await store.get(), 'MINE');
    });

    scenario('a tab with no edits never writes over another tab', async ({ store, tab }) => {
      const idle = await tab();
      const busy = await tab();
      await busy.type('newer work');
      await idle.page.waitForSelector('#conflict-bar', { state: 'visible' });
      await idle.leave();
      await new Promise((done) => { setTimeout(done, 300); });
      assert.equal(await store.get(), 'newer work');
    });

    scenario('two edited tabs: neither text is lost, and the visitor picks one', async ({ store, tab }) => {
      const first = await tab();
      const second = await tab();
      await first.type('from the first');
      await second.type('from the second');
      assert.equal(await store.get(), 'from the first');
      assert.match(await second.page.textContent('#save-state'), /Not saved/);
      await second.page.click('#btn-keep-mine');
      assert.equal(await store.get(), 'from the second');
      await first.page.click('#btn-use-other');
      assert.equal(await first.text(), 'from the second');
      await first.editor('undo');
      assert.equal(await first.text(), 'from the first');
    });

    scenario('a save the browser refuses stays on screen until one works', async ({ tab }) => {
      const { page, type } = await tab();
      await page.evaluate(() => { window.realSet = Storage.prototype.setItem; Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); }; });
      await type('too big');
      assert.match(await page.textContent('#save-state'), /Not saved/);
      await page.evaluate(() => { Storage.prototype.setItem = window.realSet; });
      await type('fits');
      assert.ok(!await page.isVisible('#save-state'));
    });

    scenario('a document whose preview never finished opens without it', async ({ store, tab }) => {
      await store.set('1', RUNNING);
      const { page, html } = await tab();
      assert.ok(await page.isVisible('#preview-bar'));
      assert.equal((await html()).trim(), '');
      await page.click('#btn-download-html');
      assert.match(await page.textContent('body > #notification'), /Nothing to export/);
      await page.click('#btn-show-preview');
      assert.match(await html(), /MINE/);
      await until(async () => await store.get(RUNNING) === null, 'the finished preview takes its mark off');
    });

    scenario('another tab at work is not a hung preview, and closing one keeps the mark of a hung one', async ({ store, tab }) => {
      await store.set(`other ${Date.now()}`, RUNNING);
      const healthy = await tab();
      assert.ok(!await healthy.page.isVisible('#preview-bar'));
      await store.set('hung 1000', RUNNING);
      await healthy.leave();
      await new Promise((done) => { setTimeout(done, 300); });
      assert.equal(await store.get(RUNNING), 'hung 1000');
    });

    scenario('text typed while the welcome document fails to load is kept', async ({ context, store, tab }) => {
      await context.route('**/welcome-to-luxmark.md*', async (route) => {
        await new Promise((done) => { setTimeout(done, 1500); });
        await route.fulfill({ status: 503, body: '' });
      });
      const typing = await tab();
      await typing.type('my important notes');
      await typing.page.waitForTimeout(2000);
      assert.equal(await typing.text(), 'my important notes');
      assert.equal(await store.get(), 'my important notes');
      await typing.type('');
      const idle = await tab();
      await until(async () => /Welcome/.test(await idle.text()), 'the short welcome shows');
      assert.equal(await store.get(), '', 'the stand-in is not saved');
    }, { stored: null });

    scenario('ids in a stored document do not take over the app', async ({ tab }) => {
      const { page } = await tab();
      await page.click('footer #btn-about');
      assert.ok(await page.isVisible('#about-dialog'));
    }, { stored: '<span id="btn-about">x</span><span id="drop-zone">y</span><span id="save-state">z</span>' });

    scenario('a preview that takes seconds pauses, and the document is saved', async ({ store, tab }) => {
      const { page, type } = await tab();
      assert.ok(await page.isVisible('#preview-bar'));
      await type('MINE, edited');
      assert.equal(await store.get(), 'MINE, edited');
      assert.doesNotMatch(await page.innerHTML('#preview'), /edited/);
    }, { init: () => { let now = 0; performance.now = () => { now += 6000; return now; }; } });

    scenario('a document the parser cannot handle is saved and says so', async ({ store, tab }) => {
      const { page, type } = await tab();
      const deep = '>'.repeat(20000);
      await type(deep);
      assert.equal(await store.get(), deep);
      assert.match(await page.textContent('#preview'), /could not be previewed/);
      await page.click('#btn-download-txt');
      assert.match(await page.textContent('body > #notification'), /Nothing to export/);
      await type('fine again');
      await until(async () => /fine again/.test(await page.innerHTML('#preview')), 'the preview comes back');
    });

    scenario('a hostile document cannot restyle, cover, press or lay a trap in the app', async ({ blocked, tab }) => {
      const { page, drop } = await tab();
      await drop('hostile.md', [
        '<style>.app{display:none}</style><form action="https://evil.example"><b>kept</b></form>',
        '<button popovertarget="cover">x</button><div id="cover" popover="manual">fake</div>',
        '<label for="btn-toggle-theme">Read more</label><img src="x" onerror="window.pwned=1">',
        '<div id="fixed" style="position:fixed;inset:0;columns:3;column-width:1px;color:red">z</div>',
        '<div id="notification">y</div>'].join(''));
      await page.waitForSelector('#preview b');
      assert.ok(await page.isVisible('.app'));
      assert.equal(await page.locator('#preview').locator('style, form, [popover], [popovertarget], [for], [onerror]').count(), 0);
      const fixed = await page.evaluate(() => {
        const box = document.getElementById('fixed');
        const pane = document.querySelector('.preview-pane').getBoundingClientRect();
        return { style: box.getAttribute('style'), inside: box.getBoundingClientRect().left >= pane.left - 1 };
      });
      assert.doesNotMatch(fixed.style, /column/);
      assert.match(fixed.style, /color/);
      assert.ok(fixed.inside);
      assert.match(await page.textContent('body > #notification'), /Opened hostile\.md/);
      assert.equal(await page.evaluate(() => window.pwned), undefined);
      assert.deepEqual(blocked.filter((url) => url.includes('evil')), []);
    });

    scenario('the CSP holds even for markup the sanitizer never saw', async ({ blocked, tab }) => {
      const { page } = await tab();
      await page.evaluate(() => {
        document.querySelector('#preview').innerHTML = '<iframe srcdoc="<script src=https://cdn.jsdelivr.net/gh/attacker/x/x.js></script>"></iframe><form id="post" action="https://evil.example/" method="post"><button id="send">x</button></form>';
        document.getElementById('send').click();
      });
      await page.waitForTimeout(500);
      assert.deepEqual(blocked.filter((url) => /attacker|evil/.test(url)), []);
    });

    scenario('math reaches KaTeX as it was written', async ({ tab }) => {
      const { page, type } = await tab();
      await type('$a_1 < b_1$, $f\'(x) = x^2$, $\\{ x_1 \\}$, $a_1*b_1 + c_1*d_1$\n\n$$\n\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}\n$$\n');
      const math = await page.evaluate(() => ({ count: document.querySelectorAll('#preview .katex').length, errors: document.querySelectorAll('#preview .katex-error').length, rows: document.querySelectorAll('#preview mtable mtr').length, text: document.querySelector('#preview').textContent }));
      assert.deepEqual([math.count, math.errors, math.rows], [5, 0, 2]);
      assert.doesNotMatch(math.text, /amp;|<br>/);
      let shown = 0;
      const formulas = async (text) => {
        shown += 1;
        await type(`${text}\n\nshown ${shown}`);
        await until(async () => (await page.textContent('#preview')).includes(`shown ${shown}`), 'the preview catches up');
        return page.locator('#preview .katex').count();
      };
      assert.equal(await formulas('$ x^2 $, $x_1$s, $x^2$_a_, 3$\\times$3'), 4);
      assert.equal(await formulas('$HOME/bin:$PATH, $MY_VAR,$OTHER, $5 and $6, $5-$6, $10_000$, "$ ls a_file $"'), 0);
    });

    scenario('thousands of headings with one name stay quick', async ({ tab }) => {
      const { page, type } = await tab();
      await type('### Fixed\n\n'.repeat(10000));
      const spent = await page.evaluate(async () => {
        const { linkHeadings } = await import('/js/preview-dom.js');
        const copy = document.getElementById('preview').cloneNode(true);
        copy.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
        const started = performance.now();
        linkHeadings(copy);
        return performance.now() - started;
      });
      assert.ok(spent < 2000, `${Math.round(spent)} ms`);
    });

    scenario('no page of a PDF cuts a line of text, and wide tables fit', async ({ tab }) => {
      const { page, type } = await tab();
      await type(`${'a line of text\n\n'.repeat(200)}| ${'averyveryverylongcolumnname | '.repeat(12)}\n| ${'--- | '.repeat(12)}\n| ${'averyveryverylongvalue | '.repeat(12)}`);
      const seen = await page.evaluate(async () => {
        const { pageBreaks } = await import('/js/storage.js');
        const copy = document.getElementById('preview').cloneNode(true);
        copy.classList.add('pdf-page');
        copy.removeAttribute('id');
        document.body.append(copy);
        const pages = pageBreaks(copy, 1131);
        const origin = copy.getBoundingClientRect().top;
        const cut = [...copy.querySelectorAll('p')].filter((p) => pages.some(({ bottom }) => {
          const range = document.createRange();
          range.selectNodeContents(p); // the letters, not the space the line height adds around them
          const box = range.getBoundingClientRect();
          return box.top - origin < bottom - 1 && box.bottom - origin > bottom + 1;
        })).length;
        const whole = pages.every(({ top }, n) => top === (n ? pages[n - 1].bottom : 0)) && pages.at(-1).bottom === copy.offsetHeight;
        const wide = copy.querySelector('table').getBoundingClientRect().right > copy.getBoundingClientRect().right;
        copy.remove();
        return { cut, whole, wide, tallest: Math.max(...pages.map(({ top, bottom }) => bottom - top)) <= 1131 };
      });
      assert.deepEqual(seen, { cut: 0, whole: true, wide: false, tallest: true });
    });

    scenario('dollar signs in ordinary text are left alone', async ({ tab }) => {
      const { page, type } = await tab();
      await type('[report](https://h.example/api?$filter=a_b&$top=5)\n\nAdd $HOME/bin to $PATH first, from $5-`keep me`$6, ~$175k-$185k.\n\n<!--CODE_BLOCK_7-->');
      assert.equal(await page.getAttribute('#preview a', 'href'), 'https://h.example/api?$filter=a_b&$top=5');
      const text = await page.textContent('#preview');
      assert.match(text, /Add \$HOME\/bin to \$PATH first, from \$5-keep me\$6, ~\$175k-\$185k\./);
      assert.doesNotMatch(text, /undefined/);
      assert.equal(await page.locator('#preview .katex').count(), 0);
    });

    scenario('links to headings work, and a heading cannot take an id of the app', async ({ tab }) => {
      const { page, type } = await tab();
      await type(`[a](#preview) [b](#target) [c](#%F0%9F%A7%AE-math) [d](#-math) [e](#own)\n\n# Preview\n\n## Target\n\n## 🧮 Math\n\n<h2 id="own">Own</h2>\n\n${'text\n\n'.repeat(80)}`);
      const found = await page.evaluate(() => [...document.querySelectorAll('#preview a')].map((a) => document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)))?.textContent));
      assert.deepEqual(found, ['Preview', 'Target', '🧮 Math', '🧮 Math', 'Own']);
      assert.equal(await page.locator('[id="preview"]').count(), 1);
    });

    scenario('the HTML and TXT exports carry each formula once', async ({ tab }) => {
      const { type, download } = await tab();
      await type('## The $x^2$ term\n\nArea is $x^2$ here. [l](#the-x2-term)\n\n$$\na % note\n+ b\n$$');
      const html = String(await download('#btn-download-html'));
      assert.match(html, /<math/);
      assert.doesNotMatch(html, /katex-html|<\/mrow>[^<]+<\/math>/);
      assert.match(html, /<a href="#user-content-the-x2-term"/);
      const text = String(await download('#btn-download-txt'));
      assert.match(text, /Area is \$x\^2\$ here\./);
      assert.match(text, /a % note\n\+ b/);
    });

    scenario('printing lays out the whole document', async ({ tab }) => {
      const { page, type } = await tab();
      await type('a paragraph\n\n'.repeat(300));
      await page.emulateMedia({ media: 'print' });
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      assert.ok(height > 8000, `only ${height}px would reach the paper`);
      assert.ok(!await page.isVisible('.header'));
      await page.evaluate(() => { document.getElementById('conflict-bar').hidden = false; });
      assert.ok(!await page.isVisible('#conflict-bar'));
    });

    scenario('printing right after an edit prints the edit', async ({ tab }) => {
      const { page } = await tab();
      const printed = await page.evaluate(() => {
        const { CodeMirror } = document.querySelector('.CodeMirror');
        CodeMirror.setValue('slow one'); // the clock below makes every render count as 200 ms
        CodeMirror.setValue('the edit');
        const before = document.getElementById('preview').textContent;
        window.dispatchEvent(new Event('beforeprint'));
        return [before.includes('the edit'), document.getElementById('preview').textContent.includes('the edit')];
      });
      assert.deepEqual(printed, [false, true]);
    }, { init: () => { let now = 0; performance.now = () => { now += 200; return now; }; } });

    scenario('every control has a name, and the keyboard can scroll what scrolls', async ({ tab }) => {
      const { page, type } = await tab();
      await type('- [x] done $x^2$\n- [ ] open\n  - [ ] nested\n- [ ]\n\n1. [ ] loose\n\n   more\n\n```js\nconst a = 1;\n```\n\n$$x$$');
      await page.waitForSelector('#preview .hljs-keyword');
      const names = await page.evaluate(() => [...document.querySelectorAll('#preview input')].map((box) => box.getAttribute('aria-label')));
      assert.deepEqual(names, ['done $x^2$', 'open', 'nested', 'loose']);
      for (const control of ['.CodeMirror textarea', '#width-selector', '#font-selector', '#btn-toggle-theme', '.preview-pane']) {
        assert.ok(await page.getAttribute(control, 'aria-label'), `${control} has no name`);
      }
      for (const area of ['.CodeMirror-scroll', '.preview-pane', '#preview pre code', '#preview .katex-display']) {
        assert.equal(await page.evaluate((s) => document.querySelector(s).tabIndex, area), 0, `the keyboard cannot reach ${area}`);
      }
    });

    scenario('a task is named by its own words, and by no other task or code', async ({ tab }) => {
      const { page, type } = await tab();
      const cases = [
        ['- [ ] first line\n  second line', ['first line second line']],
        ['- [ ] run this\n  ```\n  rm -rf build\n  ```', ['run this']],
        ['- [ ] ![the logo](data:,)', ['the logo']],
        ['- [ ] parent\n  > - [ ] child', ['parent', 'child']],
        ['- [ ] Fix the bug <details><summary>Notes</summary>long</details>', ['Fix the bug']],
        ['- [ ] Ship it[^1] now\n\n[^1]: note', ['Ship it now']],
        ['- <input type="checkbox" id="milk"> <label for="milk">Buy milk</label>', ['Buy milk']],
        ['- [ ] Fix <svg><text>icon</text></svg> crash', ['Fix crash']],
        ['- [ ] <big>今日は</big><ruby>漢字<rt>かんじ</rt></ruby>を', ['今日は漢字を']],
        [`- [ ] ${'x'.repeat(199)}😀`, ['x'.repeat(199)]],
        ['<ul><li><label>Buy milk <input type="checkbox"></label></li><li><input type="checkbox" title="Call"> x</li></ul>', [null, null]],
        ['<ul><li>Yes <input type="checkbox"> No <input type="checkbox"></li></ul>', [null, null]],
      ];
      for (const [text, names] of cases) {
        await type(text);
        await until(async () => JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('#preview input')].map((b) => b.getAttribute('aria-label')))) === JSON.stringify(names), `${JSON.stringify(text)} is named ${names}`);
      }
    });

    scenario('a list item full of checkboxes does not hold up the page', async ({ tab }) => {
      const { page, type } = await tab();
      for (const [open, unit] of [['<ul><li>', '<input type="checkbox">t '], ['<ul><li>', '<input type="checkbox"><b>t</b> '], [`<ul><li>${'<b><input type="checkbox">'.repeat(400)}`, 'word ']]) {
        await type(open + unit.repeat(5000));
        await until(() => page.evaluate(() => document.querySelectorAll('#preview input').length >= 400), 'the checkboxes render');
        const longest = await page.evaluate(() => Math.max(...[...document.querySelectorAll('#preview input')].map((b) => (b.getAttribute('aria-label') ?? '').length)));
        assert.ok(longest <= 200, `a label holds ${longest} characters`);
      }
    });

    scenario('naming the tasks of a long document takes no time', async ({ tab }) => {
      const { page } = await tab();
      const ms = await page.evaluate(async () => {
        const { makeAccessible } = await import('/js/preview-dom.js');
        const root = document.createElement('div');
        root.innerHTML = `${'<ul><li><input type="checkbox"> t</li></ul>'.repeat(10000)}${'<b>x</b>'.repeat(100000)}`;
        document.body.append(root);
        const start = performance.now();
        makeAccessible(root);
        const took = performance.now() - start;
        root.remove();
        return took;
      });
      assert.ok(ms < 3000, `${ms} ms`);
    });

    scenario('a printed document has no focus ring', async ({ tab }) => {
      const { page } = await tab();
      await page.locator('.preview-pane').click();
      await page.keyboard.press('ArrowDown');
      await page.emulateMedia({ media: 'print' });
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.preview-pane')).outlineStyle), 'none');
    });

    scenario('code and marked text in the preview are readable in both themes', async ({ tab }) => {
      const { page, type } = await tab();
      await type('```js\n// note\nconst a = f("text", 42);\n```\n\n```python\nfor i in range(3): print(i)\n```\n\n```html\n<b class="x">t</b>\n```\n\n```diff\n+ in\n- out\n```\n\n<ins>new</ins> <mark><ins>m</ins></mark> $\\frac{$ $\\foo$');
      await page.waitForSelector('#preview .hljs-addition');
      const faint = () => page.evaluate(() => {
        const light = (color) => {
          const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map((n) => n / 255).map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const backOf = (e) => { const own = getComputedStyle(e).backgroundColor; return own === 'rgba(0, 0, 0, 0)' ? backOf(e.parentElement) : own; };
        return [...document.querySelectorAll('#preview pre code, #preview pre span, #preview ins, #preview .katex-error, #preview .katex [style*="#cc0000"]')].map((e) => {
          const back = light(backOf(e));
          const [low, high] = [back, light(getComputedStyle(e).color)].sort((a, b) => a - b);
          return `${e.className} ${((high + 0.05) / (low + 0.05)).toFixed(2)}`;
        }).filter((e) => Number(e.split(' ').pop()) < 4.5);
      });
      assert.deepEqual(await faint(), []);
      await page.click('#btn-toggle-theme');
      assert.deepEqual(await faint(), []);
    });

    scenario('a PDF of a task list in the dark theme is small, and nothing is left in the page', async ({ csp, tab }) => {
      const { page, type, download } = await tab();
      await page.click('#btn-toggle-theme');
      await type(`- [x] done\n- [ ] open\n\n${'a paragraph\n\n'.repeat(120)}`);
      const pdf = await download('#btn-download-pdf');
      assert.ok(pdf.length > 20000 && pdf.length < 3e6, `${pdf.length} bytes`);
      assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
      assert.equal(await page.locator('.pdf-page, .html2canvas-container').count(), 0);
      assert.deepEqual(csp, []);
    });

    scenario('a PDF export that fails leaves nothing over the app', async ({ tab }) => {
      const { page, type } = await tab();
      await type('<div style="position:fixed;inset:0;background:color-mix(in srgb, red, blue)">x</div>');
      await page.click('#btn-download-pdf');
      await until(async () => /failed|downloaded/.test(await page.textContent('body > #notification')), 'the export ends');
      assert.equal(await page.locator('.pdf-page, .html2canvas-container').count(), 0);
      await page.click('#btn-toggle-theme');
    });

    scenario('an opened file asks before replacing edits, and undo brings them back', async ({ dialogs, tab }) => {
      const { drop, editor, text, type } = await tab();
      await type('edited');
      await drop('a.md', '# A\r\nb');
      await until(async () => await text() === '# A\nb', 'the file opens');
      assert.equal(dialogs.length, 1);
      await editor('undo');
      assert.equal(await text(), 'edited');
      await editor('redo');
      await drop('b.md', 'B');
      await until(async () => await text() === 'B', 'the second file opens');
      assert.equal(dialogs.length, 1, 'an unedited file is replaced without asking');
    });

    scenario('a page from an earlier release reloads once, and the document survives', async ({ store, tab }) => {
      let served = 0;
      app.site.page = (html) => { served += 1; return html.replace(/<div id="conflict-bar"[\s\S]*?<\/div>/, ''); };
      const { page } = await tab({ wait: false });
      await page.waitForTimeout(1500);
      assert.equal(served, 2);
      assert.equal(await store.get(), 'MINE');
    });

    scenario('the welcome document renders whole, and is saved only once it is edited', async ({ csp, errors, store, tab }) => {
      const { page, type } = await tab();
      await page.waitForSelector('#preview h1');
      const seen = await page.evaluate(() => ({
        footnotes: document.querySelectorAll('#preview .footnotes li').length,
        formulas: document.querySelectorAll('#preview .katex').length,
        broken: document.querySelectorAll('#preview .katex-error').length,
        dead: [...document.querySelectorAll('#preview a[href^="#"]')].filter((a) => !document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)))).length,
      }));
      assert.deepEqual(seen, { footnotes: 3, formulas: 6, broken: 0, dead: 0 });
      assert.equal(await store.get(), null);
      assert.deepEqual([csp, errors], [[], []]);
      await type('my own');
      assert.equal(await store.get(), 'my own');
    }, { stored: null });
  });
}
