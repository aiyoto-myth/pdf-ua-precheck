'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { inspectPdfBytes } = require('../lib/pdf_inspector.js');

const CLI_PATH = path.join(__dirname, '..', 'bin', 'cli.js');

function buildPassingPdf() {
  const textStream = 'BT /F1 12 Tf 72 720 Td (Accessible Public Notice) Tj ET';
  const xmp = '<x:xmpmeta><rdf:RDF><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"><pdfuaid:part>1</pdfuaid:part><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Accessible Public Notice</rdf:li></rdf:Alt></dc:title></rdf:Description></rdf:RDF></x:xmpmeta>';
  const pdf = [
    '%PDF-1.7',
    '1 0 obj << /Type /Catalog /Pages 2 0 R /StructTreeRoot 5 0 R /MarkInfo << /Marked true >> /Lang (en-US) /ViewerPreferences << /DisplayDocTitle true >> /Metadata 6 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj',
    `4 0 obj << /Length ${textStream.length} >>\nstream\n${textStream}\nendstream\nendobj`,
    '5 0 obj << /Type /StructTreeRoot >> endobj',
    `6 0 obj << /Type /Metadata /Subtype /XML /Length ${xmp.length} >>\nstream\n${xmp}\nendstream\nendobj`,
    '7 0 obj << /Title (Accessible Public Notice) /Producer (TestBuilder) >> endobj',
    '%%EOF'
  ].join('\n');
  return Buffer.from(pdf, 'latin1');
}

function buildCompressedObjStmPassingPdf() {
  const objStmBody = [
    '10 0 11 160',
    '<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 5 0 R /MarkInfo << /Marked true >> /Lang (en-GB) /ViewerPreferences << /DisplayDocTitle true >> >>',
    '<< /Title (Compressed ObjStm Guide) /Producer (TestBuilder) >>'
  ].join('\n');
  const compressedObjStm = zlib.deflateSync(Buffer.from(objStmBody, 'latin1'));
  const contentCompressed = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Hello compressed PDF) Tj ET', 'latin1'));
  const xmp = '<pdfuaid:part>1</pdfuaid:part>';

  return Buffer.concat([
    Buffer.from('%PDF-1.7\n', 'latin1'),
    Buffer.from(`1 0 obj << /Type /ObjStm /Filter /FlateDecode /Length ${compressedObjStm.length} >>\nstream\n`, 'latin1'),
    compressedObjStm,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 2 >> endobj\n', 'latin1'),
    Buffer.from(`4 0 obj << /Filter /FlateDecode /Length ${contentCompressed.length} >>\nstream\n`, 'latin1'),
    contentCompressed,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
    Buffer.from(`6 0 obj << /Length ${xmp.length} >>\nstream\n${xmp}\nendstream\nendobj\n%%EOF\n`, 'latin1')
  ]);
}

function buildFailingUntaggedScannedPdf() {
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 4 0 R >> >> >> endobj',
    '4 0 obj << /Type /XObject /Subtype /Image /Filter /DCTDecode /Length 12 >>\nstream\n\xff\xd8\xff\xe0BT Tj\xff\xd9\nendstream\nendobj',
    '%%EOF'
  ].join('\n');
  return Buffer.from(pdf, 'latin1');
}

function buildEncryptedPdf() {
  return Buffer.from(
    '%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\ntrailer << /Root 1 0 R /Encrypt 9 0 R >>\n%%EOF\n',
    'latin1'
  );
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err.stack || err.message}`);
  }
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-ua-precheck-test-'));
  const passFile = path.join(tmpDir, 'accessible-notice.pdf');
  const objStmFile = path.join(tmpDir, 'objstm-guide.pdf');
  const failFile = path.join(tmpDir, 'patient-intake-form.pdf');
  const encFile = path.join(tmpDir, 'locked.pdf');

  fs.writeFileSync(passFile, buildPassingPdf());
  fs.writeFileSync(objStmFile, buildCompressedObjStmPassingPdf());
  fs.writeFileSync(failFile, buildFailingUntaggedScannedPdf());
  fs.writeFileSync(encFile, buildEncryptedPdf());

  try {
    await test('Library: accessible PDF scores 100 PASS', async () => {
      const res = await inspectPdfBytes(fs.readFileSync(passFile), { filename: 'accessible-notice.pdf' });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'pass');
      assert.equal(res.score, 100);
      assert.equal(res.checks.hasStructTreeRoot, true);
      assert.equal(res.checks.isMarked, true);
      assert.equal(res.checks.hasPdfUaId, true);
      assert.equal(res.checks.lang, 'en-US');
      assert.equal(res.checks.title, 'Accessible Public Notice');
    });

    await test('Library: compressed /ObjStm PDF inflates and scores 100 PASS', async () => {
      const res = await inspectPdfBytes(fs.readFileSync(objStmFile), { filename: 'objstm-guide.pdf' });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'pass');
      assert.equal(res.score, 100);
      assert.equal(res.checks.lang, 'en-GB');
      assert.equal(res.checks.title, 'Compressed ObjStm Guide');
      assert.equal(res.pageCount, 2);
    });

    await test('Library: scanned untagged intake PDF fails with SCANNED_IMAGE_ONLY + NO_STRUCT_TREE + NON_FILLABLE_FORM', async () => {
      const res = await inspectPdfBytes(fs.readFileSync(failFile), { filename: 'patient-intake-form.pdf' });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'fail');
      assert.ok(res.score < 50);
      const codes = res.issues.map((i) => i.code);
      assert.ok(codes.includes('SCANNED_IMAGE_ONLY'));
      assert.ok(codes.includes('NO_STRUCT_TREE'));
      assert.ok(codes.includes('NON_FILLABLE_FORM'));
    });

    await test('Library: encrypted PDF returns ENCRYPTED with null score (never fabricates score)', async () => {
      const res = await inspectPdfBytes(fs.readFileSync(encFile), { filename: 'locked.pdf' });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'encrypted');
      assert.equal(res.score, null);
      assert.equal(res.checks.isEncrypted, true);
    });

    await test('CLI: exits 0 on passing PDFs with --fail-under 80 and emits valid --json', () => {
      const out = execFileSync(process.execPath, [CLI_PATH, passFile, objStmFile, '--fail-under', '80', '--json'], {
        encoding: 'utf8'
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.summary.passed, true);
      assert.equal(parsed.summary.totalFiles, 2);
      assert.equal(parsed.summary.failedFiles, 0);
      assert.equal(parsed.summary.averageScore, 100);
    });

    await test('CLI: exits 1 when a PDF scores below --fail-under 80 (also tests --quiet)', () => {
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, [CLI_PATH, passFile, failFile, '--fail-under', '80', '--quiet'], {
          encoding: 'utf8'
        });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout || '';
      }
      assert.equal(exitCode, 1);
      assert.ok(stdout.includes('[FAIL]'));
      assert.equal(stdout.includes('[PASS]'), false, '--quiet must omit passing lines');
      assert.ok(stdout.includes('1/2 passed, 1 failed'));
    });

    await test('CLI: exits 2 on usage errors (no args / invalid --fail-under / missing file)', () => {
      for (const badArgs of [[], ['--fail-under', '150', passFile], [path.join(tmpDir, 'nope.pdf')]]) {
        let exitCode = 0;
        try {
          execFileSync(process.execPath, [CLI_PATH, ...badArgs], { stdio: 'pipe' });
        } catch (err) {
          exitCode = err.status;
        }
        assert.equal(exitCode, 2, `Expected exit 2 for args ${JSON.stringify(badArgs)}, got ${exitCode}`);
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run();
