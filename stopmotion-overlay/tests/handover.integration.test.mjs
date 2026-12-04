// Handover-card integration tests for app.js, in the same sandboxed VM style
// as app.integration.test.mjs but with byte-backed Files, a real SHA-256
// (Node Web Crypto inside the VM, core.sha256Hex as the app fallback),
// simulated canvas clicks and a deterministic event timeline.
//
// Covers the shift-handover requirements:
//   H1  first-shift card -> fresh successor env: real PNG fixtures, renamed
//       copies restore the committed pair and the pending marks round-trip
//   H2  content identity: same-name wrong image stays missing; a renamed
//       original (different name, same bytes) then completes the pair
//   H3  REQUIRED SELF-TEST: one unrelated batch file reads slowly; the card
//       overlay is restored and painted BEFORE that slow read finishes; the
//       restore-vs-read order is recorded in the event log
//   H4  REQUIRED SELF-TEST: successor re-selects images and re-marks (and
//       swaps) BEFORE the card originals arrive; the late originals do not
//       overwrite the chosen images, marks or the committed overlay
//   H5  a late original only fills the still-missing column and restores its
//       marks; restored marks are immediately usable for a real swap
//   H6  the download button produces a downloadable JSON card in the DOM stub
//
// Run: node tests/handover.integration.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import path from 'node:path';
import { webcrypto } from 'node:crypto';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(here, '..');
const core = require(path.join(projectRoot, 'app', 'static', 'overlay-core.js'));
const FIXTURES = path.join(projectRoot, 'fixtures');

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed += 1;
  console.log('  ok -', name);
};

// ---- fakes ----------------------------------------------------------------

function makeClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
}

const CTX_STUB = new Proxy({}, {
  get: (_t, prop) => {
    if (prop === 'canvas') return undefined;
    return typeof prop === 'string' ? () => {} : undefined;
  },
  set: () => true,
});

function makeNode(id, tag) {
  const listeners = new Map();
  const node = {
    id,
    tagName: tag || (id && id.toUpperCase()) || 'NODE',
    width: 360,
    height: 240,
    style: {},
    classList: makeClassList(),
    className: '',
    disabled: false,
    hidden: false,
    textContent: '',
    innerHTML: '',
    value: '55',
    href: '',
    download: '',
    files: null,
    dataset: {},
    children: [],
    parentNode: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      return (listeners.get(type) || []).map((fn) => fn(event));
    },
    click() {
      (listeners.get('click') || []).forEach((fn) => fn({ target: node, currentTarget: node }));
    },
    appendChild(child) {
      child.parentNode = node;
      this.children.push(child);
      return child;
    },
    replaceChildren() {
      this.children.length = 0;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
    },
    remove() {},
    getContext() { return CTX_STUB; },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: this.width, bottom: this.height, width: this.width, height: this.height };
    },
  };
  return node;
}

class FakeFormData {
  constructor() { this.pairs = []; }
  append(key, value) { this.pairs.push([key, value]); }
  get(key) {
    const found = this.pairs.find(([k]) => k === key);
    return found ? found[1] : null;
  }
}

function pngDimensions(u8) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (u8.length < 24 || !sig.every((b, i) => u8[i] === b)) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

// A File-like object backed by exact bytes. `readDelayMs` slows ONLY the
// arrayBuffer() read so the slow-unrelated-image scenario is deterministic.
function byteFile(name, bytes, opts = {}) {
  const src = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  const copy = new Uint8Array(src.length);
  copy.set(src);
  const dims = pngDimensions(copy) || { width: opts.width || 400, height: opts.height || 300 };
  return {
    name,
    type: opts.type || 'image/png',
    width: dims.width,
    height: dims.height,
    bytes: copy,
    arrayBuffer() {
      const ab = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
      if (opts.readDelayMs) {
        return new Promise((resolve) => setTimeout(() => resolve(ab), opts.readDelayMs));
      }
      return Promise.resolve(ab);
    },
    text() { return Promise.resolve(new TextDecoder().decode(copy)); },
  };
}

