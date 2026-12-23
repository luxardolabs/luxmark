// Storage Module

// The welcome documents of earlier releases, which saved them as if the visitor had written them. One
// that was never edited is replaced by the current welcome document.
const OLD_WELCOMES = new Set([2121750105, 384269026, 3947470717]);

function fingerprint(text) { // 32-bit FNV-1a over UTF-16 code units
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    }
    return hash >>> 0;
}

export class Storage {
    constructor() {
        this.storageKey = 'markdown-editor-content';
        this.settingsKey = 'markdown-editor-settings';
        this.previewKey = 'markdown-editor-preview-running';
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

    isOldWelcome(text) {
        return OLD_WELCOMES.has(fingerprint(text));
    }

    markPreview(running) {
        try {
            if (running) {
                localStorage.setItem(this.previewKey, '1');
            } else {
                localStorage.removeItem(this.previewKey);
            }
        } catch {
            // the document could not be stored either, and that is shown
        }
    }

    previewNeverFinished() {
        try {
            return localStorage.getItem(this.previewKey) !== null;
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

    async exportAsPDF(element, filename = 'document.pdf') {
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
            const totalHeight = Math.max(clone.offsetHeight, 1);
            const page = document.createElement('canvas');
            page.width = clone.offsetWidth * scale;
            page.height = pageHeight * scale;
            const context = page.getContext('2d');

            for (let y = 0; y < totalHeight; y += pageHeight * pagesPerCanvas) {
                const height = Math.min(pageHeight * pagesPerCanvas, totalHeight - y);
                const canvas = await html2canvas(clone, {
                    y,
                    height,
                    scale,
                    useCORS: true,
                    logging: false,
                    backgroundColor: '#ffffff'
                });
                for (let top = 0; top < height; top += pageHeight) {
                    if (y + top > 0) {
                        pdf.addPage();
                    }
                    context.fillStyle = 'white';
                    context.fillRect(0, 0, page.width, page.height);
                    context.drawImage(canvas, 0, -top * scale);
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