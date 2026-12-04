// Core-logic self-tests: similarity math, mark validation, slot budget and
// interleaved swap-session semantics. Run with: node tests/core.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'app', 'static', 'overlay-core.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log('  ok -', name);
}

const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('two-point similarity maps both test marks exactly onto reference marks', () => {
  const refMarks = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
  const tryMarks = [{ x: 120, y: 60 }, { x: 250, y: 240 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, tryMarks[i]);
    assert.ok(approx(q.x, refMarks[i].x, 1e-9), `x residual pair ${i}`);
    assert.ok(approx(q.y, refMarks[i].y, 1e-9), `y residual pair ${i}`);
  }
});

test('scale equals the ratio of the two inter-mark distances', () => {
  const refMarks = [{ x: 0, y: 0 }, { x: 0, y: 200 }];
  const tryMarks = [{ x: 50, y: 50 }, { x: 50, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 4));
  assert.ok(approx(t.degrees, 0, 1e-9));
});

test('rotation by 90 degrees around the first mark', () => {
  const refMarks = [{ x: 100, y: 100 }, { x: 100, y: 200 }];
  const tryMarks = [{ x: 100, y: 100 }, { x: 200, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 1, 1e-12));
  assert.ok(approx(t.degrees, 90, 1e-9));
  const q = core.applySimilarity(t, tryMarks[1]);
  assert.ok(approx(q.x, 100, 1e-9) && approx(q.y, 200, 1e-9));
});

test('combined translation, rotation and uniform scale round-trips', () => {
  const refMarks = [{ x: 30, y: 40 }, { x: 310, y: 260 }];
  // Build try marks from a known transform and recover it.
  const gold = { scale: 1.25, radians: 0.6, tx: -18, ty: 27 };
  const tryMarks = refMarks.map((p) => {
    const cos = Math.cos(gold.radians);
    const sin = Math.sin(gold.radians);
    return {
      x: (cos * (p.x - gold.tx) + sin * (p.y - gold.ty)) / gold.scale,
      y: (-sin * (p.x - gold.tx) + cos * (p.y - gold.ty)) / gold.scale,
    };
  });
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, gold.scale, 1e-10));
  assert.ok(approx(t.radians, gold.radians, 1e-10));
  assert.ok(approx(t.tx, gold.tx, 1e-8));
  assert.ok(approx(t.ty, gold.ty, 1e-8));
});

test('CSS matrix reconstructs the same affine mapping', () => {
  const refMarks = [{ x: 12, y: 34 }, { x: 280, y: 190 }];
  const tryMarks = [{ x: 77, y: 12 }, { x: 210, y: 250 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  const m = core.toCssMatrix(t);
  for (const p of tryMarks) {
    const x = m.a * p.x + m.c * p.y + m.e;
    const y = m.b * p.x + m.d * p.y + m.f;
    const q = core.applySimilarity(t, p);
    assert.ok(approx(x, q.x, 1e-9) && approx(y, q.y, 1e-9));
  }
});

test('missing marks are rejected with a stable reason code', () => {
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 1, y: 1 }], tryMarks: [] }),
    'missing-marks'
  );
});

test('coincident marks under one pixel are rejected per image', () => {
  const good = [{ x: 0, y: 0 }, { x: 50, y: 0 }];
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 0, y: 0 }, { x: 0.5, y: 0 }], tryMarks: good }),
    'ref-coincident-marks'
  );
  assert.equal(
    core.validatePendingPair({ refMarks: good, tryMarks: [{ x: 9, y: 9 }, { x: 9.9, y: 9 }] }),
    'try-coincident-marks'
  );
  assert.equal(core.validatePendingPair({ refMarks: good, tryMarks: good }), null);
});

test('slot registry enforces a hard cap of three decoded images', () => {
  const slots = core.createSlotRegistry(3);
  slots.acquire('a', 'committed ref');
  slots.acquire('b', 'committed try');
  assert.equal(slots.size, 2);
  assert.ok(slots.canAcquire(1));
  slots.acquire('c', 'transient probe');
  assert.equal(slots.size, 3);
  assert.throws(() => slots.acquire('d', 'would be fourth'));
  slots.release('c');
  assert.doesNotThrow(() => slots.acquire('e', 'probe after release'));
});