function fixtureFile(name, fixtureName, opts) {
  return byteFile(name, new Uint8Array(readFileSync(path.join(FIXTURES, fixtureName))), opts);
}

const IDS = [
  'file-ref', 'file-try', 'canvas-ref', 'canvas-try', 'hint-ref', 'hint-try',
  'clear-ref', 'clear-try', 'marks-ref', 'marks-try', 'apply', 'opacity',
  'opacity-value', 'status', 'stage', 'layer-ref', 'layer-try',
  'transform-info', 'info-scale', 'info-rotate', 'info-translate',
  'info-residual',
  'card-download', 'card-open-btn', 'card-open', 'batch-pick-btn',
  'batch-files', 'handover-panel', 'handover-meta', 'handover-slots',
  'card-restore-pair', 'batch-status', 'handover-log',
  'handover-ref', 'handover-try',
];

function makeEnvironment(options = {}) {
  const elements = new Map(IDS.map((id) => [id, makeNode(id)]));
  // Mirror the `hidden` attributes present in index.html.
  for (const id of ['handover-panel', 'handover-ref', 'handover-try', 'card-open', 'batch-files']) {
    elements.get(id).hidden = true;
  }
  elements.get('stage').parentElement = { clientWidth: 800 };
  const windowListeners = new Map();
  const downloads = [];
  const blobs = [];
  let urlSeq = 0;

  let bitmapId = 0;
  const liveBitmaps = new Map();
  let peak = 0;
  const createImageBitmap = async (file) => {
    if (options.badFiles && options.badFiles.has(file.name)) {
      throw new Error('decode failed for ' + file.name);
    }
    if (options.decodeDelayMs) await new Promise((r) => setTimeout(r, options.decodeDelayMs));
    const id = ++bitmapId;
    const bitmap = {
      id, width: file.width, height: file.height, closed: false,
      close() { if (this.closed) return; this.closed = true; liveBitmaps.delete(id); },
    };
    liveBitmaps.set(id, bitmap);
    peak = Math.max(peak, liveBitmaps.size);
    return bitmap;
  };

  const fetchCalls = [];
  const fetch = async (_url, init) => {
    fetchCalls.push(init);
    const file = init.body && init.body.get ? init.body.get('image') : null;
    return {
      ok: true, status: 200,
      json: async () => ({ ok: true, width: file.width, height: file.height }),
    };
  };

  class FakeBlob {
    constructor(parts) {
      this.parts = parts;
      this.text = parts.map((p) => (typeof p === 'string' ? p : '')).join('');
      blobs.push(this);
    }
  }

  const documentStub = {
    getElementById: (id) => elements.get(id),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [], parentNode: null }),
    createElement: (tag) => {
      const node = makeNode('created-' + tag, tag);
      if (tag === 'a') {
        node.click = () => downloads.push({ download: node.download, href: node.href, blobText: blobs[blobs.length - 1] && blobs[blobs.length - 1].text });
      }
      return node;
    },
    body: makeNode('body'),
  };

  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Date, Number, String, Boolean, Math, JSON, Error,
    Map, Set, Object, Array, DataView, Uint8Array, ArrayBuffer,
    TextEncoder, TextDecoder,
    FormData: FakeFormData,
    Blob: FakeBlob,
    URL: { createObjectURL: () => 'blob:fake-' + (++urlSeq), revokeObjectURL() {} },
    OverlayCore: core,
    createImageBitmap,
    fetch,
    crypto: webcrypto,
    document: documentStub,
  };
  sandbox.window = {
    OverlayCore: core,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };

  const context = vm.createContext(sandbox);
  const appSource = readFileSync(path.join(projectRoot, 'app', 'static', 'app.js'), 'utf8');
  vm.runInContext(appSource, context, { filename: 'app.js' });

  const overlay = sandbox.window.__overlay;

  const env = {
    elements, sandbox, overlay, downloads, blobs,
    stats: {
      get liveBitmapCount() { return liveBitmaps.size; },
      get peak() { return peak; },
      get fetchCalls() { return fetchCalls.length; },
    },
    chooseFile(role, file) {
      const input = elements.get(role === 'ref' ? 'file-ref' : 'file-try');
      input.files = [file];
      input.dispatch('change', { target: input });
    },
    chooseBatch(files) {
      const input = elements.get('batch-files');
      input.files = files;
      input.dispatch('change', { target: input });
    },
    clickApply() { elements.get('apply').dispatch('click', {}); },
    clickDownload() { elements.get('card-download').dispatch('click', {}); },
    openCard(cardOrText) {
      const text = typeof cardOrText === 'string'
        ? cardOrText
        : core.serializeHandoverCard(cardOrText);
      return overlay.openCardText(text);
    },
    setMarks(role, marks) {
      overlay.pending[role].marks = marks.map((p) => ({ ...p }));
    },
    // Simulate two canvas clicks at FULL-image coordinates (the handler maps
    // through the preview scale + backing-store ratio itself).
    clickMark(role, points) {
      const state = overlay.pending[role];
      const canvas = elements.get(role === 'ref' ? 'canvas-ref' : 'canvas-try');
      for (const p of points) {
        const clientX = p.x * state.previewScale;
        const clientY = p.y * state.previewScale;
        canvas.dispatch('click', { clientX, clientY });
      }
    },
    statusText() { return elements.get('status').textContent; },
    statusKind() { return elements.get('status').className; },
    async settle() {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 60));
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    },
    async waitFor(predicate, timeoutMs = 3000, label = 'condition') {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        let value;
        try { value = predicate(); } catch (_) { value = false; }
        if (value) return value;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('timed out waiting for: ' + label);
    },
    async waitEvent(event, match, timeoutMs = 3000) {
      await this.waitFor(() => overlay.handoverLog.some((r) => r.event === event && (!match || match(r))),
        timeoutMs, 'event ' + event);
      return overlay.handoverLog.filter((r) => r.event === event && (!match || match(r))).pop();
    },
    rowBySlot(key) {
      return elements.get('handover-slots').children.find((n) => n.dataset.slot === key);
    },
    nodeText(n) {
      if (!n) return '';
      return (n.textContent || '') + n.children.map((c) => env.nodeText(c)).join('');
    },
    timeline() {
      return overlay.handoverLog.map((r) =>
        `  #${String(r.seq).padStart(2)} ${r.event}` +
        (r.detail.name ? `  name=${r.detail.name}` : '') +
        (r.detail.slot ? `  slot=${r.detail.slot}` : '') +
        (r.detail.readMs != null ? `  readMs=${r.detail.readMs}` : ''));
    },
  };
  return env;
}

