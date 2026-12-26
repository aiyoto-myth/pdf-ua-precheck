# pdf-ua-precheck

[![CI](https://github.com/aiyoto-myth/pdf-ua-precheck/actions/workflows/ci.yml/badge.svg)](https://github.com/aiyoto-myth/pdf-ua-precheck/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

Zero-dependency pure-JS **PDF/UA & WCAG 2.1 AA** structural accessibility pre-checker — available as an instant `npx` CLI, Node.js library, and Node 20 GitHub Action.

Catches untagged PDFs, missing document language, missing titles, scanned image-only documents, encrypted PDFs, and non-fillable "dead forms" directly in CI before they ever ship to production.

## Quickstart (CLI — Zero Install)

Run directly via `npx` with no npm install or account required:

```bash
npx github:aiyoto-myth/pdf-ua-precheck ./docs/*.pdf --fail-under 80
```

Scan an entire directory recursively and emit JSON:

```bash
npx github:aiyoto-myth/pdf-ua-precheck ./public/pdfs --fail-under 80 --json
```

### CLI Options

| Flag | Description |
| --- | --- |
| `--fail-under <score>` | Minimum passing score `0–100` (exits `1` if any PDF scores lower or fails) |
| `--json` | Output machine-readable JSON report (`{ summary, results }`) |
| `-q, --quiet` | Only log failing files and the final summary |
| `-v, --version` | Print version |
| `-h, --help` | Print help |

### Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | All inspected PDFs passed |
| `1` | One or more PDFs failed or scored below `--fail-under` |
| `2` | Usage error (invalid option, missing argument, or no matching PDF files) |

## GitHub Action Usage

Block pull requests that add untagged or scanned image-only PDFs:

```yaml
name: PDF Accessibility Pre-Check

on:
  pull_request:
    paths:
      - "**/*.pdf"

jobs:
  pdf-precheck:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 20

      - name: Check PDF accessibility structure
        uses: aiyoto-myth/pdf-ua-precheck@v1
        with:
          paths: "docs/**/*.pdf"
          fail-under: "80"
          json-output: "pdf-precheck-report.json"
```

### Action Outputs

- `passed`: `'true'` or `'false'`
- `average-score`: average pre-check score (`0–100`)
- `failed-count`: number of failing PDFs

## Programmatic Node.js API

```js
const fs = require('node:fs');
const { inspectPdfBytes } = require('pdf-ua-precheck');

async function main() {
  const bytes = fs.readFileSync('./brochure.pdf');
  const result = await inspectPdfBytes(bytes, { filename: 'brochure.pdf' });
  console.log(result.status, result.score, result.issues);
}
main();
```

## What It Checks

Inspects non-stream PDF dictionaries AND inflated `/FlateDecode` streams (including PDF 1.5+ compressed `/ObjStm` object streams and page content streams) using native Node `zlib`:

- **Encryption (`/Encrypt`)**: Short-circuits to `encrypted` with `score: null` instead of fabricating false failure scores.
- **Logical Tag Tree**: `/StructTreeRoot`, `/MarkInfo /Marked true`, and PDF/UA XMP identifier (`pdfuaid:part`).
- **Document Language**: `/Lang` and XMP `dc:language` (WCAG 3.1.1).
- **Document Title**: `/Title` (including UTF-16BE hex/octal strings), XMP `dc:title`, and `/DisplayDocTitle true` (WCAG 2.4.2).
- **Scanned Image-Only Risk**: Counts `BT`/`Tj`/`TJ` text operators strictly on non-image text streams vs `/Subtype /Image` objects (WCAG 1.4.5).
- **Non-Fillable "Dead Form" Risk**: Detects intake/application/consent forms missing interactive `/AcroForm` `/Widget` fields (WCAG 4.1.2).
- **Navigation & Alt Signals**: Bookmarks (`/Outlines`) on long documents (≥ 8 pages) and `/Alt` text signals on tagged image PDFs.

## Technical Pre-Check Disclaimer

`pdf-ua-precheck` is a fast automated **technical structural pre-check only** — it is **not** a substitute for full [veraPDF](https://verapdf.org/) validation, manual screen-reader testing (NVDA / JAWS / VoiceOver), or legal counsel.

## Companion Tools by Sam's Bench

- **Free Zero-Upload Browser Checker**: Drag-and-drop PDFs locally in your browser at **[samsbench.com/pdf-accessibility-checker](https://samsbench.com/pdf-accessibility-checker/)**.
- **Free PDF Accessibility Micro-Tools**:
  - **[ADA Title II PDF Triage Checklist & Budget Estimator](https://samsbench.com/pdf-accessibility-checker/ada-title-ii-pdf-triage-checklist/)** — plan 2026–2027 remediation scope and municipal budget estimates.
  - **[PDF/UA `/StructTreeRoot` Binary Inspector](https://samsbench.com/pdf-accessibility-checker/pdf-ua-structtreeroot-inspector/)** — inspect raw catalog flags (`/StructTreeRoot`, `/MarkInfo`, `/Lang`, `/ViewerPreferences`) locally without Acrobat.
  - **[PAC 2024 Alternative for Mac, Linux & Chromebook](https://samsbench.com/pdf-accessibility-checker/vs-pac-2024-mac/)** — side-by-side comparison and browser-local pre-checker for non-Windows teams.
- **WordPress Media Library Plugin (Free GPLv2+)**: Scan your WordPress Media Library locally in pure PHP with [`aiyoto-myth/accesspdf-wp-plugin`](https://github.com/aiyoto-myth/accesspdf-wp-plugin).
- **AccessPDF Chrome Extension (Pro $29/mo or $249/yr) & Agency Suite ($45/mo)**: Audit live web pages + all linked PDFs on any domain with white-label HTML/PDF client reports — or bundle AccessPDF Pro + ConsentProof Pro in the **$45/mo Agency Suite** (saves $13/mo) → **[samsbench.com/pdf-accessibility-checker](https://samsbench.com/pdf-accessibility-checker/)**.

## License

[MIT](LICENSE) © 2026 Sam's Bench
