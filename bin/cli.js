#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { inspectPdfBytes } = require('../lib/pdf_inspector.js');
const pkg = require('../package.json');

function printHelp() {
  console.log(`pdf-ua-precheck v${pkg.version}
Zero-dependency PDF/UA & WCAG 2.1 AA structural accessibility pre-checker.

Usage:
  pdf-ua-precheck [options] <file|dir|glob> [...]

Options:
  --fail-under <score>  Minimum passing score 0-100 (exits 1 if any PDF scores lower)
  --json                Output machine-readable JSON report
  -q, --quiet           Suppress per-file details (summary / failures only)
  -v, --version         Print version and exit
  -h, --help            Print this help message

Exit codes:
  0  All inspected PDFs passed
  1  One or more PDFs failed or scored below --fail-under
  2  Usage error (missing arguments, invalid option, or no matching files)

Examples:
  npx github:aiyoto-myth/pdf-ua-precheck ./docs/*.pdf --fail-under 80
  npx github:aiyoto-myth/pdf-ua-precheck ./public/pdfs --json
`);
}

function globToRegExp(pattern) {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function walkDirForPdfs(dirPath, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (_e) {
    return;
  }
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      walkDirForPdfs(full, acc);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.pdf')) {
      acc.push(full);
    }
  }
}

function walkAllFiles(dirPath, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (_e) {
    return;
  }
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      walkAllFiles(full, acc);
    } else if (ent.isFile()) {
      acc.push(full);
    }
  }
}

function resolveTargets(rawArgs) {
  const files = [];
  const seen = new Set();
  const missing = [];

  for (const raw of rawArgs) {
    if (!raw) continue;
    if (/[*?]/.test(raw)) {
      const re = globToRegExp(raw);
      const isAbs = path.isAbsolute(raw);
      const baseDir = isAbs ? path.parse(raw).root : process.cwd();
      const all = [];
      walkAllFiles(baseDir, all);
      let matched = 0;
      for (const f of all) {
        const rel = isAbs ? f.replace(/\\/g, '/') : path.relative(process.cwd(), f).replace(/\\/g, '/');
        if (re.test(rel)) {
          const abs = path.resolve(f);
          if (!seen.has(abs)) {
            seen.add(abs);
            files.push(abs);
          }
          matched++;
        }
      }
      if (matched === 0) missing.push(raw);
      continue;
    }

    const abs = path.resolve(raw);
    if (!fs.existsSync(abs)) {
      missing.push(raw);
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      const found = [];
      walkDirForPdfs(abs, found);
      found.sort();
      for (const f of found) {
        if (!seen.has(f)) {
          seen.add(f);
          files.push(f);
        }
      }
    } else if (stat.isFile()) {
      if (!seen.has(abs)) {
        seen.add(abs);
        files.push(abs);
      }
    }
  }

  return { files, missing };
}

function parseArgs(argv) {
  const opts = {
    json: false,
    quiet: false,
    failUnder: null,
    help: false,
    version: false,
    targets: []
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-q' || arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--fail-under') {
      const next = argv[++i];
      if (next === undefined || !/^\d+$/.test(next)) {
        return { error: 'Option --fail-under requires an integer between 0 and 100.' };
      }
      const n = Number(next);
      if (n < 0 || n > 100) {
        return { error: 'Option --fail-under must be between 0 and 100.' };
      }
      opts.failUnder = n;
    } else if (arg.startsWith('--fail-under=')) {
      const val = arg.slice('--fail-under='.length);
      if (!/^\d+$/.test(val) || Number(val) < 0 || Number(val) > 100) {
        return { error: 'Option --fail-under must be an integer between 0 and 100.' };
      }
      opts.failUnder = Number(val);
    } else if (arg === '--') {
      opts.targets.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith('-')) {
      return { error: `Unknown option: ${arg}` };
    } else {
      opts.targets.push(arg);
    }
  }
  return opts;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`Error: ${parsed.error}`);
    console.error('Run "pdf-ua-precheck --help" for usage.');
    process.exit(2);
  }
  if (parsed.help) {
    printHelp();
    process.exit(0);
  }
  if (parsed.version) {
    console.log(pkg.version);
    process.exit(0);
  }
  if (parsed.targets.length === 0) {
    console.error('Error: No PDF files, directories, or patterns specified.');
    console.error('Run "pdf-ua-precheck --help" for usage.');
    process.exit(2);
  }

  const { files, missing } = resolveTargets(parsed.targets);
  if (missing.length > 0) {
    console.error(`Error: Path or pattern matched no files: ${missing.join(', ')}`);
    process.exit(2);
  }
  if (files.length === 0) {
    console.error('Error: No .pdf files found in the specified target(s).');
    process.exit(2);
  }

  const results = [];
  let failedCount = 0;
  let scoreSum = 0;
  let scoredCount = 0;

  for (const filePath of files) {
    const relPath = path.relative(process.cwd(), filePath) || filePath;
    const buf = fs.readFileSync(filePath);
    const report = await inspectPdfBytes(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
      filename: path.basename(filePath)
    });

    let passedThreshold;
    if (parsed.failUnder !== null) {
      passedThreshold = Boolean(report.ok && typeof report.score === 'number' && report.score >= parsed.failUnder);
    } else {
      passedThreshold = Boolean(report.ok && report.status !== 'fail');
    }

    if (!passedThreshold) failedCount++;
    if (typeof report.score === 'number') {
      scoreSum += report.score;
      scoredCount++;
    }

    results.push({
      file: relPath,
      passedThreshold,
      ...report
    });
  }

  const averageScore = scoredCount > 0 ? Math.round(scoreSum / scoredCount) : 0;
  const summary = {
    tool: 'pdf-ua-precheck',
    version: pkg.version,
    totalFiles: results.length,
    passedFiles: results.length - failedCount,
    failedFiles: failedCount,
    failUnder: parsed.failUnder,
    averageScore,
    passed: failedCount === 0,
    disclaimer: 'Automated technical pre-check only — not a substitute for full veraPDF validation or manual screen-reader testing.'
  };

  if (parsed.json) {
    process.stdout.write(JSON.stringify({ summary, results }, null, 2) + '\n');
  } else {
    for (const r of results) {
      const scoreLabel = typeof r.score === 'number' ? `${r.score}/100` : 'N/A';
      const badge = r.passedThreshold ? (r.status === 'warn' ? 'WARN' : 'PASS') : 'FAIL';
      if (!parsed.quiet || !r.passedThreshold) {
        console.log(`[${badge}] ${r.file} — score ${scoreLabel} (${r.status.toUpperCase()}, ${r.pageCount} pg)`);
        if (!parsed.quiet && Array.isArray(r.issues) && r.issues.length > 0) {
          for (const iss of r.issues) {
            console.log(`       - [${iss.severity.toUpperCase()}] ${iss.code} (${iss.wcagRef}): ${iss.title}`);
          }
        }
      }
    }
    console.log(
      `\nSummary: ${summary.passedFiles}/${summary.totalFiles} passed, ${summary.failedFiles} failed` +
      ` (avg score ${summary.averageScore}/100` +
      (parsed.failUnder !== null ? `, threshold >= ${parsed.failUnder}` : '') +
      ')'
    );
  }

  process.exit(failedCount === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`Fatal error: ${err && err.message ? err.message : String(err)}`);
  process.exit(2);
});