// ---- shared fixtures / marks ---------------------------------------------

const REF_MARKS = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
const TRY_MARKS = [{ x: 120, y: 60 }, { x: 250, y: 240 }];

function cardWith(entries, issuedAt) {
  return core.createHandoverCard(entries, issuedAt || '2026-12-04T09:00:00.000Z');
}
const sha = (bytes) => core.sha256Hex(bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(bytes));

async function settleAll(env, ms = 80) {
  await env.settle();
  await new Promise((r) => setTimeout(r, ms));
}

// ---- H1: real fixtures, cross-environment card round trip + rename ---------

await test('H1 card round-trip across pages: renamed real PNGs restore pair and marks', async () => {
  // First shift: load the shipped real fixture PNGs, mark the baked dots and
  // swap the pair exactly as the UI does.
  const first = makeEnvironment();
  first.chooseFile('ref', fixtureFile('ref.png', 'ref.png'));
  first.chooseFile('try', fixtureFile('try.png', 'try.png'));
  await first.settle();
  assert.equal(first.overlay.pending.ref.width, 400, 'real IHDR dimensions parsed');
  first.setMarks('ref', REF_MARKS);
  first.setMarks('try', TRY_MARKS);
  first.clickApply();
  await first.settle();
  assert.ok(first.overlay.committed, 'first-shift overlay committed');

  const cardResult = await first.overlay.downloadCard();
  const card = core.parseHandoverCard(cardResult.json);
  // Checksums are the real SHA-256 of the fixture bytes (also verified against
  // Python hashlib when the feature was built).
  assert.equal(card.entries['committed:ref'].sha256,
    '3b6ee70e34c98a436a4a0f9bdeba1bb1aeb16f866357467129e5647668ffddde');
  assert.equal(card.entries['committed:try'].sha256,
    '5452dfa106905b18a36a6d47caa42b4ccbbd4f03d8894108a60a7a19aa80e62a');
  assert.deepEqual(card.entries['committed:ref'].marks, REF_MARKS);
  assert.deepEqual(card.entries['committed:try'].marks, TRY_MARKS);
  assert.match(cardResult.filename, /^stopmotion-handover-\d{8}-\d{6}\.json$/);

  // Successor shift: brand-new page environment, open the card, then import the
  // SAME bytes under RENAMED file names in one batch.
  const second = makeEnvironment();
  second.openCard(card);
  assert.equal(second.elements.get('handover-panel').hidden, false);
  second.chooseBatch([
    fixtureFile('接班-参考帧-改名.png', 'ref.png'),
    fixtureFile('接班-试拍帧-改名.png', 'try.png'),
  ]);
  await second.waitFor(() => second.overlay.committed, 3000, 'successor overlay restore');
  await settleAll(second);

  const committed = second.overlay.committed;
  assert.ok(committed, 'renamed originals restore the committed pair');
  assert.equal(committed.dims.ref.width, 400);
  assert.equal(committed.dims.try.width, 400);
  const t = committed.transform;
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, TRY_MARKS[i]);
    assert.ok(Math.abs(q.x - REF_MARKS[i].x) < 1e-6 && Math.abs(q.y - REF_MARKS[i].y) < 1e-6,
      'restored transform maps card marks');
  }
  // The same content fills the pending slots too, so the two columns show the
  // card's marks without any re-clicking.
  assert.deepEqual(second.overlay.pending.ref.marks.map((p) => [p.x, p.y]),
    REF_MARKS.map((p) => [p.x, p.y]));
  assert.deepEqual(second.overlay.pending.try.marks.map((p) => [p.x, p.y]),
    TRY_MARKS.map((p) => [p.x, p.y]));
  assert.ok(second.overlay.handoverLog.some((r) => r.event === 'overlay-restored'));
  assert.ok(second.nodeText(second.rowBySlot('committed:ref')).includes('已按内容校验找回并恢复叠图'));
  assert.equal(second.stats.liveBitmapCount, 0);
  assert.ok(second.stats.peak <= 3, 'peak decoded bitmaps ' + second.stats.peak);
});

