// overlay-core.js
// DOM-free core logic for the stop-motion overlay page.
// Runs unchanged in the browser (plain script) and under Node (ESM tests).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.OverlayCore = api;
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // A point is always expressed in full-resolution image pixels: {x, y}.

  function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  // Two marks on the same image must not coincide.  Coincidence is judged in
  // full-pixel units; anything strictly below one pixel is unusable because the
  // scale/rotation would be numerically unstable.
  function marksCoincident(points, epsilonPx) {
    if (!Array.isArray(points) || points.length !== 2) return true;
    const [a, b] = points;
    if (!a || !b) return true;
    return distance(a, b) < (epsilonPx == null ? 1 : epsilonPx);
  }

  // Validate a full pending pair.  Returns null when everything is usable,
  // otherwise a stable machine-readable reason code:
  //   missing-marks        one of the four marks is absent
  //   ref-coincident-marks reference marks sit on the same pixel
  //   try-coincident-marks test-shot marks sit on the same pixel
  function validatePendingPair(pending, epsilonPx) {
    if (!pending) return 'missing-marks';
    const ref = pending.refMarks || [];
    const tryMarks = pending.tryMarks || [];
    if (ref.length !== 2 || tryMarks.length !== 2) return 'missing-marks';
    if (ref.some((p) => !p) || tryMarks.some((p) => !p)) return 'missing-marks';
    if (marksCoincident(ref, epsilonPx)) return 'ref-coincident-marks';
    if (marksCoincident(tryMarks, epsilonPx)) return 'try-coincident-marks';
    return null;
  }

  // Two-point similarity transform (translation + rotation + uniform scale):
  // maps the two test-shot points onto the two reference points in order.
  // Returns { scale, radians, degrees, tx, ty } such that
  //   transformed(p) = R(rad) * (scale * p) + (tx, ty)
  // and transformed(tryMarks[i]) == refMarks[i].
  function computeSimilarity(refMarks, tryMarks) {
    const err = validatePendingPair({ refMarks, tryMarks });
    if (err) throw new Error('invalid mark pair: ' + err);

    const r1 = refMarks[0];
    const r2 = refMarks[1];
    const t1 = tryMarks[0];
    const t2 = tryMarks[1];

    const refLen = distance(r1, r2);
    const tryLen = distance(t1, t2);
    const scale = refLen / tryLen;

    const refAngle = Math.atan2(r2.y - r1.y, r2.x - r1.x);
    const tryAngle = Math.atan2(t2.y - t1.y, t2.x - t1.x);
    let radians = refAngle - tryAngle;
    // Normalise to (-pi, pi].
    while (radians <= -Math.PI) radians += 2 * Math.PI;
    while (radians > Math.PI) radians -= 2 * Math.PI;

    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    // t1 must land on r1 after scaling + rotation + translation.
    const tx = r1.x - scale * (cos * t1.x - sin * t1.y);
    const ty = r1.y - scale * (sin * t1.x + cos * t1.y);

    return {
      scale,
      radians,
      degrees: (radians * 180) / Math.PI,
      tx,
      ty,
    };
  }

  function applySimilarity(t, p) {
    const cos = Math.cos(t.radians);
    const sin = Math.sin(t.radians);
    return {
      x: t.scale * (cos * p.x - sin * p.y) + t.tx,
      y: t.scale * (sin * p.x + cos * p.y) + t.ty,
    };
  }

  // CSS matrix() is column-major: matrix(a, b, c, d, e, f)
  // corresponds to [[a c e],[b d f],[0 0 1]].
  function toCssMatrix(t) {
    const a = t.scale * Math.cos(t.radians);
    const b = t.scale * Math.sin(t.radians);
    const c = -b;
    const d = a;
    return { a, b, c, d, e: t.tx, f: t.ty };
  }

  // SwapSession is a generation counter.  Every attempt to swap in a new
  // pair starts a generation; only the latest generation is allowed to commit.
  // Earlier attempts become stale and must leave the previously committed
  // overlay untouched (the caller is responsible for discarding their work).
  function createSwapSession() {
    let generation = 0;
    let committedGeneration = 0;
    return {
      begin() {
        generation += 1;
        return generation;
      },
      isStale(gen) {
        return gen !== generation;
      },
      isCurrent(gen) {
        return gen === generation;
      },
      commit(gen) {
        if (gen !== generation) {
          throw new Error('stale generation cannot commit');
        }
        committedGeneration = gen;
      },
      get currentGeneration() {
        return generation;
      },
      get lastCommittedGeneration() {
        return committedGeneration;
      },
    };
  }

  // Decoded-image budget.  The web page may hold at most `limit` (default 3)
  // full-size decoded images at once, including any image about to be shown.
  // Holds are reference counted: the two committed overlay images keep a hold
  // each, and a short-lived validation decode takes a temporary hold.
  function createSlotRegistry(limit) {
    const max = limit == null ? 3 : limit;
    const holds = new Map(); // token -> description
    return {
      get limit() {
        return max;
      },
      get size() {
        return holds.size;
      },
      canAcquire(count) {
        return holds.size + (count || 1) <= max;
      },
      acquire(token, description) {
        if (token == null) throw new Error('acquire requires a token');
        if (holds.has(token)) return;
        if (!this.canAcquire(1)) {
          throw new Error(
            'decoded-image budget exceeded: ' + holds.size + '/' + max
          );
        }
        holds.set(token, description || 'image');
      },
      release(token) {
        holds.delete(token);
      },
      descriptions() {
        return Array.from(holds.values());
      },
    };
  }

  // Human-readable Chinese reason text used by the UI.
  const REASON_TEXT_ZH = {
    'missing-marks': '标记不完整：每张图都需要按相同顺序标两个布景点',
    'ref-coincident-marks': '参考帧的两个标记重合，无法确定旋转与缩放',
    'try-coincident-marks': '试拍帧的两个标记重合，无法确定旋转与缩放',
    'bad-ref-image': '参考帧图片无效：不是可用的 PNG 或已损坏',
    'bad-try-image': '试拍帧图片无效：不是可用的 PNG 或已损坏',
    'rejected-stale': '已被后续选择取代：只认最后一次选择',
    'server-error': '服务端校验失败，请稍后重试',
  };

  // =======================================================================
  // 接班卡（shift handover card）
  //
  // The card is the only artifact handed between shifts. Per image slot it
  // stores EXACTLY three things: the original file name, the SHA-256 content
  // checksum of the file bytes, and the mark coordinates in that original
  // image's full-resolution pixel space. No pixels, no dimensions, no transform
  // and no UI state are embedded: the successor re-imports PNGs in batches and
  // identity is decided by content checksum, never by file name.
  // =======================================================================

  const CARD_FORMAT = 'stopmotion-overlay-handover-card';
  const CARD_VERSION = 1;

  // Canonical slot order. `scope` says whether the entry belongs to the pair
  // already swapped onto the stage (committed) or to one of the two not-yet
  // submitted picker columns (pending). `role` maps to the ref/try panels.
  const CARD_SLOTS = [
    { key: 'committed:ref', scope: 'committed', role: 'ref', labelZh: '已换上的图对 · 参考帧' },
    { key: 'committed:try', scope: 'committed', role: 'try', labelZh: '已换上的图对 · 试拍帧' },
    { key: 'pending:ref', scope: 'pending', role: 'ref', labelZh: '待提交选片栏 · 参考帧' },
    { key: 'pending:try', scope: 'pending', role: 'try', labelZh: '待提交选片栏 · 试拍帧' },
  ];
  const CARD_SLOT_KEYS = CARD_SLOTS.map((s) => s.key);
  const CARD_SLOT_META = Object.fromEntries(CARD_SLOTS.map((s) => [s.key, s]));

  class HandoverCardError extends Error {
    constructor(code, message) {
      super(message || code);
      this.name = 'HandoverCardError';
      this.code = code;
    }
  }

  const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

  function normalizeSha256(value) {
    if (typeof value !== 'string') return null;
    const hex = value.trim().toLowerCase();
    return SHA256_HEX_RE.test(hex) ? hex : null;
  }

  function cloneMarks(marks) {
    return (Array.isArray(marks) ? marks : []).map((p) => ({ x: Number(p.x), y: Number(p.y) }));
  }

  // Validate one card entry's three allowed payload fields. Returns the
  // normalized entry or throws HandoverCardError.
  function normalizeCardEntry(key, raw) {
    if (!raw || typeof raw !== 'object') {
      throw new HandoverCardError('card-entry-shape', '接班卡中 ' + key + ' 的条目结构无效');
    }
    const name = typeof raw.name === 'string' ? raw.name : '';
    if (!name) {
      throw new HandoverCardError('card-entry-name', '接班卡中 ' + key + ' 缺少原文件名');
    }
    const sha256 = normalizeSha256(raw.sha256);
    if (!sha256) {
      throw new HandoverCardError(
        'card-entry-checksum',
        '接班卡中 ' + key + ' 的内容校验值不是合法的 SHA-256（64 位十六进制）'
      );
    }
    if (!Array.isArray(raw.marks) || raw.marks.length > 2) {
      throw new HandoverCardError('card-entry-marks', '接班卡中 ' + key + ' 的标点坐标无效（每张图最多两个点）');
    }
    const marks = raw.marks.map((p, i) => {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
        throw new HandoverCardError('card-entry-marks', '接班卡中 ' + key + ' 第 ' + (i + 1) + ' 个标点坐标不是有限数值');
      }
      return { x: p.x, y: p.y };
    });
    return { name, sha256, marks };
  }

  // Build a card object from `entries` shaped { [slotKey]: {name, sha256,
  // marks} }. Entries are emitted in canonical slot order; missing slots are
  // simply omitted.
  function createHandoverCard(entries, issuedAt) {
    const out = {};
    for (const key of CARD_SLOT_KEYS) {
      if (!entries || !Object.prototype.hasOwnProperty.call(entries, key)) continue;
      out[key] = normalizeCardEntry(key, entries[key]);
    }
    if (Object.keys(out).length === 0) {
      throw new HandoverCardError('card-empty', '没有可交接的图片：请先选片或成功换上一对图');
    }
    return {
      format: CARD_FORMAT,
      version: CARD_VERSION,
      issuedAt: typeof issuedAt === 'string' && issuedAt ? issuedAt : new Date().toISOString(),
      entries: out,
    };
  }

  function serializeHandoverCard(card) {
    return JSON.stringify(card, null, 2) + '\n';
  }

  // Parse and strictly validate a card's JSON text. Throws HandoverCardError
  // with a Chinese, user-facing message on any problem.
  function parseHandoverCard(text) {
    let obj;
    try {
      obj = JSON.parse(typeof text === 'string' ? text : String(text));
    } catch (_err) {
      throw new HandoverCardError('card-json-invalid', '接班卡不是合法的 JSON 文件，可能已损坏或被改写');
    }
    if (!obj || typeof obj !== 'object') {
      throw new HandoverCardError('card-json-invalid', '接班卡内容为空');
    }
    if (obj.format !== CARD_FORMAT) {
      throw new HandoverCardError('card-format', '这不是本叠图页导出的接班卡（标识不匹配）');
    }
    if (obj.version !== CARD_VERSION) {
      throw new HandoverCardError(
        'card-version',
        '不支持的接班卡版本：' + String(obj.version) + '（本页支持版本 ' + CARD_VERSION + '）'
      );
    }
    if (!obj.entries || typeof obj.entries !== 'object' || Array.isArray(obj.entries)) {
      throw new HandoverCardError('card-entries', '接班卡缺少 entries 条目');
    }
    const entries = {};
    for (const key of Object.keys(obj.entries)) {
      if (!CARD_SLOT_KEYS.includes(key)) {
        throw new HandoverCardError('card-slot-unknown', '接班卡包含未知的交接位置：' + key);
      }
      entries[key] = normalizeCardEntry(key, obj.entries[key]);
    }
    if (Object.keys(entries).length === 0) {
      throw new HandoverCardError('card-empty', '接班卡中没有任何图片条目');
    }
    return {
      format: CARD_FORMAT,
      version: CARD_VERSION,
      issuedAt: typeof obj.issuedAt === 'string' ? obj.issuedAt : null,
      entries,
    };
  }

  // Route one imported file (already hashed) against a card.
  //   slotKeys          : every card slot whose checksum equals the file's
  //                       content hash (a renamed original lands here; the
  //                       same bytes may legitimately fill both the committed
  //                       and the pending slot for one role).
  //   collisionSlotKeys : slots whose ORIGINAL FILE NAME equals this file's
  //                       name but whose content checksum differs — the
  //                       "same name, wrong image" case, which must still be
  //                       treated as missing.
  function routeCardFile(card, fileInfo) {
    const name = fileInfo && typeof fileInfo.name === 'string' ? fileInfo.name : '';
    const sha256 = normalizeSha256(fileInfo && fileInfo.sha256);
    const slotKeys = [];
    const collisionSlotKeys = [];
    for (const key of CARD_SLOT_KEYS) {
      const entry = card.entries[key];
      if (!entry) continue;
      if (sha256 && entry.sha256 === sha256) {
        slotKeys.push(key);
      } else if (name && entry.name === name) {
        collisionSlotKeys.push(key);
      }
    }
    return { slotKeys, collisionSlotKeys };
  }

  // Map sha256 -> all slot keys carrying that content (convenience for the
  // ingestion planner).
  function cardHashIndex(card) {
    const index = new Map();
    for (const key of CARD_SLOT_KEYS) {
      const entry = card.entries[key];
      if (!entry) continue;
      const list = index.get(entry.sha256);
      if (list) list.push(key);
      else index.set(entry.sha256, [key]);
    }
    return index;
  }

  // ---- Pure synchronous SHA-256 (fallback / tests) -----------------------
  // The browser prefers Web Crypto (crypto.subtle.digest); this implementation
  // keeps card checksums available in the Node VM test harness and in any
  // non-secure context where subtle is unavailable. Input is a Uint8Array (or
  // array-like of bytes); output is lowercase hex.
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function sha256Rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
  }

  function sha256Hex(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const byteLength = bytes.length;
    // Padding: 0x80 then zeros, then 64-bit big-endian bit length.
    const paddedLength = Math.ceil((byteLength + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLength);
    buf.set(bytes);
    buf[byteLength] = 0x80;
    const view = new DataView(buf.buffer);
    const bitLength = byteLength * 8;
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
    view.setUint32(paddedLength - 4, bitLength >>> 0);

    const h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const w = new Uint32Array(64);

    for (let off = 0; off < paddedLength; off += 64) {
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4);
      for (let i = 16; i < 64; i += 1) {
        const x = w[i - 15];
        const y = w[i - 2];
        const s0 = sha256Rotr(x, 7) ^ sha256Rotr(x, 18) ^ (x >>> 3);
        const s1 = sha256Rotr(y, 17) ^ sha256Rotr(y, 19) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h[0], b = h[1], c = h[2], d = h[3];
      let e = h[4], f = h[5], g = h[6], hh = h[7];
      for (let i = 0; i < 64; i += 1) {
        const s1 = sha256Rotr(e, 6) ^ sha256Rotr(e, 11) ^ sha256Rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const s0 = sha256Rotr(a, 2) ^ sha256Rotr(a, 13) ^ sha256Rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (s0 + maj) >>> 0;
        hh = g;
        g = f;
        f = e;
        e = (d + t1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (t1 + t2) >>> 0;
      }
      h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
      h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
      h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
      h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    return Array.from(h, (x) => x.toString(16).padStart(8, '0')).join('');
  }

  function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function bytesToHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  return {
    distance,
    marksCoincident,
    validatePendingPair,
    computeSimilarity,
    applySimilarity,
    toCssMatrix,
    createSwapSession,
    createSlotRegistry,
    REASON_TEXT_ZH,
    // handover cards
    CARD_FORMAT,
    CARD_VERSION,
    CARD_SLOTS,
    CARD_SLOT_KEYS,
    CARD_SLOT_META,
    HandoverCardError,
    createHandoverCard,
    serializeHandoverCard,
    parseHandoverCard,
    routeCardFile,
    cardHashIndex,
    normalizeSha256,
    sha256Hex,
    hexToBytes,
    bytesToHex,
  };
});
