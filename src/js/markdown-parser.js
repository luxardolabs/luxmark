// Markdown Parser Module

// Math is found while marked reads the source, not in the HTML it makes: KaTeX must get what was
// typed (marked's HTML has &lt; for <, <br> for a line end and \ for \\), and a `$` in code, a link
// address or an HTML attribute is never math.

// $$ ... $$ that starts a line and ends one. No blank line inside: a lone $$ in prose stays text.
const BLOCK_MATH = /^ {0,3}\$\$((?:\\.|\\(?=\n)|\$(?!\$)|(?!\n[ \t]*\n)[^\\$])+?)\$\$[ \t]*(?:\n+|$)/;
// $$ ... $$ inside a line of text
const INLINE_DISPLAY_MATH = /^\$\$((?:\\[\s\S]|\$(?!\$)|[^\\$])+?)\$\$/;
const INLINE_MATH = /^\$((?:\\.|[^\\$\n`])+)\$(?=([\w{])?)/;
const LATEX = /[\\^_{}]/;

// A power, a one-letter name with a short index, or a leading command: never a price, a $SHELL_NAME or
// a file_name
const SURELY_MATH = /^\s*\\[a-zA-Z]|\^|(?<![a-zA-Z])[a-zA-Z]_(?:[{\\]|(?:\d+|[a-zA-Z])(?![a-zA-Z0-9]))/;

// `glued`: a letter, digit or { follows the closing $, as in "$HOME and $PATH" but also "$x_1$s"
function looksLikeInlineMath(source, glued) {
    const math = source.trim();
    if (/^\d[\d_.,]*$/.test(math)) return false; // a number: 10_000
    if ((glued || math !== source) && !SURELY_MATH.test(math)) return false;
    if (LATEX.test(math)) return !/^\d+(?:\.\d+)?[KMB]?\s*[-+~]?\s/i.test(math);
    if (/^\d/.test(math)) return false; // currency
    return /^[a-zA-Z]$/.test(math) || /[+\-*/=<>]/.test(math) || !/[a-zA-Z\s]/.test(math);
}

function escapeHtml(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderMath(math, displayMode) {
    try {
        const html = katex.renderToString(math.trim(), { displayMode, throwOnError: false });
        // The source goes along for the plain-text exports (preview-dom.js)
        const fence = displayMode ? '$$' : '$';
        return `<span data-math="${escapeHtml(fence + math.trim() + fence)}">${html}</span>`;
    } catch (e) {
        console.error('Math rendering error:', e);
        return `<code class="math-error">${escapeHtml(math)}</code>`;
    }
}

const mathExtension = {
    extensions: [
        {
            name: 'blockMath',
            level: 'block',
            start(src) {
                // Only this paragraph: marked asks again for each one
                const end = src.indexOf('\n\n');
                return (end < 0 ? src : src.slice(0, end)).match(/^ {0,3}\$\$/m)?.index;
            },
            tokenizer(src) {
                const match = BLOCK_MATH.exec(src);
                return match ? { type: 'blockMath', raw: match[0], math: match[1] } : undefined;
            },
            renderer: ({ math }) => `<p>${renderMath(math, true)}</p>\n`
        },
        {
            name: 'inlineMath',
            level: 'inline',
            start(src) {
                const index = src.indexOf('$');
                return index < 0 ? undefined : index;
            },
            tokenizer(src) {
                const display = INLINE_DISPLAY_MATH.exec(src);
                if (display && (display[1] === display[1].trim() || LATEX.test(display[1]))) {
                    return { type: 'inlineMath', raw: display[0], math: display[1], display: true };
                }
                const inline = INLINE_MATH.exec(src);
                const math = inline?.[1];
                return math && looksLikeInlineMath(math, inline[2] !== undefined)
                    ? { type: 'inlineMath', raw: inline[0], math, display: false }
                    : undefined;
            },
            renderer: ({ math, display }) => renderMath(math, display)
        }
    ],
    renderer: {
        image(token) {
            // The alt text is an attribute: it keeps the source, not KaTeX's HTML
            for (const child of token.tokens ?? []) {
                if (child.type === 'inlineMath') {
                    child.type = 'text';
                    child.text = escapeHtml(child.raw);
                }
            }
            return false; // marked's own renderer writes the image
        }
    }
};

export class MarkdownParser {
    constructor() {
        this.setupMarked();
    }

    setupMarked() {
        // Create a new instance of Marked with extensions
        const markedInstance = new marked.Marked();
        
        // Configure GFM settings
        markedInstance.use({
            gfm: true,
            breaks: true,
            headerIds: true,
            mangle: false
        });
        
        // Add footnote support if available
        if (window.markedFootnote) {
            markedInstance.use(window.markedFootnote());
        }

        markedInstance.use(mathExtension);

        // Configure syntax highlighting
        markedInstance.setOptions({
            highlight: function(code, lang) {
                if (lang && hljs.getLanguage(lang)) {
                    try {
                        return hljs.highlight(code, { language: lang }).value;
                    } catch (e) {
                        console.error('Highlight error:', e);
                    }
                }
                return hljs.highlightAuto(code).value;
            }
        });
        
        // Store the instance
        this.marked = markedInstance;
    }

    parse(markdown) {
        return this.marked.parse(markdown);
    }
}