// ---- H2: same-name wrong image is missing; renamed original wins -----------

await test('H2 same-name wrong content stays missing; renamed content-matched file restores', async () => {
  const realRef = new TextEncoder().encode('REAL-REF-BYTES-0001');
  const realTry = new TextEncoder().encode('REAL-TRY-BYTES-0002');
  const wrongRef = new TextEncoder().encode('SAME-NAME-BUT-WRONG-CONTENT');
  const RM = [{ x: 40, y: 40 }, { x: 360, y: 260 }];
  const TM = [{ x: 60, y: 50 }, { x: 340, y: 250 }];
  const card = cardWith({
    'committed:ref': { name: 'scene-ref.png', sha256: sha(realRef), marks: RM },
    'committed:try': { name: 'scene-try.png', sha256: sha(realTry), marks: TM },
  });
  const env = makeEnvironment();
  env.openCard(card);

  // Batch 1: a file carrying the EXPECTED NAME ref but wrong bytes, plus the
  // correct try shot. The ref slot must remain missing and the pair must not
  // restore.
  env.chooseBatch([
    byteFile('scene-ref.png', wrongRef),
    byteFile('scene-try.png', realTry),
  ]);
  await env.settle();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(env.overlay.committed, null, 'same-name wrong image must not restore');
  assert.ok(env.overlay.handoverLog.some((r) => r.event === 'name-collision' && r.detail.slot === 'committed:ref'));
  const refRow = env.rowBySlot('committed:ref');
  const refText = env.nodeText(refRow);
  assert.ok(refText.includes('同名') && refText.includes('缺图'), 'row explains same-name wrong: ' + refText);
  assert.equal(refRow.className, 'slot-row state-waiting');
  // This card carries committed slots only, so the per-column line has no
  // pending entry and stays hidden; the slot row above carries the missing
  // image explanation. (Column indicators are asserted in H4/H5.)
  assert.equal(env.elements.get('handover-ref').hidden, true);

  // Batch 2: the genuine reference arrives under a different name (rename OK).
  env.chooseBatch([byteFile('现场参考-最终定名.png', realRef)]);
  await env.waitFor(() => env.overlay.committed, 3000, 'pair restore after renamed ref');
  await env.settle();
  const t = env.overlay.committed.transform;
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, TM[i]);
    assert.ok(Math.abs(q.x - RM[i].x) < 1e-6 && Math.abs(q.y - RM[i].y) < 1e-6);
  }
  assert.equal(env.rowBySlot('committed:ref').className, 'slot-row state-restored');
  assert.equal(env.rowBySlot('committed:try').className, 'slot-row state-restored');
  assert.ok(env.overlay.handoverLog.some((r) => r.event === 'overlay-restored'));
});

