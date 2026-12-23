// Preview DOM Module: work on the rendered, already sanitized document

// GitHub's heading anchors: lower case, spaces to hyphens, punctuation and emoji dropped
export function slug(text) {
    return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
}

// Gives every heading an id, and points the document's own #links at them. The prefix keeps a heading
// called "Preview" or "Notification" from taking an id the app or its styles use.
export function linkHeadings(root) {
    const ids = new Map();
    for (const heading of root.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
        const base = slug(heading.textContent);
        let name = base;
        for (let n = 1; ids.has(name); n++) {
            name = `${base}-${n}`;
        }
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

// KaTeX draws each formula twice, as MathML and as positioned HTML, and its stylesheet hides one of
// them. Outside the app there is no stylesheet, so an export carries one.
export function mathAsMarkup(preview) {
    const copy = preview.cloneNode(true);
    copy.querySelectorAll('.katex-html').forEach((element) => element.remove());
    return copy.innerHTML;
}

// For plain text and chat apps: the formula as it was written, dollar signs included
export function mathAsSource(preview) {
    const copy = preview.cloneNode(true);
    copy.querySelectorAll('[data-math]').forEach((element) => element.replaceWith(element.dataset.math));
    copy.removeAttribute('id');
    copy.classList.add('pdf-page'); // innerText needs a layout, so it is drawn off-screen
    document.body.appendChild(copy);
    const text = copy.innerText;
    copy.remove();
    return { html: copy.innerHTML, text };
}