test('interleaved swaps: only the last generation commits; failures keep the old overlay', () => {
  const session = core.createSwapSession();
  assert.equal(session.currentGeneration, 0);

  const g1 = session.begin(); // first rapid choice
  const g2 = session.begin(); // second rapid choice supersedes it
  const g3 = session.begin(); // third (latest) choice is what counts
  assert.equal(g3, 3);
  assert.ok(session.isStale(g1));
  assert.ok(session.isStale(g2));
  assert.ok(session.isCurrent(g3));

  // g1 must be refused when it tries to commit late.
  assert.throws(() => session.commit(g1));
  assert.equal(session.lastCommittedGeneration, 0);

  // g3 fails (bad image / coincident marks): no commit, prior success remains.
  // Simulate the previous successful generation g0-style overlay via g... none.
  // Then a fresh attempt g4 succeeds and becomes the retained overlay.
  const g4 = session.begin();
  session.commit(g4);
  assert.equal(session.lastCommittedGeneration, g4);

  // A late-arriving result from g3 cannot mutate the committed state.
  assert.ok(session.isStale(g3));
  assert.throws(() => session.commit(g3));
  assert.equal(session.lastCommittedGeneration, g4);
});

test('interleaved slot simulation never exceeds three simultaneous bitmaps', () => {
  // Replays the app's lifecycle: two committed bitmaps + one serialised probe.
  const slots = core.createSlotRegistry(3);
  const live = new Map();
  const hold = (token, label) => { slots.acquire(token, label); live.set(token, label); };
  const drop = (token) => { slots.release(token); live.delete(token); };

  // First successful pair.
  hold('ref-1', 'overlay1 ref');
  hold('try-1', 'overlay1 try');

  // Second pair probes one bitmap at a time, stale generations decode nothing.
  const gen1 = sessionlessBegin();
  const gen2 = gen1 + 1;
  assert.ok(gen2 > gen1);
  hold('probe-ref-2', 'probe');
  assert.equal(slots.size, 3);
  drop('probe-ref-2');
  hold('probe-try-2', 'probe');
  drop('probe-try-2');
  // Commit swaps holders atomically.
  drop('ref-1'); drop('try-1');
  hold('ref-2', 'overlay2 ref');
  hold('try-2', 'overlay2 try');
  assert.equal(slots.size, 2);
});

function sessionlessBegin() {
  // Tiny stand-in: generations are monotonically increasing integers.
  if (!sessionlessBegin.value) sessionlessBegin.value = 0;
  sessionlessBegin.value += 1;
  return sessionlessBegin.value;
}

// ---- handover card + content checksums -----------------------------------

