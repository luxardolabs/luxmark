// Main Application Module
import { Editor } from './editor.js';
import { FileOpenError, readDocument, setupFileDrop } from './file-open.js';
import { MarkdownParser } from './markdown-parser.js';
import { linkHeadings, makeAccessible, mathAsMarkup, mathAsSource } from './preview-dom.js';
import { Storage } from './storage.js';

const UNSAVED_REASON = {
    failed: 'Not saved: this browser refused to store the document. Download it to keep it.',
    conflict: 'Not saved: this document was changed in another tab.',
};

// A preview slower than FAST_RENDER_MS waits for a pause in typing; one slower than SLOW_RENDER_MS
// turns itself off, since every keystroke would freeze the editor that long.
const FAST_RENDER_MS = 50;
const SLOW_RENDER_MS = 5000;
const PREVIEW_OFF_REASON = {
    unfinished: 'The preview is off: it did not finish the last time this document was open.',
    slow: 'The preview is paused: this document takes too long to draw.',
};

// Nested multi-column boxes take exponential time to lay out in Chromium and WebKit
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    for (const property of Array.from(node.style || [])) {
        if (/^(-webkit-)?column(s|-width|-count)$/.test(property)) {
            node.style.removeProperty(property);
        }
    }
});

// A browser can hold an index.html from an earlier release and fetch this script fresh
function pageIsOutdated() {
    return document.getElementById('conflict-bar') === null;
}

function reloadOnce() {
    try {
        if (sessionStorage.getItem('markdown-editor-reloaded') !== null) {
            return false;
        }
        sessionStorage.setItem('markdown-editor-reloaded', '1');
    } catch {
        return false; // with no way to remember it, a reload could repeat forever
    }
    window.location.reload();
    return true;
}

class MarkdownEditorApp {
    constructor() {
        this.editor = null;
        this.parser = new MarkdownParser();
        this.storage = new Storage();
        this.previewElement = document.getElementById('preview');
        // Looked up once, before any document is rendered: a document's own HTML can carry these ids.
        this.notificationElement = document.getElementById('notification');
        this.wordCountElement = document.getElementById('word-count');
        this.charCountElement = document.getElementById('char-count');
        this.lineCountElement = document.getElementById('line-count');
        this.aboutDialog = document.getElementById('about-dialog');
        this.aboutVersionElement = document.getElementById('about-version');
        // The text as last opened: replacing anything else asks first
        this.openedText = '';
        this.loaded = false; // nothing is saved until the stored document is in the editor
        this.storedText = ''; // what storage held when this tab last read or wrote it
        this.savedText = ''; // the editor's text at that moment
        this.unsaved = null; // null, 'failed' or 'conflict'
        this.renderCount = 0;
        this.renderMs = 0; // how long the last render took
        this.renderTimer = null; // a render waiting for a pause in typing
        this.previewStale = true; // the preview does not show the editor's text yet
        this.previewPaused = false;
        this.saveStateElement = document.getElementById('save-state');
        this.aboutButton = document.getElementById('btn-about');
        this.dropZone = document.getElementById('drop-zone');
        this.conflictBar = document.getElementById('conflict-bar');
        this.previewBar = document.getElementById('preview-bar');
        this.settings = {
            theme: 'light',
            editorTheme: 'default',
            autoSave: true,
            autoSaveInterval: 30000, // 30 seconds
            paneRatio: 0.5,
            previewFont: 'system-ui, -apple-system, sans-serif',
            previewWidth: '1200px'
        };

        this.initialize();
    }

    initialize() {
        // Load settings
        const savedSettings = this.storage.loadSettings();
        if (savedSettings) {
            this.settings = { ...this.settings, ...savedSettings };
        }

        // Initialize editor
        this.editor = new Editor(
            document.querySelector('.editor-pane'),
            () => this.handleContentChange()
        );

        // Load the document before anything else can fail, and before any save can run
        this.loadDocument();

        // Setup UI
        this.setupEventListeners();
        this.setupResizer();
        this.applyTheme();
        this.applyFont();
        this.applyPreviewWidth();

        this.editor.focus();

        // Start auto-save
        if (this.settings.autoSave) {
            this.startAutoSave();
        }
    }

