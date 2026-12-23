// Storage Module

// Every welcome document so far, the current one last. A stored one was never edited, so the visitor
// gets the current one. tests/storage.test.js says so when a changed one is missing here.
const WELCOMES = new Set([2121750105, 384269026, 3947470717, 397024117]);

// How long a preview mark (markPreview) can be another tab at work rather than one that hung
const FRESH_MARK_MS = 3000;

function fingerprint(text) { // 32-bit FNV-1a over UTF-16 code units
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    }
    return hash >>> 0;
}

// Where each page of a laid-out document starts and ends: a page stops above a line of text or an image
// that would not fit whole, unless that leaves it less than half full.
export function pageBreaks(root, pageHeight) {
    const origin = root.getBoundingClientRect().top;
    const boxes = [...root.querySelectorAll('img')].map((image) => image.getBoundingClientRect());
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    while (texts.nextNode()) {
        range.selectNodeContents(texts.currentNode);
        boxes.push(...range.getClientRects());
    }
    const lines = boxes.map((box) => ({ top: Math.floor(box.top - origin), bottom: Math.ceil(box.bottom - origin) }))
        .sort((a, b) => a.top - b.top);

    const height = Math.max(root.offsetHeight, 1);
    const pages = [];
    let from = 0; // lines before this one end above the current page
    for (let top = 0; top < height;) {
        let bottom = Math.min(top + pageHeight, height);
        while (from < lines.length && lines[from].bottom <= top) {
            from += 1;
        }
        for (let cut = null; cut !== bottom && bottom < height;) { // again: table cells sit side by side
            cut = bottom;
            for (let n = from; n < lines.length && lines[n].top < bottom; n++) {
                if (lines[n].bottom > bottom && lines[n].top > top + pageHeight / 2) {
                    bottom = lines[n].top;
                }
            }
        }
        pages.push({ top, bottom });
        top = bottom;
    }
    return pages;
}

export class Storage {
    constructor() {
        this.storageKey = 'markdown-editor-content';
        this.settingsKey = 'markdown-editor-settings';
        this.previewKey = 'markdown-editor-preview-running';
        this.tab = Math.random().toString(36).slice(2);
    }

    // Content storage
    // Writes only over the text this tab last saw there: 'saved', 'conflict' or 'failed'
    saveContent(content, expected) {
        try {
            const now = localStorage.getItem(this.storageKey) || '';
            if (now !== expected && now !== content) {
                return 'conflict';
            }
            localStorage.setItem(this.storageKey, content);
            return 'saved';
        } catch (e) {
            console.error('Failed to save content:', e);
            return 'failed';
        }
    }

    isWelcome(text) {
        return WELCOMES.has(fingerprint(text));
    }

    markPreview(running) {
        try {
            if (running) {
                localStorage.setItem(this.previewKey, `${this.tab} ${Date.now()}`);
            } else if (localStorage.getItem(this.previewKey)?.startsWith(`${this.tab} `)) {
                localStorage.removeItem(this.previewKey); // never another tab's mark
            }
        } catch {
            // the document could not be stored either, and that is shown
        }
    }

    previewNeverFinished() {
        try {
            const mark = localStorage.getItem(this.previewKey);
            // A fresh mark is another tab at work, not one that hung
            return mark !== null && !(Date.now() - Number(mark.split(' ')[1]) < FRESH_MARK_MS);
        } catch {
            return false;
        }
    }

    loadContent() {
        try {
            return localStorage.getItem(this.storageKey) || null;
        } catch (e) {
            console.error('Failed to load content:', e);
            return null;
        }
    }

    clearContent() {
        try {
            localStorage.removeItem(this.storageKey);
            return true;
        } catch (e) {
            console.error('Failed to clear content:', e);
            return false;
        }
    }

    // Settings storage
    saveSettings(settings) {
        try {
            localStorage.setItem(this.settingsKey, JSON.stringify(settings));
            return true;
        } catch (e) {
            console.error('Failed to save settings:', e);
            return false;
        }
    }

    loadSettings() {
        try {
            const settings = localStorage.getItem(this.settingsKey);
            return settings ? JSON.parse(settings) : null;
        } catch (e) {
            console.error('Failed to load settings:', e);
            return null;
        }
    }