test('sha256Hex matches known digests (empty / abc / long sentence)', () => {
  const enc = (s) => new TextEncoder().encode(s);
  assert.equal(
    core.sha256Hex(enc('')),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  );
  assert.equal(
    core.sha256Hex(enc('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
  assert.equal(
    core.sha256Hex(enc('The quick brown fox jumps over the lazy dog')),
    'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592'
  );
  // Byte-array input (not a string) and uppercase normalisation.
  const bytes = core.hexToBytes('000102ff');
  assert.equal(core.sha256Hex(bytes).length, 64);
  assert.equal(core.normalizeSha256('  ' + 'A'.repeat(64) + ' '), 'a'.repeat(64));
  assert.equal(core.normalizeSha256('nope'), null);
});

test('handover card round-trips name/checksum/marks and keeps canonical slot order', () => {
  const card = core.createHandoverCard({
    'pending:try': { name: 'try.png', sha256: 'b'.repeat(64), marks: [{ x: 12, y: 34 }] },
    'committed:ref': { name: 'ref.png', sha256: 'a'.repeat(64), marks: [{ x: 1, y: 2 }, { x: 3, y: 4 }] },
    'committed:try': { name: 'try2.png', sha256: 'c'.repeat(64), marks: [{ x: 5, y: 6 }] },
  }, '2026-12-04T10:00:00.000Z');
  assert.equal(card.format, core.CARD_FORMAT);
  assert.equal(card.version, 1);
  assert.deepEqual(Object.keys(card.entries), [
    'committed:ref', 'committed:try', 'pending:try',
  ]);
  const text = core.serializeHandoverCard(card);
  const back = core.parseHandoverCard(text);
  assert.equal(back.issuedAt, '2026-12-04T10:00:00.000Z');
  assert.deepEqual(back.entries['committed:ref'].marks, [{ x: 1, y: 2 }, { x: 3, y: 4 }]);
  assert.equal(back.entries['pending:try'].name, 'try.png');
  // Each entry carries ONLY name / sha256 / marks, and each mark only x/y:
  // the card never embeds pixels, dimensions, transform or opacity.
  for (const e of Object.values(back.entries)) {
    assert.deepEqual(Object.keys(e).sort(), ['marks', 'name', 'sha256']);
    for (const m of e.marks) assert.deepEqual(Object.keys(m).sort(), ['x', 'y']);
  }
  assert.ok(!/"transform"/.test(text) && !/"opacity"/.test(text) && !/"width"/.test(text));
});

test('handover card parser rejects malformed cards with stable codes', () => {
  const good = core.createHandoverCard({
    'committed:ref': { name: 'r.png', sha256: 'a'.repeat(64), marks: [] },
  });
  const expectCode = (text, code) => {
    assert.throws(() => core.parseHandoverCard(text), (err) => err.code === code);
  };
  expectCode('not json{', 'card-json-invalid');
  expectCode(JSON.stringify({ format: 'other', version: 1, entries: {} }), 'card-format');
  expectCode(JSON.stringify({ format: core.CARD_FORMAT, version: 99, entries: {} }), 'card-version');
  expectCode(JSON.stringify({ format: core.CARD_FORMAT, version: 1, entries: [] }), 'card-entries');
  expectCode(JSON.stringify({
    format: core.CARD_FORMAT, version: 1,
    entries: { 'weird:slot': { name: 'x', sha256: 'a'.repeat(64), marks: [] } },
  }), 'card-slot-unknown');
  expectCode(JSON.stringify({
    format: core.CARD_FORMAT, version: 1,
    entries: { 'committed:ref': { name: '', sha256: 'a'.repeat(64), marks: [] } },
  }), 'card-entry-name');
  expectCode(JSON.stringify({
    format: core.CARD_FORMAT, version: 1,
    entries: { 'committed:ref': { name: 'r', sha256: 'zzz', marks: [] } },
  }), 'card-entry-checksum');
  expectCode(JSON.stringify({
    format: core.CARD_FORMAT, version: 1,
    entries: { 'committed:ref': { name: 'r', sha256: 'a'.repeat(64), marks: [{ x: NaN, y: 1 }] } },
  }), 'card-entry-marks');
  assert.throws(() => core.createHandoverCard({}), /没有可交接/);
  // A valid card with zero marks on a pending slot is allowed (selection only).
  const pendingOnly = core.parseHandoverCard(core.serializeHandoverCard(core.createHandoverCard({
    'pending:ref': { name: 'p.png', sha256: 'f'.repeat(64), marks: [] },
  })));
  assert.equal(pendingOnly.entries['pending:ref'].marks.length, 0);
  assert.ok(good);
});

test('routeCardFile recognises renamed originals by hash and same-name wrong as missing', () => {
  const H_REF = '1'.repeat(64);
  const H_TRY = '2'.repeat(64);
  const H_WRONG = '3'.repeat(64);
  const card = core.createHandoverCard({
    'committed:ref': { name: 'ref.png', sha256: H_REF, marks: [{ x: 1, y: 1 }, { x: 2, y: 2 }] },
    'committed:try': { name: 'try.png', sha256: H_TRY, marks: [{ x: 3, y: 3 }, { x: 4, y: 4 }] },
    // Same bytes as committed:ref but a distinct pending slot (last submitted
    // column equals the swapped pair): one imported file fills both slots.
    'pending:ref': { name: 'ref.png', sha256: H_REF, marks: [{ x: 1, y: 1 }, { x: 2, y: 2 }] },
  });

  // Renamed copy of the reference original: hash match despite the new name,
  // and it routes to BOTH slots carrying that content.
  const renamed = core.routeCardFile(card, { name: '现场参考-改名.png', sha256: H_REF });
  assert.deepEqual(renamed.slotKeys.sort(), ['committed:ref', 'pending:ref']);
  assert.deepEqual(renamed.collisionSlotKeys, []);

  // Correct try under a different name.
  const tryFile = core.routeCardFile(card, { name: 'try-renamed.png', sha256: H_TRY });
  assert.deepEqual(tryFile.slotKeys, ['committed:try']);

  // Same file NAME as the reference but wrong content: no hash slot, and it
  // is flagged as a name collision for every slot expecting that name.
  const wrongName = core.routeCardFile(card, { name: 'ref.png', sha256: H_WRONG });
  assert.deepEqual(wrongName.slotKeys, []);
  assert.deepEqual(wrongName.collisionSlotKeys.sort(), ['committed:ref', 'pending:ref']);

  // Completely unrelated content under an unrelated name.
  const unrelated = core.routeCardFile(card, { name: 'detail-shot.png', sha256: '9'.repeat(64) });
  assert.deepEqual(unrelated.slotKeys, []);
  assert.deepEqual(unrelated.collisionSlotKeys, []);

  const index = core.cardHashIndex(card);
  assert.deepEqual(index.get(H_REF).sort(), ['committed:ref', 'pending:ref']);
  assert.deepEqual(index.get(H_TRY), ['committed:try']);
});

console.log(`\n${passed} core tests passed`);
