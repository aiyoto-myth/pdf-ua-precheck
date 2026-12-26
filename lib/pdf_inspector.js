/**
 * AccessPDF Pure-JS Binary PDF Accessibility Structure Pre-Check Engine (v1.0.2)
 * Zero external dependencies. Works in Chrome MV3 (side panel & content scripts),
 * modern browsers, and Node.js 18+.
 *
 * Automated technical pre-check only (not a substitute for full veraPDF validation
 * or manual screen-reader testing).
 *
 * Inspects non-stream PDF dictionaries AND inflated /FlateDecode + uncompressed
 * non-image streams (including PDF 1.5+ /ObjStm compressed object streams and
 * page content streams) for:
 *  - /Encrypt (short-circuits immediately to ENCRYPTED status; never fabricates scores)
 *  - /StructTreeRoot (tagged document structure)
 *  - /MarkInfo & /Marked true
 *  - PDF/UA identifier (pdfuaid:part in XMP metadata)
 *  - /Lang (document language)
 *  - /Title & /DisplayDocTitle true (including UTF-16BE hex/octal strings and XMP dc:title)
 *  - Page count (/Type /Pages /Count with 16000-char dictionary window & /Type /Page)
 *  - Scanned / image-only PDF risk (text operators BT/Tj/TJ strictly on non-image text streams)
 *  - Non-fillable "dead form" risk (/AcroForm & /Subtype /Widget vs form cues)
 *  - Image alt-text signals (/Alt) and outlines (/Outlines)
 */
