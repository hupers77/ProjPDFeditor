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
    PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFRawStream, PDFNumber, degrees,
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

  function turnPage(page, rot) {
    if (rot) page.setRotation(degrees((((page.getRotation().angle + rot) % 360) + 360) % 360));
  }

  // ---------- 병합 / 분할 ----------
  // sources: PDF 바이트 목록, pages: [{ src: 원본 번호, n: 페이지(1부터), rot: 더 돌릴 각도 }] 를 적힌 순서대로 한 파일로 만듦
  // shrink: { level, encode } 를 주면 사진 용량을 줄임
  async function buildPdf(sources, pages, shrink) {
    const out = await PDFDocument.create();
    const made = new Array(pages.length);
    let lostFields = 0;
    for (let s = 0; s < sources.length; s++) {
      const slots = pages.map((p, i) => i).filter((i) => pages[i].src === s);
      if (!slots.length) continue;
      const doc = await loadSource(sources[s]);
      slots.forEach((i) => {
        const page = doc.getPage(pages[i].n - 1);
        lostFields += cleanPage(page);
        turnPage(page, pages[i].rot);
      });
      if (shrink) await shrinkImages(doc, shrink);
      // 같은 그림·글꼴이 페이지마다 겹쳐 들어가지 않도록 원본마다 copyPages 를 한 번만 부름
      const copied = await out.copyPages(doc, slots.map((i) => pages[i].n - 1));
      slots.forEach((i, k) => { made[i] = copied[k]; });
    }
    made.forEach((p) => out.addPage(p));
    return { bytes: await out.save(), lostFields };
  }

  // groups: [[1,2,3],[5]] (1부터 세는 페이지 번호) → 묶음마다 PDF 하나. rot: { 페이지: 각도 }
  async function splitPdf(bytes, groups, rot, shrink) {
    const src = await loadSource(bytes);
    let lostFields = 0;
    new Set(groups.flat()).forEach((n) => {
      const page = src.getPage(n - 1);
      lostFields += cleanPage(page);
      turnPage(page, rot && rot[n]);
    });
    if (shrink) await shrinkImages(src, shrink);
    const files = [];
    for (const g of groups) {
      const out = await PDFDocument.create();
      (await out.copyPages(src, g.map((n) => n - 1))).forEach((p) => out.addPage(p));
      files.push(await out.save());
    }
    return { files, lostFields };
  }

  // 사진 한 장을 A4 한 쪽에 비율을 지켜 가운데 놓음. 가로 사진이면 가로 A4
  async function imagePdf(jpegBytes) {
    const doc = await PDFDocument.create();
    const img = await doc.embedJpg(jpegBytes);
    const wide = img.width > img.height;
    const W = wide ? 841.89 : 595.28, H = wide ? 595.28 : 841.89;
    const k = Math.min(W / img.width, H / img.height);
    const w = img.width * k, h = img.height * k;
    doc.addPage([W, H]).drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
    return doc.save();
  }

  // ---------- 용량 줄이기 ----------
  // 글자와 선은 두고 사진만 작은 JPEG 로 바꿈. 확실히 다룰 수 있는 형식(8비트 흑백·RGB)만 바꾸고 나머지는 그대로 둠
  const SHRINK = { normal: { maxDim: 1800, quality: 0.72 }, strong: { maxDim: 1200, quality: 0.5 } };

  function colorCount(cs, context) {
    cs = context.lookup(cs);
    if (cs === N('DeviceRGB')) return 3;
    if (cs === N('DeviceGray')) return 1;
    if (!(cs instanceof PDFArray)) return 0;
    const kind = cs.lookup(0);
    if (kind === N('CalRGB')) return 3;
    if (kind === N('CalGray')) return 1;
    if (kind === N('ICCBased')) {
      const n = cs.lookup(1).dict.lookup(N('N'));
      return n instanceof PDFNumber && (n.asNumber() === 3 || n.asNumber() === 1) ? n.asNumber() : 0;
    }
    return 0;
  }

  // PNG 방식 예측(Predictor 10~15) 풀기
  function unpredict(data, w, h, n) {
    const row = w * n;
    if (data.length < (row + 1) * h) return null;
    const out = new Uint8Array(row * h);
    for (let y = 0; y < h; y++) {
      const type = data[y * (row + 1)];
      if (type > 4) return null;
      const o = y * row, i = y * (row + 1) + 1;
      for (let x = 0; x < row; x++) {
        const a = x >= n ? out[o + x - n] : 0;
        const b = y ? out[o + x - row] : 0;
        const c = x >= n && y ? out[o + x - row - n] : 0;
        let add = 0;
        if (type === 1) add = a;
        else if (type === 2) add = b;
        else if (type === 3) add = (a + b) >> 1;
        else if (type === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        out[o + x] = data[i + x] + add;
      }
    }
    return out;
  }

  // JPEG 안의 촬영 방향(APP1), 색 프로필(APP2)을 뺌. PDF 는 둘 다 쓰지 않는데 브라우저는 적용해 버림
  function plainJpeg(b) {
    if (b[0] !== 0xff || b[1] !== 0xd8) return null;
    const keep = [b.subarray(0, 2)];
    let i = 2;
    while (i + 4 <= b.length && b[i] === 0xff && b[i + 1] !== 0xda) {
      const len = 2 + (b[i + 2] << 8) + b[i + 3];
      if (b[i + 1] !== 0xe1 && b[i + 1] !== 0xe2) keep.push(b.subarray(i, i + len));
      i += len;
    }
    keep.push(b.subarray(i));
    const out = new Uint8Array(keep.reduce((n, x) => n + x.length, 0));
    let at = 0;
    keep.forEach((x) => { out.set(x, at); at += x.length; });
    return out;
  }

  function readImage(stream) {
    const d = stream.dict;
    const num = (k) => { const v = d.lookup(N(k)); return v instanceof PDFNumber ? v.asNumber() : 0; };
    const w = num('Width'), h = num('Height');
    if (w * h < 10000 || num('BitsPerComponent') !== 8) return null;
    // 투명한 그림(도장, 서명)은 테두리가 지저분해지므로 그대로 둠
    if (['ImageMask', 'SMask', 'Mask', 'Decode', 'SMaskInData'].some((k) => d.has(N(k)))) return null;
    const n = colorCount(d.get(N('ColorSpace')), d.context);
    if (!n) return null;
    const f = d.lookup(N('Filter'));
    const filters = (f instanceof PDFArray ? f.asArray().map((x) => d.context.lookup(x)) : [f]).map(String).join();
    if (filters === '/DCTDecode') return { n, w, h, jpeg: plainJpeg(stream.contents) };
    if (filters === '/FlateDecode,/DCTDecode') return { n, w, h, jpeg: plainJpeg(fflate.unzlibSync(stream.contents)) };
    if (filters !== '/FlateDecode') return null;
    let parms = d.lookup(N('DecodeParms'));
    if (parms instanceof PDFArray) parms = parms.lookup(0);
    const pred = parms instanceof PDFDict && parms.lookup(N('Predictor'));
    const p = pred instanceof PDFNumber ? pred.asNumber() : 1;
    let px = fflate.unzlibSync(stream.contents);
    if (p >= 10) px = unpredict(px, w, h, n);
    else if (p !== 1) return null;
    if (!px || px.length < w * h * n) return null;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0, o = 0; o < rgba.length; i += n, o += 4) {
      rgba[o] = px[i]; rgba[o + 1] = px[n === 3 ? i + 1 : i]; rgba[o + 2] = px[n === 3 ? i + 2 : i]; rgba[o + 3] = 255;
    }
    return { n, w, h, rgba };
  }

  // encode({ jpeg | rgba, w, h }, { maxDim, quality }) → { bytes, w, h } (RGB JPEG). 브라우저 캔버스를 쓰므로 밖에서 받음
  async function shrinkImages(doc, { level, encode }) {
    const ctx = doc.context;
    const masks = new Set();
    const images = [];
    ctx.enumerateIndirectObjects().forEach(([ref, obj]) => {
      if (!(obj instanceof PDFRawStream) || obj.dict.lookup(N('Subtype')) !== N('Image')) return;
      images.push([ref, obj]);
      ['SMask', 'Mask'].forEach((k) => masks.add(obj.dict.get(N(k))));
    });
    for (const [ref, obj] of images) {
      if (masks.has(ref)) continue;
      try {
        const img = readImage(obj);
        if (!img || !(img.jpeg || img.rgba)) continue;
        const res = await encode(img, SHRINK[level]);
        if (!res || res.bytes.length > obj.contents.length * 0.9) continue;
        const dict = obj.dict.clone(ctx);
        dict.set(N('Filter'), N('DCTDecode'));
        dict.delete(N('DecodeParms'));
        dict.set(N('Width'), PDFNumber.of(res.w));
        dict.set(N('Height'), PDFNumber.of(res.h));
        if (img.n === 1) dict.set(N('ColorSpace'), N('DeviceRGB'));
        ctx.assign(ref, PDFRawStream.of(dict, res.bytes));
      } catch (e) { console.warn('사진 한 장을 줄이지 못해 그대로 둠', e); }
    }
  }

  // PDF 는 이미 압축되어 있어 다시 압축하지 않고 묶기만 함
  function makeZip(files) {
    const tree = {};
    files.forEach((f) => { tree[f.name] = [f.bytes, { level: 0 }]; });
    return fflate.zipSync(tree);
  }

  return { parseRanges, chunkPages, pageLabel, partNames, baseName, buildPdf, splitPdf, imagePdf, shrinkImages, makeZip, LockedPdfError };
});
