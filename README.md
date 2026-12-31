# LuxMark

<div align="center">
  <img src="https://img.shields.io/github/v/tag/luxardolabs/luxmark?label=version&color=blue" alt="Version">
  <img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License">
  <img src="https://img.shields.io/badge/built%20with-JavaScript-yellow.svg" alt="Built with JavaScript">
  <img src="https://img.shields.io/badge/no%20build%20tools-required-brightgreen.svg" alt="No Build Tools Required">
</div>

<div align="center">
  <p><strong>A premium browser-based markdown editor with live preview</strong></p>
  <p>Built by <a href="https://www.luxardolabs.com/">Luxardo Labs</a></p>
</div>

______________________________________________________________________

## Overview

LuxMark is a markdown editor that runs entirely in your browser. No server, no build process, no npm install — just vanilla JavaScript, ES6 modules, and CDN dependencies. Everything stays private in your browser's localStorage.

______________________________________________________________________

## Features

### Editor

- **Live Preview** — real-time rendering as you type
- **Open a File** — drop a markdown or text file (up to 2 MB) anywhere on the window, or use the Open button; the file is read in your browser and never uploaded
- **Syntax Highlighting** — CodeMirror with markdown mode
- **Keyboard Shortcuts** — `Ctrl/Cmd+B` bold, `Ctrl/Cmd+I` italic
- **Auto-Save** — saves to localStorage as you type, and says so on screen when it cannot. If the document changes in another tab, you choose which version to keep
- **Resizable Panes** — drag the divider to adjust editor/preview ratio
- **Word/Character/Line Count** — document statistics in the status bar
- **Font Selector** — choose preview font (System Sans, Poppins, Georgia, Courier New, and more)
- **Width Selector** — toggle between Wide and Full preview width
- **About** — in the status bar: who makes LuxMark, the running version, and links to the source, releases, issues and license

### Markdown Support

- **GitHub Flavored Markdown (GFM)** — tables, strikethrough, task lists
- **Math Equations** — LaTeX via KaTeX (`$E=mc^2$` and `$$...$$` blocks; write a literal dollar as `\$` where it could be read as math)
- **Footnotes** — academic-style references with `[^1]` syntax
- **Syntax Highlighting** — code blocks with language detection via Highlight.js
- **HTML Support** — embed custom HTML directly (scripts, `<style>` and `<form>` are removed)
- **Emoji Support** — full emoji rendering in content and headers

### Copy Options

- **Copy MD** — raw markdown source
- **Copy HTML** — rendered HTML markup
- **Copy Rich** — styled content for Word/Google Docs
- **Copy Clean** — lightweight HTML + plain text for Slack and chat apps

### Download & Export

- **MD** — markdown source file
- **HTML** — standalone HTML document
- **PDF** — professional PDF via jsPDF + html2canvas
- **TXT** — plain text extracted from rendered preview

### Themes

- **Light Mode** — clean default theme
- **Dark Mode** — Monokai editor theme, easy on the eyes

______________________________________________________________________

## Getting Started

LuxMark uses ES6 modules, so it needs to be served over HTTP (not `file://`).

### Option 1: Local Server

```bash
# Python 3
cd src && python -m http.server 8000

# Node.js
cd src && npx http-server

# Then open http://localhost:8000
```

### Option 2: Docker

```bash
# Run the newest release (no clone needed): :latest is the newest release published to GHCR.
# To pin one, use a version from the Releases page instead, e.g. ghcr.io/luxardolabs/luxmark:2026.12.0
docker run -d -p 8080:8080 -e SERVER_NAMES=localhost --name luxmark ghcr.io/luxardolabs/luxmark:latest

# Or build from source
docker build -t luxmark .
docker run -d -p 8080:8080 -e SERVER_NAMES=localhost --name luxmark luxmark

# Access at http://localhost:8080
```

`SERVER_NAMES` is required: it lists the hostnames you open the site under, separated by spaces (`-e SERVER_NAMES="localhost notes.example.com"`). Any other name, or a container started without it, gets `400 Invalid host header`.

See [docs/DOCKER.md](docs/DOCKER.md) for full deployment guide including reverse proxy, multi-arch builds, and security details.

### Option 3: GitHub Pages

1. Fork this repository
1. Enable GitHub Pages in settings, set source to `main` branch, `/src` directory
1. Access at `https://[username].github.io/luxmark`

______________________________________________________________________

## Project Structure

```
luxmark/
├── src/                          # Web application
│   ├── index.html                # Main application entry
│   ├── css/styles.css            # All styling (vanilla CSS)
│   ├── js/
│   │   ├── app.js                # Main controller
│   │   ├── editor.js             # CodeMirror wrapper
│   │   ├── markdown-parser.js    # Marked.js configuration
│   │   └── storage.js            # localStorage manager
│   ├── images/                   # App images
│   ├── favicon.ico
│   └── welcome-to-luxmark.md     # Welcome document for new users
├── docker/                       # Nginx configurations
│   ├── nginx.conf                # Server block config
│   └── nginx-main.conf           # Main nginx config
├── docs/                         # Documentation
│   └── DOCKER.md                 # Docker deployment guide
├── Dockerfile
├── compose.yml
├── CHANGELOG.md
├── CONTRIBUTING.md
├── LICENSE
└── README.md
```

## Tech Stack

| Component           | Library                          |
| ------------------- | -------------------------------- |
| Editor              | CodeMirror 5                     |
| Markdown Parser     | Marked.js + marked-footnote      |
| Syntax Highlighting | Highlight.js                     |
| Math Rendering      | KaTeX                            |
| PDF Export          | jsPDF + html2canvas              |
| Framework           | Vanilla JavaScript (ES6 modules) |
| Styling             | Custom CSS with CSS variables    |

All dependencies are loaded via CDN — no npm, no node_modules, no build step.

______________________________________________________________________

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

______________________________________________________________________

## Credits

LuxMark was inspired by [Dillinger](https://github.com/joemccann/dillinger) by Joe McCann. The codebase has been completely rewritten from scratch using modern JavaScript modules and simplified architecture.

Thanks to the teams behind [Marked.js](https://github.com/markedjs/marked), [CodeMirror](https://codemirror.net/), [KaTeX](https://katex.org/), and [Highlight.js](https://highlightjs.org/).

______________________________________________________________________

## License

AGPL-3.0 License — see [LICENSE](LICENSE) for details.

______________________________________________________________________

<div align="center">
  <p><strong>Built by <a href="https://www.luxardolabs.com/">Luxardo Labs</a></strong></p>
  <p><a href="https://github.com/luxardolabs/luxmark">GitHub</a></p>
</div>