(function (globalScope) {
  'use strict';

  var MAX_INFLATED_TOTAL_BYTES = 18 * 1024 * 1024; // 18 MB safety cap per PDF
  var MAX_SINGLE_STREAM_BYTES = 4 * 1024 * 1024;   // 4 MB cap per single stream

  /**
   * Convert Uint8Array slice to latin1 binary string without stack overflow.
   */
  function bytesToLatin1(bytes) {
    var chunkSize = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += chunkSize) {
      var sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode.apply(null, sub));
    }
    return parts.join('');
  }

  /**
   * Inflate a single FlateDecode byte slice using native Node zlib or Web DecompressionStream.
   */
  async function inflateBytes(compressed) {
    if (!compressed || compressed.length < 2) return null;

    // Fast path in Node.js (when running unit tests / CLI)
    if (typeof process !== 'undefined' && process.versions && process.versions.node && typeof require === 'function') {
      try {
        var zlib = require('zlib');
        try {
          var out = zlib.inflateSync(compressed, { maxOutputLength: MAX_SINGLE_STREAM_BYTES });
          return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        } catch (_e1) {
          try {
            var outRaw = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_SINGLE_STREAM_BYTES });
            return new Uint8Array(outRaw.buffer, outRaw.byteOffset, outRaw.byteLength);
          } catch (_e2) {
            return null;
          }
        }
      } catch (_eNode) {
        // Fall through to Web DecompressionStream
      }
    }

    // Browser / Chrome MV3 standard Web Streams API
    if (typeof DecompressionStream === 'undefined') {
      return null;
    }

    async function tryFormat(format) {
      try {
        var ds = new DecompressionStream(format);
        var writer = ds.writable.getWriter();
        var writePromise = writer.write(compressed).then(function () {
          return writer.close();
        }).catch(function () {});

        var reader = ds.readable.getReader();
        var chunks = [];
        var total = 0;
        while (true) {
          var res = await reader.read();
          if (res.done) break;
          if (res.value) {
            total += res.value.length;
            if (total > MAX_SINGLE_STREAM_BYTES) {
              try { reader.cancel(); } catch (_c) {}
              break;
            }
            chunks.push(res.value);
          }
        }
        await writePromise;
        if (!chunks.length) return null;
        var merged = new Uint8Array(total > MAX_SINGLE_STREAM_BYTES ? MAX_SINGLE_STREAM_BYTES : total);
        var offset = 0;
        for (var i = 0; i < chunks.length; i++) {
          var remain = merged.length - offset;
          if (remain <= 0) break;
          var slice = chunks[i].length > remain ? chunks[i].subarray(0, remain) : chunks[i];
          merged.set(slice, offset);
          offset += slice.length;
        }
        return merged;
      } catch (_err) {
        return null;
      }
    }

    var firstByte = compressed[0];
    if (firstByte === 0x78) {
      var inflated = await tryFormat('deflate');
      if (inflated) return inflated;
    }
    var inflatedAny = await tryFormat('deflate');
    if (inflatedAny) return inflatedAny;
    return await tryFormat('deflate-raw');
  }

  /**
   * Extract non-stream PDF dictionaries, inflated non-image FlateDecode streams,
   * and explicitly uncompressed non-image streams (content streams & XMP).
   * Raw image binary payloads (JPEG/DCTDecode, JPX, JBIG2, CCITT, Flate/raw images)
   * are strictly excluded from both inflated text and uncompressed text so random
   * binary bytes can never trigger false BT/Tj text-layer hits.
   */
  async function extractInflatedText(bytes, rawStr) {
    var inflatedParts = [];
    var uncompressedParts = [];
    var nonStreamParts = [];
    var totalInflated = 0;
    var totalUncompressed = 0;
    var lastCopyPos = 0;
    var streamRe = /(?:>>\s*|[\r\n])stream(?:\r\n|\n)/g;
    var match;

    while ((match = streamRe.exec(rawStr)) !== null) {
      var streamKeywordOffset = match[0].indexOf('stream');
      var streamPos = match.index + streamKeywordOffset;
      var dataStart = match.index + match[0].length;
      var endIdx = rawStr.indexOf('endstream', dataStart);
      if (endIdx === -1) break;

      // Always advance regex cursor past this stream body so binary bytes are never scanned as stream headers
      streamRe.lastIndex = endIdx + 9;
      nonStreamParts.push(rawStr.slice(lastCopyPos, streamPos));
      lastCopyPos = endIdx + 9;

      var dictLookbackStart = Math.max(0, streamPos - 600);
      var headerSlice = rawStr.slice(dictLookbackStart, streamPos);
      // Isolate current object dictionary: truncate after last endobj / endstream so tiny preceding images cannot pollute /ObjStm
      var lastEndObj = headerSlice.lastIndexOf('endobj');
      var lastEndStream = headerSlice.lastIndexOf('endstream');
      var boundary = Math.max(
        lastEndObj !== -1 ? lastEndObj + 6 : -1,
        lastEndStream !== -1 ? lastEndStream + 9 : -1
      );
      if (boundary !== -1) {
        headerSlice = headerSlice.slice(boundary);
      }

      if (/\/Subtype\s*\/Image\b/.test(headerSlice)) continue;
      if (/\/Filter\s*(?:\[\s*)?\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)\b/.test(headerSlice)) continue;

      var isFontProgram = /\/Subtype\s*\/(?:Type1C|CIDFontType0C|OpenType)\b/.test(headerSlice)
        || (/\/Length1\s+\d+/.test(headerSlice) && !/\/Type\s*\/ObjStm\b/.test(headerSlice));
      if (isFontProgram) continue;

      var dataEnd = endIdx;
      while (dataEnd > dataStart && (bytes[dataEnd - 1] === 0x0a || bytes[dataEnd - 1] === 0x0d)) {
        dataEnd--;
      }
      var streamLen = dataEnd - dataStart;
      if (streamLen <= 0 || streamLen > MAX_SINGLE_STREAM_BYTES) continue;

      var hasAnyFilter = /\/Filter\b/.test(headerSlice);
      var looksFlate = /\/FlateDecode\b/.test(headerSlice) || (!hasAnyFilter && streamLen > 2 && bytes[dataStart] === 0x78);

      if (looksFlate && totalInflated < MAX_INFLATED_TOTAL_BYTES) {
        var slice = bytes.subarray(dataStart, dataEnd);
        var out = await inflateBytes(slice);
        if (out && out.length > 0) {
          totalInflated += out.length;
          inflatedParts.push(bytesToLatin1(out));
          continue;
        }
        if (hasAnyFilter) continue;
      }

      if (!hasAnyFilter && totalUncompressed < MAX_INFLATED_TOTAL_BYTES) {
        totalUncompressed += streamLen;
        uncompressedParts.push(rawStr.slice(dataStart, dataEnd));
      }
    }

    nonStreamParts.push(rawStr.slice(lastCopyPos));

    return {
      nonStream: nonStreamParts.join('\n'),
      inflated: inflatedParts.join('\n'),
      uncompressed: uncompressedParts.join('\n')
    };
  }

  /**
   * Decode PDF literal string (...) (including octal \ddd escapes & UTF-16BE BOM)
   * or hex string <FEFF...> (UTF-16BE / UTF-16LE / PDFDocEncoding).
   */
  function decodePdfString(token) {
    if (!token) return '';
    token = token.trim();
    if (token.charAt(0) === '<' && token.charAt(token.length - 1) === '>') {
      var hex = token.slice(1, -1).replace(/\s+/g, '');
      if (hex.length % 2 === 1) hex += '0';
      var outBytes = [];
      for (var i = 0; i < hex.length; i += 2) {
        outBytes.push(parseInt(hex.slice(i, i + 2), 16));
      }
      if (outBytes.length >= 2 && outBytes[0] === 0xfe && outBytes[1] === 0xff) {
        var chars = [];
        for (var j = 2; j + 1 < outBytes.length; j += 2) {
          var code = (outBytes[j] << 8) | outBytes[j + 1];
          if (code !== 0) chars.push(String.fromCharCode(code));
        }
        return chars.join('').trim();
      }
      if (outBytes.length >= 2 && outBytes[0] === 0xff && outBytes[1] === 0xfe) {
        var charsLe = [];
        for (var k = 2; k + 1 < outBytes.length; k += 2) {
          var codeLe = outBytes[k] | (outBytes[k + 1] << 8);
          if (codeLe !== 0) charsLe.push(String.fromCharCode(codeLe));
        }
        return charsLe.join('').trim();
      }
      return outBytes.map(function (b) { return b >= 32 && b < 127 ? String.fromCharCode(b) : ''; }).join('').trim();
    }

    if (token.charAt(0) === '(' && token.charAt(token.length - 1) === ')') {
      var inner = token.slice(1, -1);
      // Single-pass PDF escape unescaping including octal \ddd sequences
      inner = inner.replace(/\\([0-7]{1,3}|n|r|t|b|f|\(|\)|\\|\r\n|\r|\n)/g, function (_full, esc) {
        if (/^[0-7]{1,3}$/.test(esc)) {
          return String.fromCharCode(parseInt(esc, 8) & 0xff);
        }
        switch (esc) {
          case 'n': return '\n';
          case 'r': return '\r';
          case 't': return '\t';
          case 'b': return '\b';
          case 'f': return '\f';
          case '(': return '(';
          case ')': return ')';
          case '\\': return '\\';
          default: return '';
        }
      });
      if (inner.length >= 2 && inner.charCodeAt(0) === 0xfe && inner.charCodeAt(1) === 0xff) {
        var uChars = [];
        for (var u = 2; u + 1 < inner.length; u += 2) {
          var uc = ((inner.charCodeAt(u) & 0xff) << 8) | (inner.charCodeAt(u + 1) & 0xff);
          if (uc !== 0) uChars.push(String.fromCharCode(uc));
        }
        return uChars.join('').trim();
      }
      if (inner.length >= 2 && inner.charCodeAt(0) === 0xff && inner.charCodeAt(1) === 0xfe) {
        var uCharsLe = [];
        for (var v = 2; v + 1 < inner.length; v += 2) {
          var ucl = (inner.charCodeAt(v) & 0xff) | ((inner.charCodeAt(v + 1) & 0xff) << 8);
          if (ucl !== 0) uCharsLe.push(String.fromCharCode(ucl));
        }
        return uCharsLe.join('').trim();
      }
      return inner.replace(/[\x00-\x1f]+/g, ' ').trim();
    }
    return '';
  }

  /**
   * Extract non-empty document title from PDF /Info /Title or XMP dc:title.
   */
  function extractTitle(corpus) {
    var xmpMatch = corpus.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
    if (xmpMatch) {
      var liMatch = xmpMatch[1].match(/<rdf:li[^>]*>([^<]+)<\/rdf:li>/i);
      if (liMatch && liMatch[1]) {
        var xmpTitle = liMatch[1].replace(/\s+/g, ' ').trim();
        if (xmpTitle.length > 0 && !/^(untitled(?:[\s_-]*\d+)?|document(?:[\s_-]*\d+)?|slide[\s_-]*\d+|no[\s_-]*title)$/i.test(xmpTitle)) {
          return xmpTitle;
        }
      }
    }

    var titleRe = /\/Title\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)/g;
    var m;
    var fallback = '';
    while ((m = titleRe.exec(corpus)) !== null) {
      var decoded = decodePdfString(m[1]);
      if (!decoded) continue;
      if (/^(untitled(?:[\s_-]*\d+)?|document(?:[\s_-]*\d+)?|slide[\s_-]*\d+|no[\s_-]*title)$/i.test(decoded)) {
        continue;
      }
      var around = corpus.slice(Math.max(0, m.index - 120), Math.min(corpus.length, m.index + 160));
      if (/\/(Producer|Creator|Author|CreationDate|ModDate)\b/.test(around) && !/\/Dest\b/.test(around)) {
        return decoded;
      }
      if (!fallback) fallback = decoded;
    }
    return fallback;
  }

  /**
   * Extract primary language tag (/Lang (en-US) or XMP dc:language).
   */
  function extractLang(corpus) {
    var langRe = /\/Lang\s*(\((?:\\.|[^\\)])+\)|<[0-9A-Fa-f\s]+>)/g;
    var m;
    while ((m = langRe.exec(corpus)) !== null) {
      var decoded = decodePdfString(m[1]);
      if (decoded && /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(decoded)) {
        return decoded;
      }
    }
    var xmpLangBlock = corpus.match(/<dc:language[^>]*>([\s\S]*?)<\/dc:language>/i);
    if (xmpLangBlock) {
      var liLang = xmpLangBlock[1].match(/<rdf:li[^>]*>\s*([a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*)\s*<\/rdf:li>/i);
      if (liLang && liLang[1]) {
        return liLang[1].trim();
      }
    }
    return '';
  }

  /**
   * Estimate page count reliably across standard and large (80-500+ page) compressed PDFs
   * using a balanced << ... >> dictionary scanner with a 16000-character window.
   */
  function countPages(corpus) {
    var maxPagesCount = 0;
    var WINDOW = 16000;
    var pagesTypeRe = /\/Type\s*\/Pages\b/g;
    var m;
    while ((m = pagesTypeRe.exec(corpus)) !== null) {
      var pos = m.index;
      var startLimit = Math.max(0, pos - WINDOW);
      var depth = 0;
      var dictStart = -1;
      for (var i = pos - 1; i >= startLimit; i--) {
        if (corpus.charCodeAt(i) === 62 && i > startLimit && corpus.charCodeAt(i - 1) === 62) {
          depth++;
          i--;
        } else if (corpus.charCodeAt(i) === 60 && i > startLimit && corpus.charCodeAt(i - 1) === 60) {
          if (depth === 0) {
            dictStart = i - 1;
            break;
          }
          depth--;
          i--;
        }
      }
      if (dictStart === -1) continue;

      var endLimit = Math.min(corpus.length, pos + WINDOW);
      depth = 0;
      var dictEnd = -1;
      for (var j = pos; j < endLimit - 1; j++) {
        if (corpus.charCodeAt(j) === 60 && corpus.charCodeAt(j + 1) === 60) {
          depth++;
          j++;
        } else if (corpus.charCodeAt(j) === 62 && corpus.charCodeAt(j + 1) === 62) {
          if (depth === 0) {
            dictEnd = j + 2;
            break;
          }
          depth--;
          j++;
        }
      }
      if (dictEnd === -1) continue;

      var dictSlice = corpus.slice(dictStart, dictEnd);
      var cMatch = dictSlice.match(/\/Count\s+(\d+)/);
      if (cMatch) {
        var n = parseInt(cMatch[1], 10);
        if (n > maxPagesCount && n < 50000) maxPagesCount = n;
      }
    }
    var leafMatches = corpus.match(/\/Type\s*\/Page\b(?!s)/g);
    var leafCount = leafMatches ? leafMatches.length : 0;
    if (maxPagesCount > 0) return maxPagesCount;
    return Math.max(1, leafCount);
  }

  /**
   * Count regex occurrences safely.
   */
  function countMatches(str, regex) {
    if (!str) return 0;
    var m = str.match(regex);
    return m ? m.length : 0;
  }

  /**
   * Detect if a PDF appears to be a form (intake/application/registration/consent/etc.).
   */
  function looksLikeFormDocument(meta, title, corpus) {
    var hintText = [
      meta && meta.filename ? meta.filename : '',
      meta && meta.url ? meta.url : '',
      meta && meta.linkText ? meta.linkText : '',
      title || ''
    ].join(' ').toLowerCase();

    var formNameCue = /\b(form|forms|intake|registration|application|questionnaire|consent|authorization|enrollment|paperwork|waiver|worksheet|petition|claim|w-?9|w-?4|survey|patient[\s_-]*(?:intake|info|information|form|forms|history|registration|packet)|client[\s_-]*(?:intake|info|information|form|forms)|medical[\s_-]*history|health[\s_-]*history|release[\s_-]*of[\s_-]*info|referral[\s_-]*form)\b/i.test(hintText);
    if (formNameCue) return true;

    var underscoreLines = countMatches(corpus, /_{6,}/g);
    var sigCues = /\b(Signature|Date of Birth|DOB|Patient Name|Applicant Name|Print Name)\b/i.test(corpus);
    return underscoreLines >= 3 || (underscoreLines >= 1 && sigCues);
  }

  /**
   * Main entry point: inspect PDF bytes asynchronously.
   * @param {Uint8Array|ArrayBuffer} inputBytes
   * @param {Object} [meta] Optional metadata: { url, filename, linkText }
   * @returns {Promise<Object>} Detailed structure pre-check object
   */
  async function inspectPdfBytes(inputBytes, meta) {
    meta = meta || {};
    var bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes || 0);
    var sizeBytes = bytes.length;
    var filename = meta.filename || (meta.url ? String(meta.url).split('?')[0].split('#')[0].split('/').pop() : 'document.pdf') || 'document.pdf';
    try { filename = decodeURIComponent(filename); } catch (_e) {}

    if (sizeBytes < 16) {
      return {
        ok: false,
        error: 'File is too small to be a valid PDF.',
        filename: filename,
        url: meta.url || '',
        linkText: meta.linkText || '',
        sizeBytes: sizeBytes,
        pageCount: 0,
        status: 'fail',
        score: 0,
        isTaggedCompliant: false,
        estManualFixCostUsd: 0,
        checks: {},
        issues: [{
          code: 'INVALID_PDF',
          severity: 'critical',
          wcagRef: 'PDF/UA',
          title: 'Invalid or truncated PDF file',
          remediation: 'Verify the file URL returns a valid binary PDF document.'
        }]
      };
    }

    var rawStr = bytesToLatin1(bytes);
    var headerIdx = rawStr.slice(0, 1024).indexOf('%PDF-');
    if (headerIdx === -1) {
      return {
        ok: false,
        error: 'Missing %PDF- header (may be an HTML error page or redirect).',
        filename: filename,
        url: meta.url || '',
        linkText: meta.linkText || '',
        sizeBytes: sizeBytes,
        pageCount: 0,
        status: 'fail',
        score: 0,
        isTaggedCompliant: false,
        estManualFixCostUsd: 0,
        checks: {},
        issues: [{
          code: 'NOT_A_PDF',
          severity: 'critical',
          wcagRef: 'ADA Title II',
          title: 'Broken PDF link (server did not return a PDF)',
          remediation: 'Fix the broken download link so it serves a valid PDF file instead of an HTML error page.'
        }]
      };
    }

    var verMatch = rawStr.slice(headerIdx, headerIdx + 20).match(/%PDF-(\d+\.\d+)/);
    var pdfVersion = verMatch ? verMatch[1] : 'unknown';

    // Explicit /Encrypt detection: NEVER fabricate "Untagged / No Lang / 48 FAIL" on encrypted PDFs!
    var isEncrypted = /\/Encrypt\s+\d+\s+\d+\s+R|\/Encrypt\s*<</.test(rawStr);
    if (isEncrypted) {
      return {
        ok: false,
        fetchError: 'ENCRYPTED',
        filename: filename,
        url: meta.url || '',
        linkText: meta.linkText || '',
        sizeBytes: sizeBytes,
        pdfVersion: pdfVersion,
        pageCount: 0,
        score: null,
        status: 'encrypted',
        isTaggedCompliant: false,
        estManualFixCostUsd: 0,
        checks: {
          hasStructTreeRoot: null,
          hasMarkInfo: null,
          isMarked: null,
          hasPdfUaId: null,
          lang: null,
          title: null,
          hasDisplayDocTitle: null,
          hasAcroForm: null,
          widgetCount: 0,
          hasInteractiveFields: null,
          isScannedImageOnly: null,
          isDeadFormRisk: null,
          isEncrypted: true,
          imageCount: 0,
          textBlockCount: 0,
          textOpCount: 0,
          hasAltText: null,
          hasOutlines: null
        },
        issues: [{
          code: 'PDF_ENCRYPTED',
          severity: 'moderate',
          wcagRef: 'Inspection Notice',
          title: 'Encrypted PDF — structural tags cannot be inspected without decryption',
          remediation: 'Decrypt or remove security restrictions on the PDF, then re-inspect or run full veraPDF validation.'
        }]
      };
    }

    // Extract non-stream dictionaries + inflated/uncompressed non-image streams (zero raw image binary bytes!)
    var extracted = await extractInflatedText(bytes, rawStr);
    var textStreamCorpus = (extracted.inflated && extracted.uncompressed)
      ? (extracted.inflated + '\n' + extracted.uncompressed)
      : (extracted.inflated || extracted.uncompressed || '');
    var structCorpus = textStreamCorpus
      ? (extracted.nonStream + '\n' + textStreamCorpus)
      : extracted.nonStream;

    var hasStructTreeRoot = /\/StructTreeRoot\b/.test(structCorpus);
    var hasMarkInfo = /\/MarkInfo\b/.test(structCorpus);
    var isMarked = /\/Marked\s+true\b/.test(structCorpus);
    var hasPdfUaId = /pdfuaid:part/i.test(structCorpus);
    var lang = extractLang(structCorpus);
    var title = extractTitle(structCorpus);
    var hasDisplayDocTitle = /\/DisplayDocTitle\s+true\b/.test(structCorpus);
    var pageCount = countPages(structCorpus);

    // Text vs Image heuristics: count BT/Tj/TJ strictly on non-image text streams (NEVER raw image binary streams!)
    var btCount = countMatches(textStreamCorpus, /\bBT\b/g);
    var tjCount = countMatches(textStreamCorpus, /\b(?:Tj|TJ)\b/g);
    var imageCount = countMatches(structCorpus, /\/Subtype\s*\/Image\b/g);
    var hasAltText = /\/Alt\s*(?:\(|<)/.test(structCorpus);
    var hasOutlines = /\/Outlines\s+\d+\s+\d+\s+R/.test(structCorpus);

    // Interactive form fields (/AcroForm + /Widget)
    var hasAcroForm = /\/AcroForm\b/.test(structCorpus);
    var widgetCount = countMatches(structCorpus, /\/Subtype\s*\/Widget\b/g);
    var hasInteractiveFields = hasAcroForm && widgetCount > 0;

    var isScannedImageOnly = imageCount > 0 && tjCount <= Math.max(2, pageCount) && btCount <= Math.max(2, pageCount * 2);
    var isFormLike = looksLikeFormDocument(meta, title, textStreamCorpus || structCorpus);
    var isDeadFormRisk = isFormLike && !hasInteractiveFields;

    // Build issues list & compute deterministic structure pre-check score (0-100)
    var issues = [];
    var score = 100;

    if (isScannedImageOnly) {
      issues.push({
        code: 'SCANNED_IMAGE_ONLY',
        severity: 'critical',
        wcagRef: 'WCAG 1.4.5 / ADA Title II',
        title: 'Scanned image-only PDF (no readable text layer)',
        remediation: 'Run OCR and rebuild with semantic PDF/UA tags so screen readers and keyboard users can read the content.'
      });
      score -= 45;
    }

    if (!hasStructTreeRoot) {
      issues.push({
        code: 'NO_STRUCT_TREE',
        severity: 'critical',
        wcagRef: 'WCAG 1.3.1 / PDF/UA 7.1',
        title: 'Untagged PDF — missing /StructTreeRoot',
        remediation: 'Add full PDF/UA logical structure tags (headings H1-H6, paragraphs, lists, tables, reading order).'
      });
      score -= 40;
    } else {
      if (!isMarked) {
        issues.push({
          code: 'NOT_MARKED_TRUE',
          severity: 'serious',
          wcagRef: 'PDF/UA 7.1',
          title: 'Catalog missing /MarkInfo /Marked true flag',
          remediation: 'Set /MarkInfo << /Marked true >> in the document catalog and verify tag tree completeness in veraPDF.'
        });
        score -= 18;
      }
      if (!hasPdfUaId) {
        issues.push({
          code: 'NO_PDFUA_IDENTIFIER',
          severity: 'moderate',
          wcagRef: 'PDF/UA 7.1 / ISO 14289-1',
          title: 'Missing PDF/UA XMP identifier (pdfuaid:part) — full veraPDF validation required',
          remediation: 'Validate tag semantics, reading order, tables, and alt text with veraPDF and declare pdfuaid:part in XMP metadata.'
        });
        score -= 13;
      }
    }

    if (!lang) {
      issues.push({
        code: 'MISSING_LANG',
        severity: 'serious',
        wcagRef: 'WCAG 3.1.1 / PDF/UA 7.2',
        title: 'Missing document language (/Lang)',
        remediation: 'Set the primary language attribute (e.g., /Lang (en-US)) on the document catalog so screen readers use the right voice.'
      });
      score -= 15;
    }

    if (!title) {
      issues.push({
        code: 'MISSING_TITLE',
        severity: 'serious',
        wcagRef: 'WCAG 2.4.2 / PDF/UA 7.1',
        title: 'Missing document title (/Title / XMP dc:title)',
        remediation: 'Add a descriptive human-readable document title in PDF metadata and XMP dc:title.'
      });
      score -= 12;
    } else if (!hasDisplayDocTitle) {
      issues.push({
        code: 'NO_DISPLAY_DOC_TITLE',
        severity: 'moderate',
        wcagRef: 'WCAG 2.4.2 / PDF/UA 7.1',
        title: 'ViewerPreferences missing /DisplayDocTitle true',
        remediation: 'Enable DisplayDocTitle in ViewerPreferences so browsers and PDF viewers display the title instead of the filename.'
      });
      score -= 5;
    }

    if (isDeadFormRisk) {
      issues.push({
        code: 'NON_FILLABLE_FORM',
        severity: 'serious',
        wcagRef: 'WCAG 4.1.2 / ADA Title II',
        title: 'Non-fillable "dead form" detected (no interactive AcroForm fields)',
        remediation: 'Convert flat form fields into accessible, keyboard-navigable interactive AcroForm inputs with tooltips (/TU) or an accessible web form.'
      });
      score -= 15;
    }

    if (imageCount > 0 && hasStructTreeRoot && !hasAltText && !hasPdfUaId) {
      issues.push({
        code: 'NO_IMAGE_ALT_SIGNAL',
        severity: 'moderate',
        wcagRef: 'WCAG 1.1.1 / PDF/UA 7.3',
        title: 'Images detected without /Alt descriptions (manual check recommended)',
        remediation: 'Add /Alt text to informative figures or mark decorative graphics as /Artifact.'
      });
      score -= 6;
    }

    if (pageCount >= 8 && !hasOutlines) {
      issues.push({
        code: 'NO_BOOKMARKS',
        severity: 'moderate',
        wcagRef: 'WCAG 2.4.5',
        title: 'Long document (' + pageCount + ' pages) has no PDF bookmarks (/Outlines)',
        remediation: 'Generate PDF outline bookmarks from headings to help keyboard and screen-reader users navigate.'
      });
      score -= 4;
    }

    if (score < 0) score = 0;

    var hasCritical = issues.some(function (i) { return i.severity === 'critical'; });
    var hasSerious = issues.some(function (i) { return i.severity === 'serious'; });
    var status = 'pass';
    if (hasCritical || score < 60) {
      status = 'fail';
    } else if (hasSerious || score < 88 || !isMarked || !hasPdfUaId) {
      status = 'warn';
    }

    var isTaggedCompliant = hasStructTreeRoot && isMarked && hasPdfUaId && Boolean(lang) && Boolean(title) && !isScannedImageOnly;

    return {
      ok: true,
      filename: filename,
      url: meta.url || '',
      linkText: meta.linkText || '',
      sizeBytes: sizeBytes,
      pdfVersion: pdfVersion,
      pageCount: pageCount,
      score: score,
      status: status,
      isTaggedCompliant: isTaggedCompliant,
      checks: {
        hasStructTreeRoot: hasStructTreeRoot,
        hasMarkInfo: hasMarkInfo,
        isMarked: isMarked,
        hasPdfUaId: hasPdfUaId,
        lang: lang || null,
        title: title || null,
        hasDisplayDocTitle: hasDisplayDocTitle,
        hasAcroForm: hasAcroForm,
        widgetCount: widgetCount,
        hasInteractiveFields: hasInteractiveFields,
        isScannedImageOnly: isScannedImageOnly,
        isDeadFormRisk: isDeadFormRisk,
        isEncrypted: false,
        imageCount: imageCount,
        textBlockCount: btCount,
        textOpCount: tjCount,
        hasAltText: hasAltText,
        hasOutlines: hasOutlines
      },
      issues: issues,
      estManualFixCostUsd: status === 'pass' ? 0 : pageCount * 15
    };
  }

  var api = {
    inspectPdfBytes: inspectPdfBytes,
    decodePdfString: decodePdfString,
    countPages: countPages
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    globalScope.AccessPDFInspector = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