    loadDocument() {
        this.previewPaused = this.storage.previewNeverFinished();
        this.storedText = this.storage.loadContent() || '';
        const isNew = this.storedText.trim() === '' || this.storage.isWelcome(this.storedText);
        if (!isNew) {
            this.editor.setValue(this.storedText);
            this.editor.clearHistory(); // so undo cannot go back to the empty editor
        }
        this.savedText = this.editor.getValue();
        this.loaded = true;
        if (isNew) {
            this.previewPaused = false;
            this.loadWelcomeFile();
        } else if (this.previewPaused) {
            this.pausePreview('unfinished');
        }
    }

    save() {
        if (!this.loaded) {
            return;
        }
        const text = this.editor.getValue();
        this.unsaved = null;
        if (text !== this.savedText) {
            const result = this.storage.saveContent(text, this.storedText);
            if (result === 'saved') {
                this.storedText = text;
                this.savedText = text;
            } else {
                this.unsaved = result;
            }
        }
        this.saveStateElement.hidden = this.unsaved === null;
        this.saveStateElement.textContent = UNSAVED_REASON[this.unsaved] || '';
        if (this.unsaved === 'conflict') {
            this.conflictBar.hidden = false;
        }
    }

    // Another tab wrote the document: this tab keeps its text, and the reader picks a side
    resolveConflict(useOther) {
        this.conflictBar.hidden = true;
        this.storedText = this.storage.loadContent() || '';
        if (useOther) {
            this.savedText = this.storedText;
            this.editor.setValue(this.storedText); // undo brings this tab's text back
            this.savedText = this.editor.getValue();
        } else {
            this.savedText = null; // whatever the editor holds is unsaved
        }
        this.save();
    }

    setupEventListeners() {
        window.addEventListener('storage', (e) => {
            if (e.key === this.storage.storageKey || e.key === null) {
                this.conflictBar.hidden = (this.storage.loadContent() || '') === this.storedText;
            }
        });
        document.getElementById('btn-use-other').addEventListener('click', () => this.resolveConflict(true));
        document.getElementById('btn-keep-mine').addEventListener('click', () => this.resolveConflict(false));
        document.getElementById('btn-show-preview').addEventListener('click', () => this.resumePreview());

        // Open a file: the toolbar button, or a drop anywhere on the window
        const fileInput = document.getElementById('file-input');
        document.getElementById('btn-open').addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => {
            const files = Array.from(fileInput.files);
            fileInput.value = ''; // so picking the same file again still fires change
            if (files.length > 0) {
                this.openFiles(files);
            }
        });
        setupFileDrop(window, this.dropZone, (files) => this.openFiles(files));

        // About
        this.aboutButton.addEventListener('click', () => this.showAbout());
        this.aboutDialog.addEventListener('click', (e) => {
            if (e.target === this.aboutDialog) {
                this.aboutDialog.close(); // a click on the backdrop
            }
        });

        // Toolbar buttons
        document.getElementById('btn-clear').addEventListener('click', () => this.clearContent());
        document.getElementById('btn-copy-md').addEventListener('click', () => this.copyMarkdown());
        document.getElementById('btn-copy-html').addEventListener('click', () => this.copyHTML());
        document.getElementById('btn-copy-rich').addEventListener('click', () => this.copyRichText());
        document.getElementById('btn-copy-clean').addEventListener('click', () => this.copyClean());
        document.getElementById('btn-download-md').addEventListener('click', () => this.downloadMarkdown());
        document.getElementById('btn-download-txt').addEventListener('click', () => this.downloadText());
        document.getElementById('btn-download-html').addEventListener('click', () => this.downloadHTML());
        document.getElementById('btn-download-pdf').addEventListener('click', () => this.downloadPDF());
        document.getElementById('btn-toggle-theme').addEventListener('click', () => this.toggleTheme());