// ---- H3: slow unrelated read vs overlay restore ordering (REQUIRED) -------

await test('H3 slow unrelated batch read does not block overlay restore; order recorded', async () => {
  const refBytes = new TextEncoder().encode('ORDER-REF-CONTENT');
  const tryBytes = new TextEncoder().encode('ORDER-TRY-CONTENT');
  const slowBytes = new TextEncoder().encode('UNRELATED-DETAIL-FRAME');
  const RM = [{ x: 50, y: 60 }, { x: 350, y: 240 }];
  const TM = [{ x: 70, y: 40 }, { x: 330, y: 260 }];
  const card = cardWith({
    'committed:ref': { name: 'order-ref.png', sha256: sha(refBytes), marks: RM },
    'committed:try': { name: 'order-try.png', sha256: sha(tryBytes), marks: TM },
  });
  const env = makeEnvironment();
  env.openCard(card);

  const slowFile = byteFile('zz-unrelated-slow.png', slowBytes, { readDelayMs: 500 });
  env.chooseBatch([
    byteFile('order-ref.png', refBytes),
    byteFile('order-try.png', tryBytes),
    slowFile,
  ]);

  // The committed pair is found from the two fast files; restoration must land
  // while the unrelated slow file is still inside its delayed read.
  await env.waitFor(() => env.overlay.committed, 3000, 'overlay restore before slow read');
  const slider = env.elements.get('opacity');
  assert.equal(slider.disabled, false, 'opacity enabled once card overlay is restored');
  slider.value = '40';
  slider.dispatch('input', {});
  assert.equal(env.elements.get('layer-try').style.opacity, '0.4',
    'opacity adjustable while another batch file is still reading');

  // Now wait for the slow unrelated file to finish reading.
  const slowRead = await env.waitEvent(
    'file-bytes-read',
    (r) => r.detail.name === 'zz-unrelated-slow.png',
    3000
  );
  await env.settle();

  const log = env.overlay.handoverLog;
  const restored = log.filter((r) => r.event === 'overlay-restored').pop();
  assert.ok(restored, 'overlay-restored event recorded');
  assert.ok(restored.seq < slowRead.seq,
    `overlay restore (#${restored.seq}) must precede slow file read completion (#${slowRead.seq})`);
  // The slow file is unrelated to every card slot.
  const routed = log.find((r) => r.event === 'file-routed' && r.detail.name === 'zz-unrelated-slow.png');
  assert.deepEqual(routed.detail.slotKeys, []);
  assert.deepEqual(routed.detail.collisionSlotKeys, []);
  // The restored overlay is exactly the card pair geometry.
  const t = env.overlay.committed.transform;
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, TM[i]);
    assert.ok(Math.abs(q.x - RM[i].x) < 1e-6 && Math.abs(q.y - RM[i].y) < 1e-6);
  }
  assert.equal(env.stats.liveBitmapCount, 0);

  // Record the ordering timeline in the test output (captured by run-tests).
  console.log('\n  --- H3 ordering timeline (seq order) ---');
  for (const line of env.timeline()) console.log(line);
  console.log('  --- end timeline: overlay-restored #' + restored.seq +
    ' < slow file-bytes-read #' + slowRead.seq + ' ---\n');
});

