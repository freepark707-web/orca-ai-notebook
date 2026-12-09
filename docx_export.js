/**
 * Pure-JS Zero-Dependency Real OpenXML (.docx) Generator & Reader
 * - Creates genuine .docx files (CRC32 + Store ZIP + WordprocessingML XML)
 * - Opens cleanly in Microsoft Word, Google Docs, iOS/Android Word, Hancom
 * - Full UTF-8 support for Korean, Vietnamese, and English
 */
(function (global) {
  "use strict";

  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeStoreZip(files) {
    const enc = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const f of files) {
      const nameBytes = enc.encode(f.name);
      const dataBytes = typeof f.data === "string" ? enc.encode(f.data) : f.data;
      const crc = crc32(dataBytes);
      const size = dataBytes.length;

      const lh = new ArrayBuffer(30 + nameBytes.length);
      const lv = new DataView(lh);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true); // UTF-8
      lv.setUint16(8, 0, true); // store
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      new Uint8Array(lh, 30).set(nameBytes);

      localParts.push(new Uint8Array(lh), dataBytes);

      const ch = new ArrayBuffer(46 + nameBytes.length);
      const cv = new DataView(ch);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      new Uint8Array(ch, 46).set(nameBytes);

      centralParts.push(new Uint8Array(ch));
      offset += 30 + nameBytes.length + size;
    }

    let centralSize = 0;
    for (const c of centralParts) centralSize += c.length;

    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  }

  function xmlEsc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function makeRuns(text, opts = {}) {
    const parts = String(text || "").split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
    return parts
      .map((part) => {
        const isBold = opts.bold || (part.startsWith("**") && part.endsWith("**"));
        const clean = part.startsWith("**") && part.endsWith("**") ? part.slice(2, -2) : part;
        const rPr = [
          `<w:rFonts w:ascii="Malgun Gothic" w:hAnsi="Malgun Gothic" w:eastAsia="Malgun Gothic"/>`,
          isBold ? "<w:b/>" : "",
          opts.color ? `<w:color w:val="${opts.color}"/>` : "",
          opts.size ? `<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>` : `<w:sz w:val="21"/><w:szCs w:val="21"/>`,
        ].join("");
        return `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${xmlEsc(clean)}</w:t></w:r>`;
      })
      .join("");
  }

  function para(text, opts = {}) {
    const spacingBefore = opts.before ?? 60;
    const spacingAfter = opts.after ?? 100;
    const ind = opts.indent ? `<w:ind w:left="${opts.indent}"/>` : "";
    const border = opts.bottomBorder
      ? `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="E5E8EB"/></w:pBdr>`
      : "";
    return `<w:p><w:pPr><w:spacing w:before="${spacingBefore}" w:after="${spacingAfter}" w:line="320" w:lineRule="auto"/>${ind}${border}</w:pPr>${makeRuns(text, opts)}</w:p>`;
  }

  function tableXml(headers, rows) {
    const cellXml = (txt, isHead) =>
      `<w:tc><w:tcPr>${isHead ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>' : ""}<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar></w:tcPr>` +
      `<w:p><w:pPr><w:spacing w:before="20" w:after="20"/></w:pPr>${makeRuns(txt, { bold: isHead, size: 19 })}</w:p></w:tc>`;
    const trHead = `<w:tr>${headers.map((h) => cellXml(h, true)).join("")}</w:tr>`;
    const trRows = rows
      .map((r) => `<w:tr>${headers.map((_, idx) => cellXml(r[idx] || "", false)).join("")}</w:tr>`)
      .join("");
    return (
      `<w:tbl><w:tblPr><w:tblW w:w="9200" w:type="dxa"/><w:tblBorders>` +
      `<w:top w:val="single" w:sz="4" w:color="D0D7DE"/><w:left w:val="single" w:sz="4" w:color="D0D7DE"/>` +
      `<w:bottom w:val="single" w:sz="4" w:color="D0D7DE"/><w:right w:val="single" w:sz="4" w:color="D0D7DE"/>` +
      `<w:insideH w:val="single" w:sz="4" w:color="E5E8EB"/><w:insideV w:val="single" w:sz="4" w:color="E5E8EB"/>` +
      `</w:tblBorders></w:tblPr>${trHead}${trRows}</w:tbl>`
    );
  }

  function buildDocxBlob({ title, updatedAt, summaryMd, sources, includeTranscript }) {
    const body = [];
    body.push(para(title || "Orca AI 노트북", { bold: true, size: 34, color: "191F28", before: 0, after: 80 }));
    body.push(
      para(`작성일시: ${updatedAt || ""} · Orca AI 노트북`, {
        size: 18,
        color: "6B7684",
        before: 0,
        after: 220,
        bottomBorder: true,
      })
    );

    const lines = String(summaryMd || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i].trimEnd();
      if (!ln.trim()) continue;
      if (ln.startsWith("|") && i + 1 < lines.length && lines[i + 1].trim().startsWith("|---")) {
        const headers = ln.replace(/^\||\|$/g, "").split("|").map((x) => x.trim());
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          rows.push(lines[i].trim().replace(/^\||\|$/g, "").split("|").map((x) => x.trim()));
          i++;
        }
        i--;
        body.push(tableXml(headers, rows));
        continue;
      }
      if (ln.startsWith("# ")) {
        body.push(para(ln.slice(2).trim(), { bold: true, size: 28, color: "191F28", before: 220, after: 100 }));
      } else if (ln.startsWith("## ")) {
        body.push(para(ln.slice(3).trim(), { bold: true, size: 24, color: "1D4ED8", before: 220, after: 80, bottomBorder: true }));
      } else if (ln.startsWith("### ")) {
        body.push(para(ln.slice(4).trim(), { bold: true, size: 22, color: "191F28", before: 160, after: 60 }));
      } else if (ln.startsWith("- ") || ln.startsWith("* ")) {
        body.push(para(`•  ${ln.slice(2).trim()}`, { size: 21, indent: 260, before: 40, after: 60 }));
      } else if (!ln.startsWith("---")) {
        body.push(para(ln, { size: 21 }));
      }
    }

    if (includeTranscript && Array.isArray(sources) && sources.length) {
      body.push(para("부록 · 원본 녹음 및 참고 자료", { bold: true, size: 24, color: "1D4ED8", before: 300, after: 100, bottomBorder: true }));
      for (const s of sources) {
        body.push(para(`[${s.title}] (${s.created_at || ""})`, { bold: true, size: 21, before: 160, after: 60 }));
        const segLines = String(s.transcript || "").split(/\r?\n/).filter(Boolean);
        for (const sl of segLines) {
          body.push(para(sl, { size: 19, color: "334155", before: 20, after: 40 }));
        }
      }
    }

    const documentXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
      body.join("") +
      `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>` +
      `</w:body></w:document>`;

    const contentTypes =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`;

    const rels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`;

    const docRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;

    return makeStoreZip([
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "_rels/.rels", data: rels },
      { name: "word/document.xml", data: documentXml },
      { name: "word/_rels/document.xml.rels", data: docRels },
    ]);
  }

  /**
   * Lightweight client-side .docx text extractor using browser DecompressionStream('deflate-raw')
   */
  async function extractDocxText(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const dv = new DataView(arrayBuffer);
    let i = 0;
    const dec = new TextDecoder("utf-8");

    while (i + 30 < bytes.length) {
      if (dv.getUint32(i, true) !== 0x04034b50) break;
      const method = dv.getUint16(i + 8, true);
      const compSize = dv.getUint32(i + 18, true);
      const nameLen = dv.getUint16(i + 26, true);
      const extraLen = dv.getUint16(i + 28, true);
      const name = dec.decode(bytes.subarray(i + 30, i + 30 + nameLen));
      const dataStart = i + 30 + nameLen + extraLen;
      const dataEnd = dataStart + compSize;

      if (name === "word/document.xml") {
        let xmlStr = "";
        const slice = bytes.subarray(dataStart, dataEnd);
        if (method === 0) {
          xmlStr = dec.decode(slice);
        } else if (method === 8 && typeof DecompressionStream !== "undefined") {
          const ds = new DecompressionStream("deflate-raw");
          const out = await new Response(new Blob([slice]).stream().pipeThrough(ds)).arrayBuffer();
          xmlStr = dec.decode(out);
        }
        if (xmlStr) {
          const doc = new DOMParser().parseFromString(xmlStr, "application/xml");
          const ps = Array.from(doc.getElementsByTagNameNS("*", "p"));
          const outLines = ps
            .map((p) =>
              Array.from(p.getElementsByTagNameNS("*", "t"))
                .map((t) => t.textContent || "")
                .join("")
                .trim()
            )
            .filter(Boolean);
          return outLines.join("\n");
        }
      }
      if (compSize === 0 && (dv.getUint16(i + 6, true) & 0x08)) break;
      i = dataEnd;
    }
    return "";
  }

  global.OrcaDocx = { buildDocxBlob, extractDocxText };
})(window);
