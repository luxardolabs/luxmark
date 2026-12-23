// File Open Module: a document dropped anywhere on the window, or picked with the Open button

// Bigger documents would not fit the browser's localStorage quota, so auto-save would silently stop.
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set(['md', 'markdown', 'mdown', 'mkd', 'mkdn', 'mdwn', 'mdx', 'txt', 'text']);
const TEXT_TYPES = new Set(['text/markdown', 'text/x-markdown', 'text/plain']);

// A refusal whose message is written for the person who dropped the file.
export class FileOpenError extends Error {}

export function looksLikeMarkdown({ name, type }) {
    const dot = name.lastIndexOf('.');
    if (dot > 0) {
        return TEXT_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
    }
    // No extension (README, LICENSE): go by the type if there is one. decodeText refuses binaries.
    return type === '' || TEXT_TYPES.has(type);
}

// The text of the file, or null for a binary. onWarning gets a message when some of it was guessed.
export function decodeText(bytes, onWarning = () => {}) {
    // Windows editors save "Unicode" as UTF-16 with a byte order mark.
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(bytes);
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(bytes);
    }
    if (bytes.includes(0)) {
        return null; // binary
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        // Not clean UTF-8. If more characters decode than fail, it is UTF-8 with some damage: keep
        // the good ones. Otherwise it is an older one-byte encoding, most often Windows-1252.
        const text = new TextDecoder('utf-8').decode(bytes);
        const damaged = text.match(/\uFFFD/g).length;
        const multibyte = text.match(/[^\0-\x7F\uFFFD]/gu)?.length ?? 0;
        if (multibyte > damaged) {
            onWarning(`${damaged} damaged character${damaged === 1 ? '' : 's'} shown as \uFFFD`);
            return text;
        }
        onWarning('It is not UTF-8, so it was read as Windows-1252: check accented letters');
        return new TextDecoder('windows-1252').decode(bytes);
    }
}

export async function readDocument(files) {
    if (files.length !== 1) {
        throw new FileOpenError('Open one file at a time');
    }
    const [file] = files;
    if (!looksLikeMarkdown(file)) {
        throw new FileOpenError(`${file.name} is not a markdown or text file`);
    }
    if (file.size > MAX_FILE_BYTES) {
        throw new FileOpenError(`${file.name} is too big to open (the limit is 2 MB)`);
    }

    let bytes;
    try {
        bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
        // A folder, or a file that was moved or is not readable
        throw new FileOpenError(`${file.name} could not be read`);
    }

    let warning;
    const text = decodeText(bytes, (message) => { warning = message; });
    if (text === null) {
        throw new FileOpenError(`${file.name} is not a text file`);
    }
    return { name: file.name, text, ...(warning && { warning }) };
}

// Calls onFiles with the files dropped anywhere on `target` (the window), and shows `overlay` while
// they are dragged over it. It listens in the capture phase and stops the event: CodeMirror has its
// own drop handler, which would insert the file at the cursor, and anywhere else the browser would
// leave the app to show the file. Dragged text and links are left alone.
export function setupFileDrop(target, overlay, onFiles) {
    const carriesFiles = (e) => Boolean(e.dataTransfer) && Array.from(e.dataTransfer.types).includes('Files');
    const claim = (e) => {
        e.preventDefault();
        e.stopPropagation();
    };

    const showOverlay = (e) => {
        if (!carriesFiles(e)) return;
        claim(e);
        e.dataTransfer.dropEffect = 'copy';
        overlay.classList.add('show');
    };
    target.addEventListener('dragenter', showOverlay, true);
    target.addEventListener('dragover', showOverlay, true);

    target.addEventListener('dragleave', (e) => {
        // relatedTarget is the element being entered: null once the drag has left the window
        if (carriesFiles(e) && !e.relatedTarget) {
            overlay.classList.remove('show');
        }
    }, true);

    target.addEventListener('drop', (e) => {
        overlay.classList.remove('show');
        if (!carriesFiles(e)) return;
        claim(e);
        onFiles(Array.from(e.dataTransfer.files));
    }, true);
}