// ---- H4: re-select + re-mark + swap before late originals (REQUIRED) -------

await test('H4 originals arrive after successor re-selection: choices, marks and swap survive', async () => {
  const cRef = new TextEncoder().encode('CARD-COMMITTED-REF');
  const cTry = new TextEncoder().encode('CARD-COMMITTED-TRY');
  const pRef = new TextEncoder().encode('CARD-PENDING-REF-ORIGINAL');
  const pTry = new TextEncoder().encode('CARD-PENDING-TRY-ORIGINAL');
  const altRef = new TextEncoder().encode('SUCCESSOR-REPLACEMENT-REF');
  const altTry = new TextEncoder().encode('SUCCESSOR-REPLACEMENT-TRY');

  const CRM = [{ x: 40, y: 40 }, { x: 360, y: 260 }];
  const CTM = [{ x: 60, y: 50 }, { x: 340, y: 250 }];
  const PRM = [{ x: 50, y: 60 }, { x: 350, y: 240 }];
  const PTM = [{ x: 70, y: 40 }, { x: 330, y: 260 }];
  // Points chosen on the successor's DIFFERENT images (integer preview hits).
  const URM = [{ x: 100, y: 100 }, { x: 300, y: 200 }];
  const UTM = [{ x: 120, y: 90 }, { x: 280, y: 210 }];

  const card = cardWith({
    'committed:ref': { name: 'committed-ref.png', sha256: sha(cRef), marks: CRM },
    'committed:try': { name: 'committed-try.png', sha256: sha(cTry), marks: CTM },
    'pending:ref': { name: 'late-ref.png', sha256: sha(pRef), marks: PRM },
    'pending:try': { name: 'late-try.png', sha256: sha(pTry), marks: PTM },
  });
  const env = makeEnvironment();
  env.openCard(card);

  // Batch 1: only the already-swapped pair is available -> overlay restored.
  env.chooseBatch([
    byteFile('committed-ref.png', cRef),
    byteFile('committed-try.png', cTry),
  ]);
  await env.waitFor(() => env.overlay.committed, 3000, 'card committed restore');
  await env.settle();
  const cardOverlay = env.overlay.committed;
  assert.ok(env.overlay.handoverLog.some((r) => r.event === 'overlay-restored'));
  // Both columns explicitly report which pending image is still missing.
  assert.ok(env.nodeText(env.elements.get('handover-ref')).includes('late-ref.png') &&
    env.nodeText(env.elements.get('handover-ref')).includes('缺图'));
  assert.ok(env.nodeText(env.elements.get('handover-try')).includes('late-try.png') &&
    env.nodeText(env.elements.get('handover-try')).includes('缺图'));

  // Successor finds the pending originals missing, picks DIFFERENT images via
  // the column pickers and re-marks both columns by clicking the canvases.
  env.chooseFile('ref', byteFile('my-alt-ref.png', altRef));
  await env.settle();
  assert.equal(env.overlay.pending.ref.marks.length, 0, 'replacement starts with no card marks');
  env.clickMark('ref', URM);
  assert.ok(env.overlay.pending.ref.marks.length === 2);

  env.chooseFile('try', byteFile('my-alt-try.png', altTry));
  await env.settle();
  env.clickMark('try', UTM);

  for (let i = 0; i < 2; i += 1) {
    assert.ok(Math.abs(env.overlay.pending.ref.marks[i].x - URM[i].x) < 1e-6);
    assert.ok(Math.abs(env.overlay.pending.ref.marks[i].y - URM[i].y) < 1e-6);
    assert.ok(Math.abs(env.overlay.pending.try.marks[i].x - UTM[i].x) < 1e-6);
    assert.ok(Math.abs(env.overlay.pending.try.marks[i].y - UTM[i].y) < 1e-6);
  }

  // The successor submits their re-selected pair: a new overlay is committed.
  env.clickApply();
  await env.settle();
  assert.ok(env.statusKind().includes('ok'), 'successor swap succeeds: ' + env.statusText());
  const successorOverlay = env.overlay.committed;
  assert.notEqual(successorOverlay, cardOverlay, 'successor swap replaced the card-restored overlay');
  for (let i = 0; i < 2; i += 1) {
    assert.ok(Math.abs(successorOverlay.marks.ref[i].x - URM[i].x) < 1e-6);
    assert.ok(Math.abs(successorOverlay.marks.try[i].x - UTM[i].x) < 1e-6);
  }

  // Batch 2 (later): the long-awaited card originals finally arrive.
  env.chooseBatch([
    byteFile('late-ref.png', pRef),
    byteFile('late-try.png', pTry),
  ]);
  await env.waitEvent('late-original-kept', (r) => r.detail.slot === 'pending:ref', 3000);
  await env.waitEvent('late-original-kept', (r) => r.detail.slot === 'pending:try', 3000);
  await env.settle();

  // Re-selected images and their re-marked points are untouched.
  assert.equal(env.overlay.pending.ref.file.name, 'my-alt-ref.png');
  assert.equal(env.overlay.pending.try.file.name, 'my-alt-try.png');
  for (let i = 0; i < 2; i += 1) {
    assert.ok(Math.abs(env.overlay.pending.ref.marks[i].x - URM[i].x) < 1e-6);
    assert.ok(Math.abs(env.overlay.pending.ref.marks[i].y - URM[i].y) < 1e-6);
    assert.ok(Math.abs(env.overlay.pending.try.marks[i].x - UTM[i].x) < 1e-6);
    assert.ok(Math.abs(env.overlay.pending.try.marks[i].y - UTM[i].y) < 1e-6);
  }
  // The overlay the successor swapped in remains the live committed state.
  assert.equal(env.overlay.committed, successorOverlay, 'successor overlay not clobbered');
  assert.equal(env.rowBySlot('pending:ref').className, 'slot-row state-kept');
  assert.equal(env.rowBySlot('pending:try').className, 'slot-row state-kept');
  assert.ok(env.nodeText(env.rowBySlot('pending:ref')).includes('保留现用选择'));
  assert.equal(env.stats.liveBitmapCount, 0);
});