        // Font selector
        document.getElementById('font-selector').addEventListener('change', (e) => this.changeFont(e.target.value));

        // Width selector
        document.getElementById('width-selector').addEventListener('change', (e) => this.changePreviewWidth(e.target.value));

        // Save before unload
        window.addEventListener('beforeunload', (e) => {
            this.save();
            if (this.unsaved && this.editor.getValue() !== this.openedText) {
                e.preventDefault(); // the browser asks before the text is lost
            }
        });
        window.addEventListener('pagehide', () => this.previewFinished(this.renderCount));
        window.addEventListener('beforeprint', () => {
            if (this.renderTimer !== null) {
                this.updatePreview();
            }
        });
    }

    setupResizer() {
        const resizer = document.getElementById('resizer');
        const container = document.querySelector('.container');
        const editorPane = document.querySelector('.editor-pane');
        const previewPane = document.querySelector('.preview-pane');

        let isResizing = false;
        let startX = 0;
        let startWidth = 0;

        resizer.addEventListener('mousedown', (e) => {
            isResizing = true;
            startX = e.clientX;
            startWidth = editorPane.offsetWidth;
            document.body.style.cursor = 'col-resize';
            e.preventDefault();
        });

        document.addEventListener('mousemove', (e) => {
            if (!isResizing) return;

            const width = startWidth + (e.clientX - startX);
            const containerWidth = container.offsetWidth;
            const ratio = width / containerWidth;

            // Limit between 20% and 80%
            if (ratio >= 0.2 && ratio <= 0.8) {
                editorPane.style.flex = `0 0 ${width}px`;
                previewPane.style.flex = '1';
                this.settings.paneRatio = ratio;
            }
        });

        document.addEventListener('mouseup', () => {
            if (isResizing) {
                this.storage.saveSettings(this.settings);
            }
            isResizing = false;
            document.body.style.cursor = '';
        });

        // Apply saved ratio
        if (this.settings.paneRatio !== 0.5) {
            const containerWidth = container.offsetWidth;
            const width = containerWidth * this.settings.paneRatio;
            editorPane.style.flex = `0 0 ${width}px`;
            previewPane.style.flex = '1';
        }
    }

    handleContentChange() {
        // Save first: rendering is the step that can fail or hang
        if (this.settings.autoSave) {
            this.save();
        }
        this.updateStats();
        this.previewStale = true;
        clearTimeout(this.renderTimer);
        this.renderTimer = null;
        if (this.renderMs <= FAST_RENDER_MS) {
            this.updatePreview();
        } else {
            this.renderTimer = setTimeout(() => this.updatePreview(), Math.min(this.renderMs, 1000));
        }
    }

    pausePreview(reason) {
        this.previewPaused = true;
        this.previewBar.querySelector('span').textContent = PREVIEW_OFF_REASON[reason];
        this.previewBar.hidden = false;
    }

    // Everything exported comes from the preview, so it has to show the editor's text first
    previewReady() {
        if (this.renderTimer !== null) {
            this.updatePreview();
        }
        if (this.previewStale) {
            this.showNotification('Nothing to export: the preview is off or could not be drawn', 'error');
            return false;
        }
        return true;
    }

    resumePreview() {
        this.previewPaused = false;
        this.previewBar.hidden = true;
        this.updatePreview();
    }

    // The mark set before a render is taken off once the page has painted. A page that hangs never
    // takes it off, so the next visit opens the document without its preview.
    previewFinished(render) {
        if (!this.previewPaused && render === this.renderCount) {
            this.storage.markPreview(false);
        }
    }

    updatePreview() {
        if (!this.editor || !this.editor.editor) {
            return; // Editor not ready yet
        }
        if (this.previewPaused) {
            return;
        }

        clearTimeout(this.renderTimer);
        this.renderTimer = null;
        const render = ++this.renderCount;
        const started = performance.now();
        this.storage.markPreview(true);
        this.previewStale = false;
        try {
            this.renderPreview();
        } catch (error) {
            this.previewStale = true;
            console.error('Preview failed:', error);
            this.previewElement.textContent = 'This document could not be previewed.';
        }
        void this.previewElement.offsetHeight; // layout can be the slow part
        this.renderMs = performance.now() - started;
        if (this.renderMs > SLOW_RENDER_MS) {
            this.pausePreview('slow'); // the mark stays, so the next visit starts without the preview
            return;
        }
        const done = () => setTimeout(() => this.previewFinished(render), 500);
        if (document.hidden) { // no frames are painted in a background tab
            done();
        } else {
            requestAnimationFrame(() => requestAnimationFrame(done));
        }
    }

    renderPreview() {
        const html = this.parser.parse(this.editor.getValue());

        // Sanitize AT THE SINK, not upstream. The parser emits marked's output with KaTeX markup
        // spliced in afterwards, so this is the one place every byte that becomes live HTML passes
        // through. marked is not a sanitizer -- it dropped its `sanitize` option and documents
        // DOMPurify as the answer.
        //
        // A document can come from someone else (openFiles), so its markup is untrusted: unsanitized,
        // it could read the saved document out of localStorage. <style> is forbidden because its
        // rules apply to the whole page, so a document could hide the app, and auto-save would bring
        // that document back on every reload. <form> is forbidden because it could post what is typed
        // into it to another site.
        //
        // KaTeX lays glyphs out with inline `style` and highlight.js keys off `class`; DOMPurify
        // permits both by default, and MathML/SVG are in its default profile, so math and code
        // survive. Kept explicit so a future config tightening doesn't silently break rendering.
        this.previewElement.innerHTML = DOMPurify.sanitize(html, {
            ADD_ATTR: ['style', 'class'],
            FORBID_TAGS: ['style', 'form'],
            // A popover is drawn above the whole app; a label can press the app's own buttons
            FORBID_ATTR: ['popover', 'popovertarget', 'popovertargetaction', 'for'],
        });

        linkHeadings(this.previewElement);
        makeAccessible(this.previewElement);

        // Re-run syntax highlighting for dynamically added code blocks
        this.previewElement.querySelectorAll('pre code').forEach((block) => {
            hljs.highlightElement(block);
        });
    }

    updateStats() {
        if (!this.editor || !this.editor.editor) {
            return; // Editor not ready yet
        }

        const stats = this.editor.getStats();
        this.wordCountElement.textContent = `${stats.words} words`;
        this.charCountElement.textContent = `${stats.chars} characters`;
        this.lineCountElement.textContent = `${stats.lines} line${stats.lines !== 1 ? 's' : ''}`;
    }

    async showAbout() {
        this.aboutDialog.showModal();
        try {
            // Written into the image at build time; a plain checkout has none, and shows no version
            const response = await fetch('version.json');
            if (response.ok) {
                const { version } = await response.json();
                this.aboutVersionElement.textContent = `Version ${version}`;
                this.aboutVersionElement.hidden = version === 'unknown'; // an image built by hand
            }
        } catch (error) {
            console.error('Failed to load version:', error);
        }
    }

    async openFiles(files) {
        this.aboutDialog.close(); // it would cover the outcome
        let opened;
        try {
            opened = await readDocument(files);
        } catch (error) {
            if (!(error instanceof FileOpenError)) {
                console.error('Failed to open file:', error);
            }
            this.showNotification(error instanceof FileOpenError ? error.message : 'Failed to open file', 'error');
            return;
        }

        const current = this.editor.getValue();
        const edited = current.trim() !== '' && current !== this.openedText;
        if (edited && !confirm(`Open ${opened.name}? It replaces the document in the editor.`)) {
            return;
        }

        this.showDocument(opened.text);
        this.previewElement.parentElement.scrollTop = 0;
        this.editor.focus();
        if (opened.warning) {
            this.showNotification(`Opened ${opened.name}. ${opened.warning}`, 'error');
        } else {
            this.showNotification(`Opened ${opened.name}`);
        }
    }

    // Put a document in the editor that is safe to replace until it is edited
    showDocument(text) {
        this.previewPaused = false;
        this.previewBar.hidden = true;
        this.renderMs = 0;
        this.editor.setValue(text);
        this.openedText = this.editor.getValue(); // as the editor holds it: line endings normalized
    }

    clearContent() {
        if (confirm('Clear all content? This cannot be undone.')) {
            this.previewPaused = false;
            this.previewBar.hidden = true;
            this.renderMs = 0;
            this.editor.setValue('');
            this.showNotification('Content cleared');
        }
    }

    async copyMarkdown() {
        const content = this.editor.getValue();
        try {
            await navigator.clipboard.writeText(content);
            this.showNotification('Markdown copied to clipboard!');
        } catch {
            // Fallback for older browsers
            const textarea = document.createElement('textarea');
            textarea.value = content;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();

            try {
                document.execCommand('copy');
                this.showNotification('Markdown copied to clipboard!');
            } catch {
                this.showNotification('Failed to copy', 'error');
            }

            document.body.removeChild(textarea);
        }
    }

    async copyHTML() {
        if (!this.previewReady()) return;
        const html = mathAsMarkup(this.previewElement);
        try {
            await navigator.clipboard.writeText(html);
            this.showNotification('HTML copied to clipboard!');
        } catch {
            // Fallback for older browsers
            const textarea = document.createElement('textarea');
            textarea.value = html;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();

            try {
                document.execCommand('copy');
                this.showNotification('HTML copied to clipboard!');
            } catch {
                this.showNotification('Failed to copy', 'error');
            }

            document.body.removeChild(textarea);
        }
    }

    async copyRichText() {
        if (!this.previewReady()) return;
        try {
            const html = mathAsMarkup(this.previewElement);
            const blob = new Blob([html], { type: 'text/html' });
            const clipboardItem = new ClipboardItem({
                'text/html': blob
            });
            await navigator.clipboard.write([clipboardItem]);
            this.showNotification('Rich text copied! Paste into Word/Google Docs.');
        } catch {
            // Fallback: select and copy the preview content
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(this.previewElement);
            selection.removeAllRanges();
            selection.addRange(range);

            try {
                document.execCommand('copy');
                selection.removeAllRanges();
                this.showNotification('Rich text copied! Paste into Word/Google Docs.');
            } catch {
                selection.removeAllRanges();
                this.showNotification('Failed to copy', 'error');
            }
        }
    }

    async copyClean() {
        if (!this.previewReady()) return;
        try {
            const { html, text: plainText } = mathAsSource(this.previewElement);
            const htmlBlob = new Blob([html], { type: 'text/html' });
            const textBlob = new Blob([plainText], { type: 'text/plain' });
            const clipboardItem = new ClipboardItem({
                'text/html': htmlBlob,
                'text/plain': textBlob
            });
            await navigator.clipboard.write([clipboardItem]);
            this.showNotification('Clean copy! Paste into Slack, chat apps, etc.');
        } catch {
            // Fallback: use the browser's native selection copy
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(this.previewElement);
            selection.removeAllRanges();
            selection.addRange(range);
            try {
                document.execCommand('copy');
                selection.removeAllRanges();
                this.showNotification('Clean copy! Paste into Slack, chat apps, etc.');
            } catch {
                selection.removeAllRanges();
                this.showNotification('Failed to copy', 'error');
            }
        }
    }

    downloadMarkdown() {
        const content = this.editor.getValue();
        const filename = prompt('Enter filename:', 'document.md');
        if (filename) {
            this.storage.exportAsMarkdown(content, filename.endsWith('.md') ? filename : filename + '.md');
            this.showNotification('Markdown downloaded');
        }
    }

    downloadText() {
        if (!this.previewReady()) return;
        const { text } = mathAsSource(this.previewElement);
        const filename = prompt('Enter filename:', 'document.txt');
        if (filename) {
            const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
            this.storage.downloadBlob(blob, filename.endsWith('.txt') ? filename : filename + '.txt');
            this.showNotification('Text downloaded');
        }
    }

    downloadHTML() {
        if (!this.previewReady()) return;
        const html = mathAsMarkup(this.previewElement);
        const filename = prompt('Enter filename:', 'document.html');
        if (filename) {
            this.storage.exportAsHTML(html, null, filename.endsWith('.html') ? filename : filename + '.html');
            this.showNotification('HTML downloaded');
        }
    }

    async downloadPDF() {
        if (!this.previewReady()) return;
        const filename = prompt('Enter filename:', 'document.pdf');
        if (filename) {
            this.showNotification('Generating PDF...', 'success', null);
            const success = await this.storage.exportAsPDF(
                this.previewElement,
                filename.endsWith('.pdf') ? filename : filename + '.pdf',
                (page, pages) => this.showNotification(`Generating PDF: page ${page} of ${pages}`, 'success', null)
            );
            if (success) {
                this.showNotification('PDF downloaded');
            } else {
                this.showNotification('PDF export failed', 'error');
            }
        }
    }

    toggleTheme() {
        const isDark = document.body.classList.toggle('dark-theme');
        this.settings.theme = isDark ? 'dark' : 'light';
        this.settings.editorTheme = isDark ? 'monokai' : 'default';
        this.editor.setTheme(this.settings.editorTheme);
        this.storage.saveSettings(this.settings);
    }

    applyTheme() {
        if (this.settings.theme === 'dark') {
            document.body.classList.add('dark-theme');
            this.editor.setTheme('monokai');
        }
    }

    applyPreviewWidth() {
        this.previewElement.style.maxWidth = this.settings.previewWidth;
        const widthSelector = document.getElementById('width-selector');
        widthSelector.value = this.settings.previewWidth;
    }

    changePreviewWidth(width) {
        this.settings.previewWidth = width;
        this.previewElement.style.maxWidth = width;
        this.storage.saveSettings(this.settings);
        this.showNotification('Preview width changed!');
    }

    applyFont() {
        this.previewElement.style.fontFamily = this.settings.previewFont;
        // Update the font selector to match saved setting
        const fontSelector = document.getElementById('font-selector');
        fontSelector.value = this.settings.previewFont;
    }

    changeFont(fontFamily) {
        this.settings.previewFont = fontFamily;
        this.previewElement.style.fontFamily = fontFamily;
        this.storage.saveSettings(this.settings);
        this.showNotification('Font changed!');
    }

    startAutoSave() {
        setInterval(() => this.save(), this.settings.autoSaveInterval);
    }

    // Hides itself after `duration` ms, or stays until the next one when that is null
    showNotification(message, type = 'success', duration = 3000) {
        const notification = this.notificationElement;
        notification.textContent = message;
        notification.className = `notification ${type} show`;

        clearTimeout(this.notificationTimer);
        if (duration !== null) {
            this.notificationTimer = setTimeout(() => notification.classList.remove('show'), duration);
        }
    }

    async loadWelcomeFile() {
        let text = '# Welcome to LuxMark! 🚀\n\nStart typing your markdown here...';
        try {
            const response = await fetch(`welcome-to-luxmark.md?t=${Date.now()}`);
            if (response.ok) {
                text = await response.text();
            }
        } catch (error) {
            console.error('Failed to load welcome file:', error);
        }
        if (this.editor.getValue() !== '') {
            return; // a file was opened, or typing began, while this loaded
        }
        // Not saved until it is edited, so every visit until then shows the current one
        this.loaded = false;
        this.showDocument(text);
        this.editor.clearHistory();
        this.savedText = this.editor.getValue();
        this.loaded = true;
    }
}

// Initialize app when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    if (pageIsOutdated() && reloadOnce()) {
        return;
    }
    new MarkdownEditorApp();
});
