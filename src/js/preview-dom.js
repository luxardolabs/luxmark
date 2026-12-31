// Preview DOM Module: work on the rendered, already sanitized document

// GitHub's heading anchors: lower case, spaces to hyphens, punctuation and emoji dropped
export function slug(text) {
    return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
}

// A copy with each formula as it was written, dollar signs included
function withMathSource(root) {
    const copy = root.cloneNode(true);
    for (const math of copy.querySelectorAll('[data-math]')) {
        const source = document.createElement('span');
        source.style.whiteSpace = 'pre'; // a line break ends a TeX comment
        source.textContent = math.dataset.math;
        math.replaceWith(source);
    }
    return copy;
}

// Gives every heading an id, and points the document's own #links at them. The prefix keeps a heading
// called "Preview" or "Notification" from taking an id the app or its styles use.
export function linkHeadings(root) {
    const ids = new Map();
    const repeats = new Map(); // the last number given to each repeated heading
    for (const heading of root.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
        const base = slug(withMathSource(heading).textContent);
        let name = base;
        let n = repeats.get(base) ?? 0;
        while (ids.has(name)) {
            n += 1;
            name = `${base}-${n}`;
        }
        repeats.set(base, n);
        heading.id ||= `user-content-${name}`;
        ids.set(name, heading.id);
    }
    for (const link of root.querySelectorAll('a[href^="#"]')) {
        let target = link.getAttribute('href').slice(1);
        try {
            target = decodeURIComponent(target);
        } catch {
            // a stray %: look it up as written
        }
        const id = ids.get(slug(target));
        if (id && !root.querySelector(`[id="${CSS.escape(target)}"]`)) {
            link.setAttribute('href', `#${encodeURIComponent(id)}`);
        }
    }
}

// A task's own words: what follows its checkbox, up to anything that is not running text. It reads a
// bounded number of nodes, so a document full of tasks costs no more than its length.
const RUNNING_TEXT = /^(?:A|ABBR|B|BDI|BDO|BIG|BR|CITE|CODE|DATA|DEL|DFN|EM|FONT|I|IMG|INS|KBD|LABEL|MARK|PICTURE|Q|RB|RUBY|S|SAMP|SMALL|SOURCE|SPAN|STRIKE|STRONG|SUB|SUP|TIME|TT|U|VAR|WBR)$/;

function taskName(box) {
    const walker = document.createTreeWalker(box.closest('li'), NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    walker.currentNode = box;
    let name = '';
    for (let read = 0; read < 200 && name.length < 200; read++) {
        const node = walker.nextNode();
        if (!node) break;
        if (node.nodeType === Node.TEXT_NODE) {
            name += node.data.slice(0, 200);
        } else if (/^(?:svg|RT|RP)$/.test(node.nodeName)) {
            while (walker.lastChild()); // a drawing, or how the word before it is said
        } else if (!RUNNING_TEXT.test(node.nodeName)) {
            break;
        } else if (node.hasAttribute('data-math') || node.hasAttribute('data-footnote-ref')) {
            name += (node.getAttribute('data-math') ?? '').slice(0, 200);
            while (walker.lastChild()); // past what is drawn for it
        } else if (node.nodeName === 'IMG') {
            name += node.alt.slice(0, 200);
        } else if (node.nodeName === 'BR') {
            name += ' ';
        }
    }
    return name.replace(/\s+/g, ' ').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') || 'Task';
}

// Names each task's checkbox, and lets the keyboard scroll wide code and formulas. A task's checkbox comes
// first in its item; any other one, or one its author named, is left as written.
export function makeAccessible(root) {
    const tasks = ':is(li, li > p:first-child) > input[type="checkbox"]:first-child:not([aria-label], [aria-labelledby], [title])';
    for (const box of root.querySelectorAll(tasks)) {
        // closest, not box.labels: that searches the whole document for each checkbox
        if (!box.previousSibling?.textContent.trim() && !box.closest('label')) box.setAttribute('aria-label', taskName(box));
    }
    root.querySelectorAll('pre code, .katex-display').forEach((element) => { element.tabIndex = 0; });
}

// KaTeX draws each formula twice, as MathML and as positioned HTML, and its stylesheet hides one of
// them. Outside the app there is no stylesheet, so an export carries one.
export function mathAsMarkup(preview) {
    const copy = preview.cloneNode(true);
    copy.querySelectorAll('.katex-html').forEach((element) => element.remove());
    // The sanitizer drops the tags around KaTeX's copy of the source but leaves its text, which Firefox shows
    for (const math of copy.querySelectorAll('math')) {
        [...math.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).forEach((node) => node.remove());
    }
    return copy.innerHTML;
}

// For plain text and chat apps
export function mathAsSource(preview) {
    const copy = withMathSource(preview);
    copy.removeAttribute('id');
    copy.classList.add('pdf-page'); // innerText needs a layout, so it is drawn off-screen
    document.body.appendChild(copy);
    const text = copy.innerText;
    copy.remove();
    return { html: copy.innerHTML, text };
}