// ---- H5: late original fills ONLY still-missing slot + restores marks --------

await test('H5 late original restores only the still-missing column and its marks', async () => {
  const cRef = new TextEncoder().encode('H5-C-REF');
  const cTry = new TextEncoder().encode('H5-C-TRY');
  const pRef = new TextEncoder().encode('H5-P-REF');
  const pTry = new TextEncoder().encode('H5-P-TRY');
  const CRM = [{ x: 40, y: 40 }, { x: 360, y: 260 }];
  const CTM = [{ x: 60, y: 50 }, { x: 340, y: 250 }];
  const PRM = [{ x: 55, y: 65 }, { x: 345, y: 235 }];
  const PTM = [{ x: 65, y: 45 }, { x: 335, y: 255 }];
  const card = cardWith({
    'committed:ref': { name: 'c-ref.png', sha256: sha(cRef), marks: CRM },
    'committed:try': { name: 'c-try.png', sha256: sha(cTry), marks: CTM },
    'pending:ref': { name: 'p-ref.png', sha256: sha(pRef), marks: PRM },
    'pending:try': { name: 'p-try.png', sha256: sha(pTry), marks: PTM },
  });
  const env = makeEnvironment();
  env.openCard(card);

  // Batch 1: committed pair + pending TRY original (ref column still missing).
  env.chooseBatch([
    byteFile('c-ref.png', cRef),
    byteFile('c-try.png', cTry),
    byteFile('p-try.png', pTry),
  ]);
  await env.waitFor(() => env.overlay.committed, 3000, 'committed restore');
  await env.waitFor(() => env.overlay.pending.try && env.overlay.pending.try.marks.length === 2,
    3000, 'pending try marks restored');
  await env.settle();

  const restoredCardOverlay = env.overlay.committed;
  assert.equal(env.overlay.pending.try.file.name, 'p-try.png');
  for (let i = 0; i < 2; i += 1) {
    assert.ok(Math.abs(env.overlay.pending.try.marks[i].x - PTM[i].x) < 1e-9);
    assert.ok(Math.abs(env.overlay.pending.try.marks[i].y - PTM[i].y) < 1e-9);
  }
  assert.equal(env.overlay.pending.ref, null, 'ref column still empty before its original arrives');
  assert.ok(env.nodeText(env.elements.get('handover-ref')).includes('p-ref.png'));
  // Restoring pending columns must NOT auto-swap: the card committed overlay
  // stays on stage until the successor clicks 整对换上.
  assert.equal(env.overlay.committed, restoredCardOverlay);
  assert.ok(env.statusText().includes('接班卡图对叠图已恢复') ||
    env.overlay.handoverLog.some((r) => r.event === 'overlay-restored'));

  // Batch 2: the still-missing pending REF original arrives.
  env.chooseBatch([byteFile('p-ref.png', pRef)]);
  await env.waitFor(() => env.overlay.pending.ref && env.overlay.pending.ref.marks.length === 2,
    3000, 'pending ref marks restored late');
  await env.settle();
  for (let i = 0; i < 2; i += 1) {
    assert.ok(Math.abs(env.overlay.pending.ref.marks[i].x - PRM[i].x) < 1e-9);
    assert.ok(Math.abs(env.overlay.pending.ref.marks[i].y - PRM[i].y) < 1e-9);
  }
  assert.equal(env.overlay.committed, restoredCardOverlay, 'pending restore never auto-swaps');
  assert.equal(env.elements.get('apply').disabled, false, 'apply enabled once both columns ready');

  // The restored punctuation is directly usable: submit the pending pair.
  env.clickApply();
  await env.settle();
  assert.ok(env.statusKind().includes('ok'), 'swap with restored marks succeeds: ' + env.statusText());
  const next = env.overlay.committed;
  assert.notEqual(next, restoredCardOverlay);
  for (let i = 0; i < 2; i += 1) {
    assert.ok(Math.abs(next.marks.ref[i].x - PRM[i].x) < 1e-9);
    assert.ok(Math.abs(next.marks.try[i].x - PTM[i].x) < 1e-9);
  }
  const q0 = core.applySimilarity(next.transform, PTM[0]);
  assert.ok(Math.abs(q0.x - PRM[0].x) < 1e-6 && Math.abs(q0.y - PRM[0].y) < 1e-6);
});