    // Export functions
    exportAsMarkdown(content, filename = 'document.md') {
        const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
        this.downloadBlob(blob, filename);
    }

    exportAsHTML(html, styles, filename = 'document.html') {
        const fullHTML = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${filename.replace('.html', '')}</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            line-height: 1.6;
            color: #333;
            max-width: 800px;
            margin: 40px auto;
            padding: 0 20px;
        }
        pre {
            background: #f5f5f5;
            padding: 1em;
            border-radius: 4px;
            overflow-x: auto;
        }
        code {
            background: #f5f5f5;
            padding: 0.2em 0.4em;
            border-radius: 3px;
            font-family: 'Consolas', 'Monaco', monospace;
        }
        pre code {
            background: none;
            padding: 0;
        }
        blockquote {
            border-left: 4px solid #ddd;
            padding-left: 1em;
            color: #666;
            margin: 1em 0;
        }
        table {
            border-collapse: collapse;
            width: 100%;
            margin: 1em 0;
        }
        th, td {
            border: 1px solid #ddd;
            padding: 0.5em;
            text-align: left;
        }
        th {
            background: #f5f5f5;
            font-weight: 600;
        }
        img {
            max-width: 100%;
            height: auto;
        }
        a {
            color: #3498db;
            text-decoration: none;
        }
        a:hover {
            text-decoration: underline;
        }
        .task-list-item {
            list-style: none;
        }
        .footnotes {
            font-size: 0.9em;
            border-top: 1px solid #ddd;
            margin-top: 2em;
            padding-top: 1em;
        }
        ${styles || ''}
    </style>
</head>
<body>
    <article class="markdown-body">
        ${html}
    </article>
</body>
</html>`;

        const blob = new Blob([fullHTML], { type: 'text/html;charset=utf-8' });
        this.downloadBlob(blob, filename);
    }

    async exportAsPDF(element, filename = 'document.pdf', onProgress = () => {}) {
        // Draw a copy a few A4 pages at a time. One canvas for the whole document would pass the
        // browser's size limit on a long one; iOS Safari's is the lowest, 16.7 million pixels.
        const pagesPerCanvas = 4;
        const scale = 2;
        const clone = element.cloneNode(true);
        clone.removeAttribute('id');
        clone.classList.add('pdf-page');
        clone.style.maxWidth = 'none';
        document.body.appendChild(clone);

        try {
            const { jsPDF } = window.jspdf;
            const pdf = new jsPDF('p', 'mm', 'a4');
            const pageHeight = Math.floor((clone.offsetWidth * 297) / 210);
            const pages = pageBreaks(clone, pageHeight);
            const page = document.createElement('canvas');
            page.width = clone.offsetWidth * scale;
            page.height = pageHeight * scale;
            const context = page.getContext('2d');

            for (let first = 0; first < pages.length; first += pagesPerCanvas) {
                onProgress(first + 1, pages.length);
                const slice = pages.slice(first, first + pagesPerCanvas);
                const y = slice[0].top;
                const canvas = await html2canvas(clone, {
                    y,
                    height: slice.at(-1).bottom - y,
                    scale,
                    useCORS: true,
                    logging: false,
                    backgroundColor: '#ffffff'
                });
                for (const [index, { top, bottom }] of slice.entries()) {
                    if (first + index > 0) {
                        pdf.addPage();
                    }
                    const height = (bottom - top) * scale;
                    context.fillStyle = 'white';
                    context.fillRect(0, 0, page.width, page.height);
                    context.drawImage(canvas, 0, (top - y) * scale, page.width, height, 0, 0, page.width, height);
                    // JPEG: jsPDF stores a PNG's pixels uncompressed
                    pdf.addImage(page.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, 210, (pageHeight * 210) / clone.offsetWidth);
                }
            }

            pdf.save(filename);
            return true;
        } catch (error) {
            console.error('PDF export failed:', error);
            // html2canvas leaves its own copy of the page behind when it fails
            document.querySelectorAll('.html2canvas-container').forEach((frame) => frame.remove());
            return false;
        } finally {
            clone.remove();
        }
    }

    downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }
}