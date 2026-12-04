// app.js — browser wiring: file picking, marking, overlay swap lifecycle.
// All pure math/session/budget logic lives in overlay-core.js (OverlayCore).
//
// Decoded-image budget (hard requirement: <= 3 full-size decoded images at
// once, including ones about to be displayed):
//   * A full-size ImageBitmap is acquired only to paint a canvas, and is
//     closed immediately afterwards, so the displayed overlay keeps no bitmap.
//   * Previews and swap probes share one serial lock, so at most one transient
//     bitmap exists at a time; a swap briefly holds its two new bitmaps
//     together (peak 2), always within the cap of three.
//   * Canvas backing stores are draw targets, not "decoded images", and the
//     previews are deliberately downscaled.

(function () {
  'use strict';

  const core = window.OverlayCore;

  const slots = core.createSlotRegistry(3);
  const session = core.createSwapSession();

  const MAX_PREVIEW_W = 360;
  const MAX_PREVIEW_H = 300;

  const el = {
    fileRef: document.getElementById('file-ref'),
    fileTry: document.getElementById('file-try'),
    canvasRef: document.getElementById('canvas-ref'),
    canvasTry: document.getElementById('canvas-try'),
    hintRef: document.getElementById('hint-ref'),
    hintTry: document.getElementById('hint-try'),
    clearRef: document.getElementById('clear-ref'),
    clearTry: document.getElementById('clear-try'),
    marksRef: document.getElementById('marks-ref'),
    marksTry: document.getElementById('marks-try'),
    apply: document.getElementById('apply'),
    opacity: document.getElementById('opacity'),
    opacityValue: document.getElementById('opacity-value'),
    status: document.getElementById('status'),
    stage: document.getElementById('stage'),
    layerRef: document.getElementById('layer-ref'),
    layerTry: document.getElementById('layer-try'),
    info: document.getElementById('transform-info'),
    infoScale: document.getElementById('info-scale'),
    infoRotate: document.getElementById('info-rotate'),
    infoTranslate: document.getElementById('info-translate'),
    infoResidual: document.getElementById('info-residual'),
    cardDownload: document.getElementById('card-download'),
    cardOpenBtn: document.getElementById('card-open-btn'),
    cardOpen: document.getElementById('card-open'),
    batchPickBtn: document.getElementById('batch-pick-btn'),
    batchFiles: document.getElementById('batch-files'),
    handoverPanel: document.getElementById('handover-panel'),
    handoverMeta: document.getElementById('handover-meta'),
    handoverSlots: document.getElementById('handover-slots'),
    cardRestorePair: document.getElementById('card-restore-pair'),
    batchStatus: document.getElementById('batch-status'),
    handoverLog: document.getElementById('handover-log'),
    handoverRef: document.getElementById('handover-ref'),
    handoverTry: document.getElementById('handover-try'),
  };

  // pending[role] = {
  //   file, width, height (full px), previewScale,
  //   marks: [{x,y} in FULL pixels]
  // }
  const pending = { ref: null, try: null };
  // Committed overlay state (null until first successful swap). The decoded
  // bitmaps are only held long enough to paint the two canvases, then closed;
  // what stays on screen lives in the canvas backing stores, so the steady
  // state holds ZERO full-size decoded images and a swap peaks at two.
  // committed = { dims, marks, transform, sourceFiles: {ref: File, try: File} }
  let committed = null;
  let previewSerial = { ref: 0, try: 0 };
  let tokenSerial = 0;
  const nextToken = (role) => 'tok-' + role + '-' + (++tokenSerial);

  // ---------- shift handover card state -------------------------------------
  // handover is null until a card is opened. Each card slot gets a runtime
  // record; the card itself only carries name + sha256 + full-res marks.
  //
  // Slot runtime statuses:
  //   waiting   : no content-matching PNG yet (the column/pair is missing)
  //   matched   : a content-matching file has been seen (committed pair only,
  //               waiting for its partner / restore run)
  //   loaded    : the card original was auto-loaded into a pending column and
  //               its card marks were restored
  //   restored  : the card's committed pair has been painted onto the stage
  //   replaced  : the successor deliberately picked a DIFFERENT image for a
  //               pending column and re-marked it; late card originals must not
  //               overwrite it
  //   kept      : the card original arrived late but the slot already held the
  //               successor's own choice — the arriving original is recorded,
  //               the successor's image/marks/overlay stay in use
  let handover = null;
  let handoverSeq = 0;
  let restoreInFlight = false;

  function clonePoints(points) {
    return (points || []).map((p) => ({ x: p.x, y: p.y }));
  }

  function shortHash(sha) {
    return sha ? sha.slice(0, 8) + '…' + sha.slice(-6) : '';
  }

  function setBatchStatus(text, kind) {
    if (!el.batchStatus) return;
    el.batchStatus.textContent = text || '';
    el.batchStatus.className = 'batch-status' + (kind ? ' ' + kind : '');
  }

  // Ordered, sequence-numbered event trail. It is both the on-page record of
  // restore-vs-read ordering and the handle used by the self-tests.
  function hlog(event, detail, cssClass) {
    if (!handover) return null;
    const rec = { seq: ++handoverSeq, t: Date.now(), event, detail: detail || {}, cls: cssClass || '' };
    handover.log.push(rec);
    renderHandoverLog();
    return rec;
  }

  function renderHandoverLog() {
    const list = el.handoverLog;
    if (!list || !handover) return;
    list.replaceChildren ? list.replaceChildren() : (list.innerHTML = '');
    const records = handover.log.slice(-80);
    for (const rec of records) {
      const li = document.createElement('li');
      if (rec.cls) li.className = 'log-' + rec.cls;
      const seq = document.createElement('span');
      seq.className = 'log-seq';
      seq.textContent = '#' + rec.seq;
      const ev = document.createElement('span');
      ev.className = 'log-event';
      ev.textContent = rec.event;
      li.appendChild(seq);
      li.appendChild(document.createTextNode(' '));
      li.appendChild(ev);
      const d = summarizeLogDetail(rec);
      if (d) {
        li.appendChild(document.createTextNode('  ' + d));
      }
      list.appendChild(li);
    }
    list.scrollTop = list.scrollHeight;
  }

  function summarizeLogDetail(rec) {
    const d = rec.detail || {};
    const parts = [];
    if (d.name) parts.push(d.name);
    if (d.slot) parts.push(d.slot);
    if (d.sha256) parts.push(shortHash(d.sha256));
    if (typeof d.bytes === 'number') parts.push(d.bytes + 'B');
    if (typeof d.readMs === 'number') parts.push('读盘 ' + d.readMs + 'ms');
    if (typeof d.marks === 'number') parts.push(d.marks + ' 点');
    if (d.scale != null) parts.push('scale ' + Number(d.scale).toFixed(3));
    if (d.reason) parts.push(d.reason);
    if (Array.isArray(d.slotKeys) && d.slotKeys.length) parts.push('→ ' + d.slotKeys.join(','));
    return parts.join(' · ');
  }

  function setStatus(text, kind) {
    el.status.textContent = text || '';
    el.status.className = 'status' + (kind ? ' ' + kind : '');
  }

  function reasonText(code, detail) {
    const base = core.REASON_TEXT_ZH[code] || code;
    return detail ? base + '（' + detail + '）' : base;
  }

  // ---------- preview rendering (small canvas, transient full-size decode) --

  function drawPreview(role) {
    const state = pending[role];
    const target = role === 'ref' ? el.canvasRef : el.canvasTry;
    const hint = role === 'ref' ? el.hintRef : el.hintTry;
    const ctx = target.getContext('2d');
    if (!state) {
      ctx.clearRect(0, 0, target.width, target.height);
      hint.textContent = '未选片';
      hint.style.display = 'flex';
      return;
    }
    hint.style.display = 'none';
    ctx.clearRect(0, 0, target.width, target.height);
    const color = role === 'ref' ? '#e0a458' : '#6fb7d9';
    state.marks.forEach((p, i) => {
      const x = p.x * state.previewScale;
      const y = p.y * state.previewScale;
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#14171c';
      ctx.stroke();
      ctx.fillStyle = '#14171c';
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
    if (state.marks.length < 2) {
      ctx.fillStyle = 'rgba(231,235,240,0.85)';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('点第 ' + (state.marks.length + 1) + ' 个布景点', 10, target.height - 12);
    }
  }

  function refreshMarkState(role) {
    const state = pending[role];
    const count = state ? state.marks.length : 0;
    const markEl = role === 'ref' ? el.marksRef : el.marksTry;
    const clearBtn = role === 'ref' ? el.clearRef : el.clearTry;
    markEl.textContent = '标记 ' + count + '/2';
    clearBtn.disabled = count === 0;
    el.apply.disabled = !(pending.ref && pending.try);
  }

  // Strictly serial latest-wins decode lock. Only ONE task body runs at a
  // time, so full-size decodes never overlap. A swap's two bitmaps are the
  // most that coexist, and previews run alone, keeping the decoded-image peak
  // at two — within the cap of three. A task that is stale by the time it
  // acquires the lock resolves immediately without decoding or holding a slot;
  // when swaps are queued back-to-back, only the newest generation decodes.
  let lockTail = Promise.resolve();
  function withFullDecodeLock(task, isStale) {
    const run = lockTail.then(() => {
      if (isStale && isStale()) return undefined;
      return task();
    });
    // The lock chain itself never rejects; callers still get the real
    // rejection through `run`, and one failed task cannot block later ones.
    lockTail = run.then(() => {}, () => {});
    return run;
  }

  function loadPreview(role, file, presetMarks) {
    const mySerial = ++previewSerial[role];
    const initialMarks = Array.isArray(presetMarks) ? clonePoints(presetMarks) : [];
    return withFullDecodeLock(async () => {
      if (mySerial !== previewSerial[role]) return; // a newer choice for THIS role
      const token = nextToken('preview-' + role);
      let bitmap;
      try {
        // Full-size decode: counted against the 3-image budget, then closed.
        slots.acquire(token, '预览解码 ' + role);
        bitmap = await createImageBitmap(file);
        const scale = Math.min(
          MAX_PREVIEW_W / bitmap.width,
          MAX_PREVIEW_H / bitmap.height,
          1
        );
        const target = role === 'ref' ? el.canvasRef : el.canvasTry;
        target.width = Math.max(1, Math.round(bitmap.width * scale));
        target.height = Math.max(1, Math.round(bitmap.height * scale));
        target.getContext('2d').drawImage(bitmap, 0, 0, target.width, target.height);
        pending[role] = {
          file,
          width: bitmap.width,
          height: bitmap.height,
          previewScale: scale,
          // Card marks are full-resolution coordinates of the content-identical
          // original, so they are restored verbatim; a replacement image gets [].
          marks: initialMarks,
        };
      } catch (err) {
        pending[role] = null;
        setStatus(
          reasonText(role === 'ref' ? 'bad-ref-image' : 'bad-try-image', err.message),
          'error'
        );
      } finally {
        if (bitmap) bitmap.close();
        slots.release(token);
        drawPreview(role);
        refreshMarkState(role);
      }
    }, () => mySerial !== previewSerial[role]);
  }

  // ---------- canvas marking ------------------------------------------------

  function canvasToFullPoint(canvas, state, ev) {
    const rect = canvas.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    const cssY = ev.clientY - rect.top;
    const backingX = (cssX / rect.width) * canvas.width;
    const backingY = (cssY / rect.height) * canvas.height;
    return {
      x: backingX / state.previewScale,
      y: backingY / state.previewScale,
    };
  }

  function bindCanvas(role, canvas) {
    canvas.addEventListener('click', (ev) => {
      const state = pending[role];
      if (!state) return;
      const p = canvasToFullPoint(canvas, state, ev);
      // First two clicks are marks 1 then 2; a third click restarts the pair.
      if (state.marks.length >= 2) state.marks = [p];
      else state.marks.push(p);
      drawPreview(role);
      refreshMarkState(role);
    });
  }
  bindCanvas('ref', el.canvasRef);
  bindCanvas('try', el.canvasTry);

  el.clearRef.addEventListener('click', () => {
    if (pending.ref) { pending.ref.marks = []; drawPreview('ref'); refreshMarkState('ref'); }
  });
  el.clearTry.addEventListener('click', () => {
    if (pending.try) { pending.try.marks = []; drawPreview('try'); refreshMarkState('try'); }
  });

  el.fileRef.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) void onColumnPicked('ref', file);
    e.target.value = ''; // allow re-picking the same file later
  });
  el.fileTry.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) void onColumnPicked('try', file);
    e.target.value = '';
  });

  // ---------- opacity: always adjustable, even while swapping ---------------

  el.opacity.addEventListener('input', () => {
    const v = Number(el.opacity.value) / 100;
    el.opacityValue.textContent = el.opacity.value + '%';
    el.layerTry.style.opacity = String(v);
  });

  // ---------- server-side PNG validation ------------------------------------

  async function validateOnServer(file, role) {
    const fd = new FormData();
    fd.append('role', role);
    fd.append('image', file);
    let resp;
    try {
      resp = await fetch('/api/validate', { method: 'POST', body: fd });
    } catch (err) {
      return { ok: false, reason: '网络错误：' + err.message };
    }
    let body = {};
    try { body = await resp.json(); } catch (_) { /* non-JSON error page */ }
    if (!resp.ok || !body.ok) {
      return { ok: false, reason: body.reason || 'HTTP ' + resp.status };
    }
    return { ok: true, width: body.width, height: body.height };
  }

  // ---------- the atomic pair swap ------------------------------------------

  // Decode one full-size image under the serial lock. The caller owns the
  // returned bitmap and must close it once it has been painted. A superseded
  // generation returns null after closing/releasing everything itself.
  async function decodeCandidate(file, role, gen) {
    const token = nextToken('probe-' + role);
    let bitmap;
    let acquired = false;
    try {
      if (session.isStale(gen)) return null;
      slots.acquire(token, '换片全尺寸解码 ' + role);
      acquired = true;
      bitmap = await createImageBitmap(file);
      if (session.isStale(gen)) {
        bitmap.close();
        slots.release(token);
        return null;
      }
      return {
        bitmap,
        token,
        role,
        width: bitmap.width,
        height: bitmap.height,
      };
    } catch (err) {
      if (bitmap) bitmap.close();
      if (acquired) slots.release(token);
      err.overlayRole = role;
      throw err;
    }
  }

  function fitStage() {
    if (!committed) return;
    const { width, height } = committed.dims.ref;
    const available = el.stage.parentElement.clientWidth || width;
    const fit = Math.min(1, available / width);
    el.stage.style.width = Math.round(width * fit) + 'px';
    el.stage.style.height = Math.round(height * fit) + 'px';

    el.layerRef.style.transform = 'scale(' + fit + ')';
    el.layerRef.style.transformOrigin = '0 0';
    // CSS transforms apply left-to-right, so scale the coordinate system first,
    // then express the similarity in those scaled units (translation included).
    const m = core.toCssMatrix(committed.transform);
    const mf = {
      a: m.a, b: m.b, c: m.c, d: m.d,
      e: m.e * fit, f: m.f * fit,
    };
    el.layerTry.style.transformOrigin = '0 0';
    el.layerTry.style.transform =
      'scale(' + fit + ') matrix(' +
      [mf.a, mf.b, mf.c, mf.d, mf.e, mf.f].map((n) => n.toFixed(6)).join(', ') + ')';
  }
  window.addEventListener('resize', fitStage);

  // Paint both freshly decoded bitmaps onto the stage canvases, then release
  // them: the canvas backing stores retain the pixels without counting as
  // decoded images.
  function paintOverlay(refBitmap, tryBitmap) {
    el.layerRef.width = refBitmap.width;
    el.layerRef.height = refBitmap.height;
    el.layerRef.getContext('2d').drawImage(refBitmap, 0, 0);

    el.layerTry.width = refBitmap.width;
    el.layerTry.height = refBitmap.height;
    el.layerTry.getContext('2d').drawImage(tryBitmap, 0, 0);

    el.stage.classList.remove('empty');
    el.opacity.disabled = false;
    fitStage();
    el.layerTry.style.opacity = String(Number(el.opacity.value) / 100);
  }

  function renderCommitted() {
    const t = committed.transform;
    el.info.hidden = false;
    el.infoScale.textContent = t.scale.toFixed(6) + ' ×';
    el.infoRotate.textContent = t.degrees.toFixed(3) + '°';
    el.infoTranslate.textContent = 'x=' + t.tx.toFixed(2) + '，y=' + t.ty.toFixed(2);
    const residuals = committed.marks.try.map((p, i) => {
      const q = core.applySimilarity(t, p);
      return core.distance(q, committed.marks.ref[i]);
    });
    el.infoResidual.textContent = '最大 ' + Math.max(...residuals).toExponential(2) + ' px';
  }

  // Shared atomic pair pipeline. Both the manual “整对换上” button and the
  // handover-card auto-restore feed it an exact snapshot of two Files plus
  // full-pixel marks, so the generation / serial-lock / budget / stale
  // semantics are identical for every commit path.
  //
  // Returns one of:
  //   { status: 'committed' }
  //   { status: 'invalid', code }   mark validation failed
  //   { status: 'error', code, reason }  image validation/decode failed
  //   { status: 'stale' }           a newer generation superseded this one
  async function executePairSwap(snapshot, options) {
    const opts = options || {};
    const busyText = opts.busyText || '正在校验两张 PNG 并试解码，旧叠图保留可调…';
    const successText = (transform) =>
      (opts.successPrefix || '整对换上成功') +
      '：缩放 ' + transform.scale.toFixed(4) + ' ×，旋转 ' + transform.degrees.toFixed(2) + '°';

    const gen = session.begin();

    // Snapshot this generation's exact selection. Later file choices replace
    // their source state; they must never mutate what an in-flight generation
    // validates.
    const refFile = snapshot.refFile;
    const tryFile = snapshot.tryFile;

    // 1) Mark pair validation (full-pixel coordinates).
    const pair = {
      refMarks: clonePoints(snapshot.refMarks),
      tryMarks: clonePoints(snapshot.tryMarks),
    };
    const markErr = core.validatePendingPair(pair);
    if (markErr) {
      if (session.isCurrent(gen)) setStatus(reasonText(markErr), 'error');
      return { status: 'invalid', code: markErr };
    }

    setStatus(busyText, 'busy');

    // 2) Server-side PNG validation (no local decode involved).
    const [refResult, tryResult] = await Promise.all([
      validateOnServer(refFile, 'ref').catch((e) => ({ ok: false, reason: e.message })),
      validateOnServer(tryFile, 'try').catch((e) => ({ ok: false, reason: e.message })),
    ]);
    if (session.isStale(gen)) return { status: 'stale' }; // a newer selection owns the UI now
    if (!refResult.ok) {
      if (session.isCurrent(gen)) setStatus(reasonText('bad-ref-image', refResult.reason), 'error');
      return { status: 'error', code: 'bad-ref-image', reason: refResult.reason };
    }
    if (!tryResult.ok) {
      if (session.isCurrent(gen)) setStatus(reasonText('bad-try-image', tryResult.reason), 'error');
      return { status: 'error', code: 'bad-try-image', reason: tryResult.reason };
    }

    // 3) Full-size decodes, serialised through one lock. A bitmap is released
    //    as soon as it has been painted, so at most the two new bitmaps ever
    //    coexist (peak 2 <= 3), regardless of how many overlays already exist.
    const decoded = await withFullDecodeLock(async () => {
      if (session.isStale(gen)) return null; // superseded before any decode
      const refDecoded = await decodeCandidate(refFile, 'ref', gen);
      if (!refDecoded) return null;
      let tryDecoded;
      try {
        tryDecoded = await decodeCandidate(tryFile, 'try', gen);
      } catch (err) {
        refDecoded.bitmap.close();
        slots.release(refDecoded.token);
        return { error: err };
      }
      if (!tryDecoded) {
        refDecoded.bitmap.close();
        slots.release(refDecoded.token);
        return null;
      }
      return { refDecoded, tryDecoded };
    }, () => session.isStale(gen));

    // `null` means this generation was superseded (skipped or returned stale).
    if (!decoded) return { status: 'stale' };
    if (decoded.error) {
      if (session.isCurrent(gen)) {
        const code = decoded.error.overlayRole === 'ref'
          ? 'bad-ref-image' : 'bad-try-image';
        setStatus(reasonText(code, decoded.error.message), 'error');
      }
      return {
        status: 'error',
        code: decoded.error.overlayRole === 'ref' ? 'bad-ref-image' : 'bad-try-image',
        reason: decoded.error.message,
      };
    }

    const { refDecoded, tryDecoded } = decoded;

    // Re-check after the await boundary: a newer generation may have begun
    // while these bitmaps were being decoded. Discard and leave the prior
    // overlay (which lives in the canvases) untouched.
    if (session.isStale(gen)) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      return { status: 'stale' };
    }

    // 4) Similarity transform from the four marks.
    let transform;
    try {
      transform = core.computeSimilarity(pair.refMarks, pair.tryMarks);
    } catch (err) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      if (session.isCurrent(gen)) setStatus(err.message, 'error');
      return { status: 'error', code: 'transform', reason: err.message };
    }

    // 5) Atomic commit: compute the new state, paint both canvases, then close
    //    the bitmaps and release their slots. The previous overlay needs no
    //    explicit cleanup because it never held decoded bitmaps. The source
    //    Files are retained (blob references, not decoded bitmaps) so a later
    //    card download can hash the exact committed content.
    committed = {
      dims: {
        ref: { width: refDecoded.width, height: refDecoded.height },
        try: { width: tryDecoded.width, height: tryDecoded.height },
      },
      marks: {
        ref: pair.refMarks.map((p) => ({ ...p })),
        try: pair.tryMarks.map((p) => ({ ...p })),
      },
      transform,
      sourceFiles: { ref: refFile, try: tryFile },
    };
    paintOverlay(refDecoded.bitmap, tryDecoded.bitmap);
    refDecoded.bitmap.close();
    tryDecoded.bitmap.close();
    slots.release(refDecoded.token);
    slots.release(tryDecoded.token);

    session.commit(gen);
    renderCommitted();
    if (session.isCurrent(gen)) setStatus(successText(transform), 'ok');
    return { status: 'committed', transform };
  }

  async function applySwap() {
    if (!pending.ref || !pending.try) return;
    const refState = pending.ref;
    const tryState = pending.try;
    const result = await executePairSwap({
      refFile: refState.file,
      tryFile: tryState.file,
      refMarks: refState.marks,
      tryMarks: tryState.marks,
    }, { source: 'manual' });
    // The successor took the initiative and swapped a (possibly re-selected)
    // pair after opening a card. A late card-committed restore must not silently
    // overwrite this overlay; the manual “按卡恢复” button remains available.
    if (result.status === 'committed' && handover) {
      handover.successorSwapped = true;
    }
    return result;
  }

  el.apply.addEventListener('click', () => { void applySwap(); });

  // =======================================================================
  // Shift handover cards: download / open / content-matched batch import
  // =======================================================================

  // ---- file bytes + content checksum --------------------------------------

  async function readFileBytes(file) {
    if (file && typeof file.arrayBuffer === 'function') {
      return new Uint8Array(await file.arrayBuffer());
    }
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result));
      reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
      reader.readAsArrayBuffer(file);
    });
  }

  // SHA-256 of the exact file bytes. Web Crypto is preferred in the browser
  // (localhost / https are secure contexts); the pure core implementation is
  // the fallback for non-secure contexts and the Node VM self-tests.
  async function hashFile(file) {
    const bytes = await readFileBytes(file);
    if (typeof crypto !== 'undefined' && crypto && crypto.subtle &&
        typeof crypto.subtle.digest === 'function') {
      try {
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return core.bytesToHex(new Uint8Array(digest));
      } catch (_err) { /* fall back to pure JS */ }
    }
    return core.sha256Hex(bytes);
  }

  function timestampSlug() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function triggerBrowserDownload(filename, text, mime) {
    try {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
      const blob = new Blob([text], { type: mime || 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      if (document.body && typeof document.body.appendChild === 'function') document.body.appendChild(a);
      if (typeof a.click === 'function') a.click();
      if (a.parentNode && typeof a.parentNode.removeChild === 'function') a.parentNode.removeChild(a);
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } }, 0);
      return true;
    } catch (_err) {
      return false;
    }
  }

  // ---- card download (first shift) --------------------------------------

  // Assemble the card from the CURRENT page state. Only name + checksum +
  // full-res marks are collected, for the committed pair and both columns.
  async function buildHandoverCard() {
    const entries = {};
    const put = (key, file, marks) => {
      if (!file || !file.name) return Promise.resolve();
      return hashFile(file).then((sha256) => {
        entries[key] = { name: file.name, sha256, marks: clonePoints(marks) };
      });
    };
    if (committed && committed.sourceFiles) {
      await put('committed:ref', committed.sourceFiles.ref, committed.marks.ref);
      await put('committed:try', committed.sourceFiles.try, committed.marks.try);
    }
    if (pending.ref && pending.ref.file) {
      await put('pending:ref', pending.ref.file, pending.ref.marks);
    }
    if (pending.try && pending.try.file) {
      await put('pending:try', pending.try.file, pending.try.marks);
    }
    return core.createHandoverCard(entries);
  }

  async function downloadCard() {
    const card = await buildHandoverCard();
    const json = core.serializeHandoverCard(card);
    const filename = 'stopmotion-handover-' + timestampSlug() + '.json';
    const saved = triggerBrowserDownload(filename, json, 'application/json;charset=utf-8');
    setStatus(
      '接班卡已生成' + (saved ? '并下载：' + filename : '（当前环境不支持自动下载，已在测试接口返回）') +
      '；卡内含 ' + Object.keys(card.entries).length + ' 个图位的文件名、SHA-256 与标点坐标。',
      'ok'
    );
    return { filename, json, card };
  }

  el.cardDownload.addEventListener('click', () => {
    void downloadCard().catch((err) => {
      setStatus('接班卡生成失败：' + (err && err.message ? err.message : err), 'error');
    });
  });

  // ---- card open (successor) ---------------------------------------------

  el.cardOpenBtn.addEventListener('click', () => {
    if (el.cardOpen && typeof el.cardOpen.click === 'function') el.cardOpen.click();
  });
  el.cardOpen.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const reader = file.text ? file.text() : new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsText(file);
    });
    reader
      .then((text) => openCardText(text))
      .catch((err) => setStatus('接班卡读取失败：' + (err && err.message ? err.message : err), 'error'));
  });

  function openCardText(text) {
    const card = core.parseHandoverCard(text); // throws HandoverCardError
    handover = {
      card,
      slots: new Map(),
      log: [],
      seq: 0,
      restoreDone: false,
      successorSwapped: false,
    };
    handoverSeq = 0;
    for (const key of core.CARD_SLOT_KEYS) {
      const entry = card.entries[key];
      if (!entry) continue;
      handover.slots.set(key, {
        key,
        entry,
        status: 'waiting', // waiting | matched | loaded | restored | replaced | kept
        file: null,
        sha256: null,
        actualName: null,
      });
    }
    el.handoverPanel.hidden = false;
    el.cardRestorePair.disabled = true;
    hlog('card-opened', {
      slotKeys: Object.keys(card.entries),
      issuedAt: card.issuedAt || '',
    }, 'read');
    renderHandoverSlots();
    updateColumnHandoverStates();
    setBatchStatus('接班卡已打开：请点“分批选入 PNG”，按卡中文件名与校验值找回图片（改名可认，同名错图仍缺）。', 'busy');
    setStatus('接班卡已打开，列出 ' + handover.slots.size + ' 个待交接图位；请分批选入 PNG。', 'busy');
    return card;
  }

  // ---- rendering of slot status + per-column missing indicators -----------

  function slotStateText(rt) {
    const meta = core.CARD_SLOT_META[rt.key];
    const e = rt.entry;
    switch (rt.status) {
      case 'restored':
        return '已按内容校验找回并恢复叠图（实际文件：' + rt.actualName + (rt.actualName !== e.name ? '，已改名但内容一致' : '') + '）';
      case 'loaded':
        return '已按内容校验找回原图，并恢复 ' + e.marks.length + ' 个标点（实际文件：' + rt.actualName + '）';
      case 'matched':
        return '已找到内容相符的文件（' + rt.actualName + '），等待同对另一张找齐后自动恢复';
      case 'replaced':
        return '本栏已由接班人另选图片「' + rt.actualName + '」并重新标点；卡内原标点不套用到新图';
      case 'kept':
        return '卡内原图后来补到（' + e.name + '），但本栏已有接班人重新选过的图和标点，按约定保留现用选择';
      case 'waiting':
      default: {
        if (rt.wrongNameObserved) {
          return '缺图：选入过同名文件「' + e.name + '」但内容校验不符（实际 ' + shortHash(rt.wrongNameObserved.sha256) +
            ' ≠ 期望 ' + shortHash(e.sha256) + '），同名错图仍按缺图处理；可另选正确 PNG 或换名原图';
        }
        return '缺图：尚未选入内容校验相符的 PNG。需要原文件「' + e.name + '」（SHA-256 ' + shortHash(e.sha256) +
          '）；改名的原图照用，同名错图不算';
      }
    }
  }

  function renderHandoverSlots() {
    const list = el.handoverSlots;
    if (!list || !handover) return;
    list.replaceChildren ? list.replaceChildren() : (list.innerHTML = '');
    const issued = handover.card.issuedAt;
    el.handoverMeta.textContent =
      '接班卡版本 v' + handover.card.version +
      (issued ? ' · 签发时间 ' + issued : '') +
      ' · 共 ' + handover.slots.size + ' 个图位 · 认图依据为 SHA-256 内容校验（文件名仅作提示）';

    for (const key of core.CARD_SLOT_KEYS) {
      const rt = handover.slots.get(key);
      if (!rt) continue;
      const meta = core.CARD_SLOT_META[key];
      const row = document.createElement('li');
      row.className = 'slot-row state-' + rt.status;
      row.dataset.slot = key;

      const label = document.createElement('span');
      label.className = 'slot-label';
      label.textContent = meta.labelZh;

      const file = document.createElement('span');
      file.className = 'slot-file';
      const nameNode = document.createElement('b');
      nameNode.textContent = rt.entry.name;
      file.appendChild(document.createTextNode('原文件名：'));
      file.appendChild(nameNode);
      file.appendChild(document.createTextNode('　'));
      const code = document.createElement('code');
      code.textContent = rt.entry.sha256;
      file.appendChild(code);
      file.appendChild(document.createTextNode('　标点 ' + rt.entry.marks.length + ' 个（原图坐标）'));

      const state = document.createElement('span');
      state.className = 'slot-state-text';
      state.textContent = slotStateText(rt);

      row.appendChild(label);
      row.appendChild(file);
      row.appendChild(state);
      list.appendChild(row);
    }

    const committedRts = ['committed:ref', 'committed:try'].map((k) => handover.slots.get(k));
    const pairFound = committedRts.every((rt) => rt && (rt.status === 'matched' || rt.status === 'restored'));
    el.cardRestorePair.disabled = !(pairFound && !handover.restoreDone && !restoreInFlight);
  }

  // The two picker columns get an explicit “缺哪张 / 已找回 / 已另选” line.
  function updateColumnHandoverStates() {
    if (!handover) {
      for (const role of ['ref', 'try']) {
        const node = role === 'ref' ? el.handoverRef : el.handoverTry;
        if (node) { node.hidden = true; node.textContent = ''; node.className = 'handover-state'; }
      }
      return;
    }
    for (const role of ['ref', 'try']) {
      const node = role === 'ref' ? el.handoverRef : el.handoverTry;
      const rt = handover.slots.get('pending:' + role);
      if (!node) continue;
      if (!rt) { node.hidden = true; continue; }
      node.hidden = false;
      node.className = 'handover-state is-' +
        (rt.status === 'loaded' ? 'restored' : rt.status === 'replaced' ? 'replaced' :
          rt.status === 'kept' ? 'kept' : 'missing');
      node.textContent = (role === 'ref' ? '参考帧栏交接：' : '试拍帧栏交接：') + slotStateText(rt);
    }
  }

  // ---- batch import: every file is processed independently ---------------

  el.batchPickBtn.addEventListener('click', () => {
    if (el.batchFiles && typeof el.batchFiles.click === 'function') el.batchFiles.click();
  });
  el.batchFiles.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    void ingestBatch(files);
  });
  el.cardRestorePair.addEventListener('click', () => {
    void restoreCommittedPair(true);
  });

  async function ingestBatch(files) {
    if (!handover) {
      setBatchStatus('请先打开接班卡，再分批选入 PNG。', 'error');
      setStatus('请先点“打开接班卡”选择卡片 JSON，再分批选入 PNG。', 'error');
      return;
    }
    hlog('batch-selected', { count: files.length, names: files.map((f) => f.name).join(', ') }, 'read');
    setBatchStatus('本批 ' + files.length + ' 个文件正在读取并计算校验值；各文件互不阻塞…', 'busy');
    // Fire every file independently and settle all; a slow unrelated read must
    // never delay matching of the committed pair or its overlay restoration.
    await Promise.allSettled(files.map((file) => ingestBatchFile(file)));
    renderHandoverSlots();
    updateColumnHandoverStates();
    const missingNames = Array.from(handover.slots.values())
      .filter((rt) => rt.status === 'waiting')
      .map((rt) => rt.entry.name);
    const pairHalfFound = ['committed:ref', 'committed:try']
      .map((k) => handover.slots.get(k))
      .filter((rt) => rt && rt.status === 'matched').length;
    const done = missingNames.length === 0 && (handover.restoreDone || pairHalfFound === 0);
    let summary;
    if (done) {
      summary = '本批处理完成：卡内图位均已有着落（接班人另选/保留的图与标点不受后续补图影响）。';
    } else {
      const parts = [];
      if (missingNames.length) parts.push('仍缺图：' + missingNames.join('、'));
      if (pairHalfFound > 0 && !handover.restoreDone) {
        parts.push('已换上的图对只找齐一张，另一张内容相符的 PNG 到齐后即自动恢复叠图');
      }
      summary = '本批处理完成：' + parts.join('；') + '。';
    }
    setBatchStatus(summary, done ? 'ok' : 'busy');
  }

  async function ingestBatchFile(file) {
    const started = Date.now();
    hlog('file-read-start', { name: file.name }, 'read');
    let bytes;
    try {
      bytes = await readFileBytes(file);
    } catch (err) {
      hlog('file-read-error', { name: file.name, reason: String(err && err.message || err) });
      return;
    }
    hlog('file-bytes-read', { name: file.name, bytes: bytes.length, readMs: Date.now() - started }, 'read');

    let sha;
    try {
      if (typeof crypto !== 'undefined' && crypto && crypto.subtle && typeof crypto.subtle.digest === 'function') {
        sha = core.bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
      } else {
        sha = core.sha256Hex(bytes);
      }
    } catch (err) {
      hlog('file-read-error', { name: file.name, reason: '校验计算失败：' + (err && err.message || err) });
      return;
    }
    hlog('file-hashed', { name: file.name, sha256: sha }, 'read');

    const route = core.routeCardFile(handover.card, { name: file.name, sha256: sha });
    hlog('file-routed', { name: file.name, sha256: sha, slotKeys: route.slotKeys, collisionSlotKeys: route.collisionSlotKeys });

    for (const key of route.collisionSlotKeys) {
      const rt = handover.slots.get(key);
      if (!rt) continue;
      // Same name but different content: record the wrong-name observation so
      // the slot keeps reporting 缺图 instead of trusting the filename.
      if (rt.status === 'waiting' || rt.status === 'matched') {
        rt.wrongNameObserved = { name: file.name, sha256: sha };
      }
      hlog('name-collision', { slot: key, name: file.name, sha256: sha, expectedSha: rt.entry.sha256 });
    }

    for (const key of route.slotKeys) {
      const rt = handover.slots.get(key);
      if (!rt) continue;
      await handleMatchedSlot(rt, file, sha, 'batch');
    }
  }

  // Apply a content-matched file to one card slot according to the current
  // reconciliation state. This is the single rule point for “only restore
  // still-missing images and marks; successor work stays in use”.
  async function handleMatchedSlot(rt, file, sha, via) {
    const meta = core.CARD_SLOT_META[rt.key];

    if (meta.scope === 'committed') {
      if (handover.restoreDone) {
        hlog('committed-duplicate', { slot: rt.key, name: file.name });
        return;
      }
      rt.file = file;
      rt.sha256 = sha;
      rt.actualName = file.name;
      if (rt.status !== 'matched') rt.status = 'matched';
      hlog('slot-matched', { slot: rt.key, name: file.name, via });
      renderHandoverSlots();
      await maybeRestoreCommitted();
      return;
    }

    // pending:* column slot
    if (rt.status === 'loaded') {
      hlog('pending-duplicate', { slot: rt.key, name: file.name });
      return;
    }
    if (rt.status === 'replaced' || rt.status === 'kept') {
      // The successor already chose another image and/or re-marked this column
      // after taking over. A later-arriving card original must NOT overwrite
      // that work (nor a swap built on it).
      rt.status = 'kept';
      rt.lateOriginal = { file, sha256: sha, name: file.name };
      hlog('late-original-kept', { slot: rt.key, name: file.name, current: rt.actualName });
      renderHandoverSlots();
      updateColumnHandoverStates();
      return;
    }

    // Still missing: load the content-identical original into the column and
    // restore the card's full-resolution marks verbatim.
    rt.file = file;
    rt.sha256 = sha;
    rt.actualName = file.name;
    rt.status = 'loaded';
    hlog('pending-restored', { slot: rt.key, name: file.name, marks: rt.entry.marks.length, via });
    await loadPreview(meta.role, file, rt.entry.marks);
    renderHandoverSlots();
    updateColumnHandoverStates();
  }

  // ---- successor using a column picker (“另选一张重新标点”) --------------

  async function onColumnPicked(role, file) {
    if (!handover) {
      await loadPreview(role, file);
      return;
    }
    const key = 'pending:' + role;
    const rt = handover.slots.get(key);
    let sha = null;
    try {
      sha = await hashFile(file);
    } catch (_err) {
      sha = null;
    }
    const isCardOriginal = !!rt && sha === rt.entry.sha256;
    if (isCardOriginal) {
      // Picked the exact card original through the column input: restore its
      // punctuation together with the preview.
      rt.file = file;
      rt.sha256 = sha;
      rt.actualName = file.name;
      rt.status = 'loaded';
      rt.wrongNameObserved = null;
      hlog('pending-restored', { slot: key, name: file.name, marks: rt.entry.marks.length, via: 'column' });
      await loadPreview(role, file, rt.entry.marks);
    } else {
      // A different image (or an unhashable one): the card marks belong to the
      // original coordinates and must not be applied; the successor re-marks.
      if (rt) {
        rt.status = 'replaced';
        rt.file = file;
        rt.sha256 = sha;
        rt.actualName = file.name;
        if (sha && rt.entry.name === file.name && sha !== rt.entry.sha256) {
          rt.wrongNameObserved = { name: file.name, sha256: sha };
        }
      }
      hlog('slot-replaced', { slot: key, name: file.name, sha256: sha || '' });
      await loadPreview(role, file, []);
    }
    renderHandoverSlots();
    updateColumnHandoverStates();
  }

  // ---- automatic restoration of the committed pair -----------------------

  async function maybeRestoreCommitted() {
    if (!handover || handover.restoreDone || restoreInFlight) return;
    if (handover.successorSwapped) {
      // The successor already committed their own pair; do not clobber it.
      // The explicit button still offers the card pair restore.
      renderHandoverSlots();
      return;
    }
    const refRt = handover.slots.get('committed:ref');
    const tryRt = handover.slots.get('committed:try');
    if (!refRt || !tryRt) return;
    if (refRt.status !== 'matched' && refRt.status !== 'restored') return;
    if (tryRt.status !== 'matched' && tryRt.status !== 'restored') return;
    if (!refRt.file || !tryRt.file) return;
    await restoreCommittedPair(false);
  }

  async function restoreCommittedPair(manual) {
    if (!handover || restoreInFlight) return;
    const refRt = handover.slots.get('committed:ref');
    const tryRt = handover.slots.get('committed:try');
    if (!refRt || !tryRt || !refRt.file || !tryRt.file) {
      if (manual) setStatus('卡内“已换上的图对”还缺图：请先分批选入两张内容相符的 PNG。', 'error');
      return;
    }
    // If the successor has already swapped their own overlay, a manual click
    // is an explicit request to go back to the card's committed pair.
    restoreInFlight = true;
    el.cardRestorePair.disabled = true;
    hlog('overlay-restore-start', {
      ref: refRt.actualName, try: tryRt.actualName, manual: !!manual,
    }, 'restored');
    setStatus('接班卡图对已找齐，正在恢复叠图（标点取自卡片原图坐标）…', 'busy');
    const result = await executePairSwap({
      refFile: refRt.file,
      tryFile: tryRt.file,
      refMarks: refRt.entry.marks,
      tryMarks: tryRt.entry.marks,
    }, {
      busyText: '正在按接班卡恢复已换上的图对（校验 + 解码），透明度仍可调节…',
      successPrefix: '接班卡图对叠图已恢复',
    });
    restoreInFlight = false;

    if (result.status === 'committed') {
      handover.restoreDone = true;
      refRt.status = 'restored';
      tryRt.status = 'restored';
      hlog('overlay-restored', {
        scale: result.transform.scale, degrees: result.transform.degrees,
        ref: refRt.actualName, try: tryRt.actualName,
      }, 'restored');
      setBatchStatus('卡内已换上的图对已恢复叠图；两栏待提交选片可继续核对，透明度随时可调。', 'ok');
    } else if (result.status === 'stale') {
      hlog('overlay-restore-stale', { reason: '被更新的换片代取代' });
      setBatchStatus('恢复被后续操作取代，已保留最新叠图。', 'busy');
    } else {
      hlog('overlay-restore-failed', { reason: result.code + (result.reason ? ':' + result.reason : '') });
      setBatchStatus('卡内图对恢复失败：' + result.code + '；可修正文件后点“按卡恢复”重试。', 'error');
      setStatus('接班卡图对恢复失败：' + result.code, 'error');
    }
    renderHandoverSlots();
    updateColumnHandoverStates();
  }

  // Expose internals for automated self-tests (harmless in normal use).
  window.__overlay = {
    core,
    get slots() { return slots; },
    get session() { return session; },
    get pending() { return pending; },
    get committed() { return committed; },
    applySwap,
    // handover test hooks
    openCardText,
    downloadCard,
    buildHandoverCard,
    ingestBatch,
    onColumnPicked,
    restoreCommittedPair,
    hashFile,
    get handover() { return handover; },
    get handoverLog() { return handover ? handover.log : []; },
  };
})();