// ---- H6: download button triggers a JSON download --------------------------

await test('H6 download button saves a card JSON via the browser download stub', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', fixtureFile('ref.png', 'ref.png'));
  env.chooseFile('try', fixtureFile('try.png', 'try.png'));
  await env.settle();
  env.setMarks('ref', REF_MARKS);
  env.setMarks('try', TRY_MARKS);
  env.clickApply();
  await env.settle();

  env.clickDownload();
  await env.waitFor(() => env.downloads.length === 1, 2000, 'anchor download clicked');
  const dl = env.downloads[0];
  assert.match(dl.download, /^stopmotion-handover-.*\.json$/);
  const parsed = JSON.parse(dl.blobText);
  assert.equal(parsed.format, core.CARD_FORMAT);
  assert.ok(parsed.entries['committed:ref'] && parsed.entries['committed:try']);
  assert.ok(env.statusText().includes('接班卡已生成'));
});

// ---- H7: malformed card surfaced as an error, page keeps working -----------

await test('H7 opening an invalid card reports a Chinese error and does not crash', async () => {
  const env = makeEnvironment();
  assert.throws(() => env.openCard('{not json'), /JSON/);
  assert.equal(env.elements.get('handover-panel').hidden, true, 'panel stays hidden on bad card');
  // The page is still fully usable afterwards.
  env.chooseFile('ref', byteFile('ok-ref.png', 'OK-REF-BYTES', { width: 400, height: 300 }));
  await env.settle();
  assert.ok(env.overlay.pending.ref, 'column preview still works after a bad card');
});

console.log(`\n${passed} handover integration tests passed`);
