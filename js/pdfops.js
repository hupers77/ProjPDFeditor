// PDF 병합·분할 처리. 화면(DOM)을 쓰지 않으므로 Node 에서도 그대로 테스트합니다. (tests/pdfops.test.js)
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../lib/pdf-lib.min.js'), require('../lib/fflate.min.js'));
  } else {
    root.PdfOps = factory(root.PDFLib, root.fflate);
  }
})(typeof self !== 'undefined' ? self : this, function (PDFLib, fflate) {
  'use strict';
  const {
    PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFNumber,
    pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject,
  } = PDFLib;
  const N = (s) => PDFName.of(s);

  // ---------- 페이지 번호 ----------
  // "1-3, 5" → [[1,2,3],[5]]. 잘못 적으면 사용자에게 보여줄 문장으로 Error 를 던짐
  function parseRanges(text, pageCount) {
    const parts = String(text).replace(/[~–—]/g, '-').split(/[,\s]*,[,\s]*|\n+/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) throw new Error('나눌 범위를 적어 주세요. 예: 1-3, 4-5');
    return parts.map((p) => {
      const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(p);
      if (!m) throw new Error('"' + p + '"은(는) 알 수 없는 범위입니다. 예: 1-3, 5');
      const a = +m[1];
      const b = m[2] === undefined ? a : +m[2];
      if (a < 1 || b < 1) throw new Error('페이지 번호는 1부터 적어 주세요.');
      if (a > pageCount || b > pageCount) throw new Error('이 PDF는 ' + pageCount + '쪽까지 있습니다. ("' + p + '")');
      if (a > b) throw new Error('"' + p + '"은(는) 앞 번호가 더 큽니다. 작은 번호부터 적어 주세요.');
      return Array.from({ length: b - a + 1 }, (_, i) => a + i);
    });
  }

  function chunkPages(pageCount, size) {
    if (!Number.isInteger(size) || size < 1) throw new Error('몇 장씩 나눌지 1 이상의 숫자로 적어 주세요.');
    const out = [];
    for (let s = 1; s <= pageCount; s += size) {
      out.push(Array.from({ length: Math.min(size, pageCount - s + 1) }, (_, i) => s + i));
    }
    return out;
  }

  // [1,2,3,5] → "1-3,5"
  function pageLabel(pages) {
    const out = [];
    for (let i = 0; i < pages.length; i++) {
      const s = pages[i];
      while (i + 1 < pages.length && pages[i + 1] === pages[i] + 1) i++;
      out.push(s === pages[i] ? String(s) : s + '-' + pages[i]);
    }
    return out.join(',');
  }

  const baseName = (name) => String(name).replace(/\.pdf$/i, '');

  // 파일 이름: 계약서_1-3.pdf. 같은 이름이 겹치면 (2), (3) 을 붙임
  function partNames(fileName, groups) {
    const used = new Set();
    return groups.map((g) => {
      let label = pageLabel(g);
      if (label.length > 40) label = '발췌_' + g.length + '쪽';
      const stem = baseName(fileName) + '_' + label;
      let name = stem + '.pdf';
      for (let i = 2; used.has(name); i++) name = stem + ' (' + i + ').pdf';
      used.add(name);
      return name;
    });
  }

  // ---------- 복사하기 전 정리 ----------
  // 입력 양식을 보이는 모양 그대로 페이지에 그려 넣음. 페이지만 복사하면 양식 정보(AcroForm)가 빠져
  // 크롬 등에서 적은 내용이 안 보이기 때문. pdf-lib 의 form.flatten() 은 한글이 적힌 칸, 모양이 없는 서명 칸에서
  // 멈추고 숨긴 칸까지 그려서 쓰지 않음.
  function appearanceRef(annot) {
    const ap = annot.lookupMaybe(N('AP'), PDFDict);
    if (!ap) return null;
    let ref = ap.get(N('N'));
    let obj = ap.context.lookup(ref);
    if (obj instanceof PDFDict) { // 체크박스, 라디오: 현재 상태(AS)의 모양
      const as = annot.lookup(N('AS'));
      ref = as instanceof PDFName ? obj.get(as) : undefined;
      obj = ap.context.lookup(ref);
    }
    return obj instanceof PDFStream && ref instanceof PDFRef ? { ref, dict: obj.dict } : null;
  }

  function numbers(arr, fallback) {
    if (!(arr instanceof PDFArray)) return fallback;
    const v = arr.asArray().map((x) => arr.context.lookup(x));
    return v.length === fallback.length && v.every((x) => x instanceof PDFNumber) ? v.map((x) => x.asNumber()) : fallback;
  }

  function drawWidget(page, annot, ap) {
    // PDF 규격 12.5.5: 모양의 BBox 를 Matrix 로 옮긴 뒤 칸(Rect)에 맞춤
    const r = numbers(annot.lookup(N('Rect')), [0, 0, 0, 0]);
    const b = numbers(ap.dict.lookup(N('BBox')), [0, 0, 1, 1]);
    const m = numbers(ap.dict.lookup(N('Matrix')), [1, 0, 0, 1, 0, 0]);
    const xs = [], ys = [];
    [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]].forEach(([x, y]) => {
      xs.push(m[0] * x + m[2] * y + m[4]);
      ys.push(m[1] * x + m[3] * y + m[5]);
    });
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    const w = Math.max(...xs) - x0, h = Math.max(...ys) - y0;
    if (!w || !h) return;
    const rx = Math.min(r[0], r[2]), ry = Math.min(r[1], r[3]);
    const sx = Math.abs(r[2] - r[0]) / w, sy = Math.abs(r[3] - r[1]) / h;
    ap.dict.set(N('Type'), N('XObject'));
    ap.dict.set(N('Subtype'), N('Form'));
    const name = page.node.newXObject('Field', ap.ref);
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(sx, 0, 0, sy, rx - x0 * sx, ry - y0 * sy),
      drawObject(name),
      popGraphicsState()
    );
  }

  // 적힌 값은 있는데 모양이 없는 칸은 모양을 만들어 봄 (영문·숫자만 가능)
  function makeMissingAppearances(doc) {
    const acro = doc.catalog.lookup(N('AcroForm'));
    if (!(acro instanceof PDFDict)) return;
    let fields;
    try { fields = doc.getForm().getFields(); } catch (e) { return; }
    fields.forEach((f) => {
      try {
        if (f.acroField.getWidgets().some((w) => !appearanceRef(w.dict)) && f.getText && f.getText()) {
          f.defaultUpdateAppearances(doc.getForm().getDefaultFont());
        }
      } catch (e) { /* 만들 수 없으면 lostFields 로 알림 */ }
    });
  }

  function hasValue(annot) {
    for (let d = annot, i = 0; d instanceof PDFDict && i < 20; d = d.lookup(N('Parent')), i++) {
      const v = d.lookup(N('V'));
      if (v && !(v instanceof PDFName) && !(v instanceof PDFDict) && String(v).replace(/^[(<]|[)>]$/g, '')) return true;
    }
    return false;
  }

  // 뽑지 않은 페이지가 결과 파일에 숨어 따라오지 않도록 다른 페이지를 가리키는 정보도 지움
  function cleanPage(page) {
    let lost = 0;
    const annots = page.node.Annots();
    page.node.delete(N('B'));
    if (!annots) return lost;
    const keep = [];
    for (const item of annots.asArray()) {
      const a = annots.context.lookup(item);
      if (!(a instanceof PDFDict)) continue;
      const sub = a.lookup(N('Subtype'));
      if (sub === N('Widget')) {
        const f = a.lookup(N('F'));
        const flags = f instanceof PDFNumber ? f.asNumber() : 0;
        if (flags & (2 | 32)) continue; // 숨긴 칸
        const ap = appearanceRef(a);
        if (ap) drawWidget(page, a, ap);
        else if (hasValue(a)) lost++;
        continue;
      }
      if (sub === N('Link')) {
        const act = a.lookup(N('A'));
        const kind = act instanceof PDFDict ? act.lookup(N('S')) : null;
        if (kind !== N('URI')) continue; // 문서 안 이동 링크
        act.delete(N('Next'));
      } else {
        a.delete(N('A'));
      }
      a.delete(N('AA'));
      a.delete(N('Dest'));
      a.delete(N('P'));
      keep.push(item);
    }
    page.node.set(N('Annots'), page.doc.context.obj(keep));
    return lost;
  }

  class LockedPdfError extends Error {
    constructor() { super('편집이 제한된 PDF입니다.'); this.name = 'LockedPdfError'; }
  }

  async function loadSource(bytes) {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    // pdf-lib 는 암호화를 풀지 못해 그대로 복사하면 빈 페이지가 됨
    if (doc.isEncrypted) throw new LockedPdfError();
    makeMissingAppearances(doc);
    return doc;
  }

  // 같은 그림·글꼴이 페이지마다 겹쳐 들어가지 않도록 원본마다 copyPages 를 한 번만 부름
  async function appendPages(out, src, indices) {
    (await out.copyPages(src, indices)).forEach((p) => out.addPage(p));
  }

  // ---------- 병합 / 분할 ----------
  async function mergePdfs(list) {
    const out = await PDFDocument.create();
    let lostFields = 0;
    for (const bytes of list) {
      const src = await loadSource(bytes);
      src.getPages().forEach((p) => { lostFields += cleanPage(p); });
      await appendPages(out, src, src.getPageIndices());
    }
    return { bytes: await out.save(), lostFields };
  }

  // groups: [[1,2,3],[5]] (1부터 세는 페이지 번호) → 묶음마다 PDF 하나
  async function splitPdf(bytes, groups) {
    const src = await loadSource(bytes);
    const pages = src.getPages();
    let lostFields = 0;
    new Set(groups.flat()).forEach((n) => { lostFields += cleanPage(pages[n - 1]); });
    const files = [];
    for (const g of groups) {
      const out = await PDFDocument.create();
      await appendPages(out, src, g.map((n) => n - 1));
      files.push(await out.save());
    }
    return { files, lostFields };
  }

  // PDF 는 이미 압축되어 있어 다시 압축하지 않고 묶기만 함
  function makeZip(files) {
    const tree = {};
    files.forEach((f) => { tree[f.name] = [f.bytes, { level: 0 }]; });
    return fflate.zipSync(tree);
  }

  return { parseRanges, chunkPages, pageLabel, partNames, baseName, mergePdfs, splitPdf, makeZip, LockedPdfError };
});
