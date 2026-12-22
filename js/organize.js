// 편집·병합·분할 탭과 병합·분할 화면
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const W = window.PdfWorks;
  const WARN_BYTES = (W.isMobile ? 80 : 200) * 1024 * 1024;
  const WARN_TEXT = '파일이 커서 처리하는 동안 브라우저가 느려지거나 멈출 수 있습니다.';
  const LOST_TEXT = '입력 양식 중 일부 칸의 글자를 옮기지 못했습니다. 결과를 확인해 주세요.';

  const mb = (n) => (n < 1024 * 1024 ? Math.max(1, Math.round(n / 1024)) + 'KB' : (n / 1024 / 1024).toFixed(1) + 'MB');
  const make = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const nextPaint = () => new Promise((r) => setTimeout(r, 30)); // "처리 중" 이 먼저 보이도록

  async function work(msg, fn) {
    W.busy(true, msg);
    try {
      await nextPaint();
      return await fn();
    } catch (e) {
      console.error(e);
      const locked = e && (e.name === 'LockedPdfError' || e.name === 'PasswordException');
      W.toast(locked ? W.openErrorMessage(e) : '처리하지 못했습니다. ' + (e && e.message ? e.message : ''), 5000);
      return null;
    } finally {
      W.busy(false);
    }
  }

  async function drawThumb(pdf, n, w, h) {
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale: Math.min(w / base.width, h / base.height) * dpr });
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.floor(vp.width));
    c.height = Math.max(1, Math.floor(vp.height));
    c.style.width = c.width / dpr + 'px';
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    return c;
  }

  // ---------- 탭 ----------
  async function setMode(mode) {
    W.setMode(mode);
    document.querySelectorAll('[data-mode]').forEach((e) => { e.hidden = e.dataset.mode !== mode; });
    document.querySelectorAll('.modes button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.to === mode)));
    if (mode === 'edit') await W.renderPage();
    if (mode === 'split') await enterSplit();
  }
  document.querySelectorAll('.modes button').forEach((b) => b.addEventListener('click', () => {
    if (W.getMode() !== b.dataset.to) setMode(b.dataset.to);
  }));

  function bindDrop(zone, input, onFiles) {
    zone.addEventListener('click', () => input.click());
    zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    input.addEventListener('change', () => { const fs = [...input.files]; input.value = ''; onFiles(fs); });
  }
  window.addEventListener('drop', (e) => {
    const mode = W.getMode();
    if (mode === 'edit') return;
    const all = [...((e.dataTransfer && e.dataTransfer.files) || [])];
    const pdfs = all.filter(W.isPdf);
    if (!pdfs.length) { if (all.length) W.toast('PDF 파일만 넣을 수 있습니다.'); return; }
    if (mode === 'merge') addMergeFiles(pdfs);
    else openSplitFile(pdfs[0]);
  });

  // ---------- 병합 ----------
  let items = []; // {id, name, bytes, pages, thumb}
  let nextId = 1;

  async function addMergeFiles(files) {
    if (!files.length) return;
    const failed = [];
    await work('PDF 여는 중...', async () => {
      for (const f of files) {
        try {
          const bytes = new Uint8Array(await f.arrayBuffer());
          const pdf = await W.readPdf(bytes);
          const item = { id: nextId++, name: f.name, bytes, pages: pdf.numPages, thumb: '' };
          try { item.thumb = (await drawThumb(pdf, 1, 44, 56)).toDataURL(); } catch (e) { console.warn(e); }
          pdf.destroy();
          items.push(item);
        } catch (e) {
          console.error(e);
          failed.push(f.name + ': ' + W.openErrorMessage(e));
        }
      }
    });
    renderMerge();
    if (failed.length) W.toast(failed.slice(0, 3).join(' / ') + (failed.length > 3 ? ' 외 ' + (failed.length - 3) + '개' : ''), 7000);
  }

  function renderMerge() {
    const list = $('mergeList');
    list.textContent = '';
    items.forEach((it, i) => {
      const li = make('li', 'merge-item');
      li.dataset.id = it.id;
      const grip = make('span', 'grip', '☰');
      grip.title = '끌어서 순서 바꾸기';
      grip.setAttribute('aria-hidden', 'true');
      const img = make('img', 'thumb');
      img.alt = '';
      if (it.thumb) img.src = it.thumb;
      const info = make('div', 'info');
      const nm = make('span', 'nm', (i + 1) + '. ' + it.name);
      nm.title = it.name;
      info.append(nm, make('span', 'sub', it.pages + '쪽 · ' + mb(it.bytes.length)));
      const btns = make('div', 'btns');
      const btn = (act, label, title, disabled) => {
        const b = make('button', 'ghost' + (act === 'del' ? ' danger' : ''), label);
        b.type = 'button';
        b.dataset.act = act;
        b.title = title;
        b.setAttribute('aria-label', it.name + ' ' + title);
        b.disabled = disabled;
        btns.append(b);
      };
      btn('up', '▲', '위로', i === 0);
      btn('down', '▼', '아래로', i === items.length - 1);
      btn('del', '✕', '빼기', false);
      li.append(grip, img, info, btns);
      list.append(li);
    });
    const pages = items.reduce((s, x) => s + x.pages, 0);
    const size = items.reduce((s, x) => s + x.bytes.length, 0);
    $('mergeSummary').textContent = !items.length ? '합칠 PDF를 2개 이상 넣어 주세요.'
      : items.length === 1 ? 'PDF를 하나 더 넣어 주세요.'
        : 'PDF ' + items.length + '개, 모두 ' + pages + '쪽 (' + mb(size) + ')';
    $('mergeWarn').hidden = size <= WARN_BYTES;
    $('mergeWarn').textContent = WARN_TEXT;
    $('btnMergeSave').disabled = $('btnMergeEdit').disabled = items.length < 2;
  }

  $('mergeList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const id = +b.closest('li').dataset.id;
    const i = items.findIndex((x) => x.id === id);
    const act = b.dataset.act;
    const [it] = items.splice(i, 1);
    if (act !== 'del') items.splice(act === 'up' ? i - 1 : i + 1, 0, it);
    renderMerge();
    if (act !== 'del') { // 키보드로 계속 옮길 수 있게 초점 유지
      const li = $('mergeList').querySelector('li[data-id="' + id + '"]');
      const same = li.querySelector('[data-act=' + act + ']');
      (same.disabled ? li.querySelector('[data-act=' + (act === 'up' ? 'down' : 'up') + ']') : same).focus();
    }
  });

  // 끌어서 순서 바꾸기 (마우스, 손가락 공통)
  let drag = null;
  $('mergeList').addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip || drag) return;
    e.preventDefault();
    drag = { li: grip.closest('li'), pointer: e.pointerId };
    drag.li.classList.add('drag');
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    const list = $('mergeList');
    const after = [...list.children].filter((x) => x !== drag.li)
      .find((x) => { const r = x.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; }) || null;
    if (drag.li.nextElementSibling !== after) list.insertBefore(drag.li, after);
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    drag = null;
    const order = [...$('mergeList').children].map((x) => +x.dataset.id);
    items.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    renderMerge();
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  const mergeName = () => PdfOps.baseName(items[0].name) + '_병합.pdf';
  const runMerge = () => PdfOps.mergePdfs(items.map((x) => x.bytes));

  $('btnMergeSave').addEventListener('click', () => work('PDF 합치는 중...', async () => {
    const name = mergeName();
    const { bytes, lostFields } = await runMerge();
    W.saveFile(bytes, name);
    W.toast('다운로드했습니다: ' + name + (lostFields ? '. ' + LOST_TEXT : ''), lostFields ? 6000 : 2600);
  }));
  $('btnMergeEdit').addEventListener('click', () => {
    if (!W.confirmDiscard()) return;
    work('PDF 합치는 중...', async () => {
      const { bytes, lostFields } = await runMerge();
      await W.showPdf(bytes, mergeName());
      W.state.unsaved = true;
      await setMode('edit');
      W.toast(lostFields ? LOST_TEXT : '합친 PDF를 열었습니다. 편집한 뒤 PDF 저장을 눌러 주세요.', lostFields ? 6000 : 3500);
    });
  });
  bindDrop($('mergeDrop'), $('mergeFiles'), addMergeFiles);

  // ---------- 분할 ----------
  const split = { pdf: null, bytes: null, name: '', from: null, picked: new Set(), stamp: null };
  let thumbWatcher = null;

  const radio = (name) => document.querySelector('input[name=' + name + ']:checked').value;
  // 편집 내용이 그대로면 다시 만들지 않음
  const editorStamp = () => ({ bytes: W.state.bytes, objects: JSON.stringify(W.state.objects) });

  function setSplitSource(pdf, bytes, name, from, stamp) {
    const sameDoc = from === 'editor' && split.from === 'editor' && split.stamp.bytes === stamp.bytes;
    if (split.pdf) split.pdf.destroy();
    Object.assign(split, { pdf, bytes, name, from, stamp });
    if (!sameDoc) split.picked.clear(); // 같은 PDF 에 글자만 더 넣었으면 고른 페이지를 유지
    $('splitDrop').hidden = true;
    $('splitCard').hidden = false;
    $('splitName').textContent = $('splitName').title = name + ' (' + pdf.numPages + '쪽)' + (from === 'editor' ? ' · 편집 내용 포함' : '');
    $('splitChunk').max = pdf.numPages;
    $('splitWarn').hidden = bytes.length <= WARN_BYTES;
    $('splitWarn').textContent = WARN_TEXT;
    buildThumbs();
    updateSplit();
  }

  async function useEditorPdf() {
    const stamp = editorStamp();
    await work('PDF 준비 중...', async () => {
      const { bytes, fallbackNames } = await W.buildEditedPdf();
      setSplitSource(await W.readPdf(bytes), bytes, W.state.fileName, 'editor', stamp);
      if (fallbackNames.size) W.toast(W.fallbackMessage(fallbackNames), 6000);
    });
  }

  async function enterSplit() {
    $('btnSplitEditor').hidden = !(W.state.pdf && split.from === 'file');
    if (!W.state.pdf || split.from === 'file') return;
    const now = editorStamp();
    if (split.stamp && split.stamp.bytes === now.bytes && split.stamp.objects === now.objects) return;
    await useEditorPdf();
  }

  async function openSplitFile(file) {
    if (!file) return;
    W.busy(true, 'PDF 여는 중...');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      setSplitSource(await W.readPdf(bytes), bytes, file.name, 'file', null);
      $('btnSplitEditor').hidden = !W.state.pdf;
    } catch (e) {
      console.error(e);
      W.toast(W.openErrorMessage(e), 4000);
    } finally {
      W.busy(false);
    }
  }
  bindDrop($('splitDrop'), $('splitFile'), (fs) => openSplitFile(fs[0]));
  $('btnSplitOpen').addEventListener('click', () => $('splitFile').click());
  $('btnSplitEditor').addEventListener('click', async () => {
    await useEditorPdf();
    $('btnSplitEditor').hidden = split.from !== 'file';
  });

  // 미리보기는 화면에 들어온 페이지만 그림
  function buildThumbs() {
    const box = $('thumbs');
    box.textContent = '';
    box.scrollTop = 0;
    if (thumbWatcher) thumbWatcher.disconnect();
    const pdf = split.pdf;
    thumbWatcher = new IntersectionObserver((entries, watcher) => entries.forEach(async (en) => {
      if (!en.isIntersecting) return;
      watcher.unobserve(en.target);
      try {
        const c = await drawThumb(pdf, +en.target.dataset.page, 110, 130);
        en.target.querySelector('.pic').replaceChildren(c);
      } catch (e) {
        if (pdf === split.pdf) console.warn(e); // 다른 PDF 로 바뀌어 멈춘 것은 무시
      }
    }), { root: box, rootMargin: '200px' });
    for (let n = 1; n <= pdf.numPages; n++) {
      const b = make('button', 'page-thumb');
      b.type = 'button';
      b.dataset.page = n;
      b.append(make('span', 'pic'), make('span', 'cap', n));
      box.append(b);
      thumbWatcher.observe(b);
    }
  }
  $('thumbs').addEventListener('click', (e) => {
    const b = e.target.closest('.page-thumb');
    if (!b || radio('splitHow') !== 'pick') return;
    const n = +b.dataset.page;
    if (!split.picked.delete(n)) split.picked.add(n);
    updateSplit();
  });
  $('btnPickAll').addEventListener('click', () => { for (let n = 1; n <= split.pdf.numPages; n++) split.picked.add(n); updateSplit(); });
  $('btnPickNone').addEventListener('click', () => { split.picked.clear(); updateSplit(); });

  // 지금 설정대로면 나올 묶음. 아직 정하지 않았으면 빈 목록, 잘못 적었으면 Error
  function currentGroups() {
    const how = radio('splitHow');
    const count = split.pdf.numPages;
    if (how === 'pick') return split.picked.size ? [[...split.picked].sort((a, b) => a - b)] : [];
    if (how === 'chunk') return PdfOps.chunkPages(count, Number($('splitChunk').value));
    return $('splitRanges').value.trim() ? PdfOps.parseRanges($('splitRanges').value, count) : [];
  }

  function updateSplit() {
    const how = radio('splitHow');
    document.querySelectorAll('[data-how]').forEach((e) => { e.hidden = e.dataset.how !== how; });
    $('btnPickAll').hidden = $('btnPickNone').hidden = how !== 'pick';
    clearResults();
    let groups = [];
    let error = '';
    if (split.pdf) { try { groups = currentGroups(); } catch (e) { error = e.message; } }
    $('splitSummary').classList.toggle('err', !!error);
    $('splitSummary').textContent = error || (!split.pdf ? '나눌 PDF를 먼저 열어 주세요.'
      : !groups.length ? (how === 'pick' ? '뽑을 페이지를 골라 주세요.' : '나눌 범위를 적어 주세요.')
        : how === 'pick' ? '고른 ' + groups[0].length + '쪽을 PDF 1개로 저장합니다.'
          : 'PDF ' + groups.length + '개로 나눕니다.');
    $('splitOut').hidden = groups.length < 2;
    $('btnSplitSave').disabled = !groups.length;
    $('btnSplitSave').textContent = how === 'pick' ? '뽑아서 저장' : '나눠서 저장';

    const partOf = new Map(); // 페이지 → 들어가는 파일 번호들
    groups.forEach((g, i) => g.forEach((n) => partOf.set(n, (partOf.get(n) || []).concat(i + 1))));
    $('thumbs').querySelectorAll('.page-thumb').forEach((b) => {
      const n = +b.dataset.page;
      const parts = partOf.get(n);
      b.classList.toggle('on', !!parts);
      b.disabled = how !== 'pick';
      if (how === 'pick') b.setAttribute('aria-pressed', String(!!parts)); else b.removeAttribute('aria-pressed');
      b.setAttribute('aria-label', n + '쪽');
      const cap = b.querySelector('.cap');
      cap.textContent = n;
      if (parts && how !== 'pick') cap.append(' · ', make('b', '', '파일 ' + parts.join(', ')));
    });
  }
  document.querySelectorAll('input[name=splitHow]').forEach((r) => r.addEventListener('change', updateSplit));
  $('splitRanges').addEventListener('input', updateSplit);
  $('splitChunk').addEventListener('input', updateSplit);

  const savedWay = document.querySelector('input[name=splitSave][value="' + (W.store.get('pe.splitSave', 'zip') === 'each' ? 'each' : 'zip') + '"]');
  savedWay.checked = true;
  document.querySelectorAll('input[name=splitSave]').forEach((r) => r.addEventListener('change', () => {
    W.store.set('pe.splitSave', radio('splitSave'));
    clearResults();
  }));

  function clearResults() {
    $('splitResults').hidden = true;
    $('splitResultList').textContent = '';
  }
  function showResults(files) {
    const list = $('splitResultList');
    list.textContent = '';
    files.forEach((f) => {
      const li = make('li');
      const nm = make('span', '', f.name);
      nm.title = f.name;
      const b = make('button', 'ghost small', '받기');
      b.type = 'button';
      b.setAttribute('aria-label', f.name + ' 받기');
      b.addEventListener('click', () => W.saveFile(f.bytes, f.name));
      li.append(nm, b);
      list.append(li);
    });
    $('splitResults').hidden = false;
  }

  $('btnSplitSave').addEventListener('click', () => work('PDF 나누는 중...', async () => {
    const groups = currentGroups();
    const names = PdfOps.partNames(split.name, groups);
    const { files, lostFields } = await PdfOps.splitPdf(split.bytes, groups);
    const parts = files.map((bytes, i) => ({ name: names[i], bytes }));
    let done;
    if (parts.length === 1) {
      W.saveFile(parts[0].bytes, parts[0].name);
      done = '다운로드했습니다: ' + parts[0].name;
    } else if (radio('splitSave') === 'zip') {
      const name = PdfOps.baseName(split.name) + '_분할.zip';
      W.saveFile(PdfOps.makeZip(parts), name, 'application/zip');
      done = '다운로드했습니다: ' + name + ' (PDF ' + parts.length + '개)';
    } else {
      showResults(parts);
      for (const p of parts) { // 한꺼번에 시작하면 일부가 무시되므로 간격을 둠
        W.saveFile(p.bytes, p.name);
        await new Promise((r) => setTimeout(r, 350));
      }
      done = 'PDF ' + parts.length + '개를 다운로드했습니다.';
    }
    W.toast(done + (lostFields ? ' ' + LOST_TEXT : ''), lostFields ? 6000 : 3000);
  }));

  renderMerge();
  updateSplit();
})();
