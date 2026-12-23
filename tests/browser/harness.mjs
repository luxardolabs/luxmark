// Opens the app in a real browser: src/ under the CSP docker/nginx.conf sends, CDN files from the kit
// (kit.sh), and every other request refused and listed in `blocked`.
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const playwright = createRequire(import.meta.url)('/kit/node_modules/playwright-core');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.md': 'text/plain; charset=utf-8', '.ico': 'image/x-icon' };
const CSP = fs.readFileSync('/w/docker/nginx.conf', 'utf8').match(/Content-Security-Policy\s+"([^"]+)"/)[1];
export const CONTENT = 'markdown-editor-content';

export async function launch(name) {
  const site = { page: (html) => html }; // a test can serve another index.html
  const server = http.createServer((request, response) => {
    const url = request.url.split('?')[0];
    const file = `/w/src${url === '/' ? '/index.html' : url}`;
    if (url === '/blank') return response.end('<!DOCTYPE html>');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { response.statusCode = 404; return response.end(); }
    response.setHeader('content-type', TYPES[path.extname(file)] || 'application/octet-stream');
    response.setHeader('content-security-policy', CSP);
    const body = fs.readFileSync(file);
    return response.end(url === '/' ? site.page(String(body)) : body);
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  const origin = `http://localhost:${server.address().port}`;
  const browser = await playwright[name].launch();

  // One visitor: `tab()` opens the app, `store` reads and writes localStorage from a page without it
  async function visitor(stored, init) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 800 }, acceptDownloads: true });
    const seen = { blocked: [], errors: [], csp: [], dialogs: [] };
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const file = `/kit/cdn/${url.host}${url.pathname}`;
      if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
      if (!fs.existsSync(file)) { seen.blocked.push(url.href); return route.abort(); }
      return route.fulfill({ body: fs.readFileSync(file), headers: { 'content-type': TYPES[path.extname(file)], 'access-control-allow-origin': '*' } });
    });
    const side = await context.newPage();
    await side.goto(`${origin}/blank`);
    const store = {
      get: (key = CONTENT) => side.evaluate((k) => localStorage.getItem(k), key),
      set: (value, key = CONTENT) => side.evaluate(([k, v]) => localStorage.setItem(k, v), [key, value]),
    };
    if (stored !== null) await store.set(stored);
    if (init) await context.addInitScript(init);

    async function tab({ wait = true } = {}) {
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (error) => seen.errors.push(error.message));
      page.on('console', (message) => { if (/Content.Security.Policy/i.test(message.text())) seen.csp.push(message.text()); });
      page.on('dialog', (dialog) => { seen.dialogs.push(dialog.message()); return dialog.accept(dialog.defaultValue()); });
      await page.goto(`${origin}/`, { waitUntil: wait ? 'load' : 'domcontentloaded' });
      if (wait) await page.waitForSelector('.CodeMirror');
      const editor = (method, ...args) => page.evaluate(([m, a]) => document.querySelector('.CodeMirror').CodeMirror[m](...a), [method, args]);
      return {
        page, editor,
        text: () => editor('getValue'),
        type: (text) => editor('setValue', text),
        html: () => page.innerHTML('#preview'),
        leave: () => page.close({ runBeforeUnload: true }),
        download: async (button) => {
          const [file] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click(button)]);
          return fs.readFileSync(await file.path());
        },
        drop: (fileName, content) => page.evaluate(([n, c]) => {
          const data = new DataTransfer();
          data.items.add(new File([c], n));
          for (const type of ['dragenter', 'dragover', 'drop']) {
            document.querySelector('.CodeMirror-scroll').dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
          }
        }, [fileName, content]),
      };
    }
    return { context, store, tab, ...seen, close: () => context.close() };
  }
  return { name, site, visitor, close: async () => { await browser.close(); server.close(); } };
}

export async function until(check, what) {
  for (let n = 0; n < 100; n++) {
    if (await check()) return;
    await new Promise((done) => { setTimeout(done, 50); });
  }
  throw new Error(`never happened: ${what}`);
}
