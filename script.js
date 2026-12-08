/* ------------------------------------------------------------------
   Carnation — ASCII bloom
   Renders the two ANS carnations (data.js) on a canvas, one glyph at a
   time.

   Bloom sequence
     1. the stem grows up from the ground, leaves unfurl out of it
     2. a green-sheathed bud swells at the tip of the stem
     3. the sheath splits and falls away, the petals open from the
        inside out (inner petals first, outer petals last)
   Afterwards the flower sways, breathes, and reacts to the cursor.
   Click = a gust of wind: the plant bends, petals flutter, and a few
   petals are shaken loose, drift to the ground and grow back.
------------------------------------------------------------------- */
(() => {
  'use strict';

  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');
  const hint = document.getElementById('hint');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- helpers ---------- */
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = t => t * t * (3 - 2 * t);
  const easeOutCubic = t => 1 - Math.pow(1 - t, 3);
  const easeOutBack = t => { const c1 = 1.15, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); };
  const hash = (x, y) => { const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return h - Math.floor(h); };

  /* ---------- timeline (units, not seconds) ---------- */
  const SECONDS_PER_UNIT = 2.5;
  const CLOSE_SPEED = 2.4;
  const STEM_DUR = 0.20, LEAF_DUR = 0.26, OPEN_DUR = 0.42;
  const BUD_SX = 0.10, BUD_SY = 0.22;           // size of a closed bud relative to its open head
  const HEAD_STAGGER = 0.075;                    // delay between one head starting and the next

  const K_STEM = 0, K_LEAF = 1, K_PETAL = 2;     // also the draw order

  /* Per-flower setup. The art is a bouquet: every head grows on its own stem.
     heads = rough centres of the separate blooms, root = where the stems start at the bottom,
     pad = empty rows added under the art so the stems have room to grow. */
  const CONFIG = [
    { pad: 14, root: 79, heads: [[57, 18], [111, 21], [138, 38], [31, 43], [88, 45]] },
    { pad: 4,  root: 64, heads: [[32, 11], [76, 15], [47, 27], [27, 36]] },
    { pad: 10, root: 49, heads: [[27, 23], [58, 13], [71, 30]], palette: 'white', leafBoost: 1.65 },
    // hydrangea: one big mophead made of many florets; leaves are big and sit far from the stem
    { pad: 9,  root: 55, heads: [[55, 19]], palette: 'hydrangea', leafBoost: 1.2, leafPale: [112, 170, 100],
      leafReach: 32, leafMinY: 28, leafDur: 0.34, leafUnfold: true, stemW: 3,
      florets: true, floretW: 8, floretH: 4.4, growFrom: [55, 31] },
  ];

  /* colour moods: how a bud looks, the warm flash while petals open, hover highlight, glow, dust */
  const PALETTES = {
    rose: { rose: true,  bud: [96, 26, 58],    flash: [255, 160, 195], hover: [255, 205, 222], glow: [210, 50, 100], glow2: [140, 25, 70], dust: ['255,215,170', '255,150,190'] },
    hydrangea: { rose: false, bud: [150, 196, 124], flash: [222, 224, 255], hover: [215, 230, 255], glow: [90, 130, 230], glow2: [50, 70, 160], dust: ['190,210,255', '226,204,255'] },
    white: { rose: false, bud: [118, 150, 108], flash: [255, 255, 246], hover: [255, 252, 242], glow: [170, 175, 215], glow2: [95, 100, 150], dust: ['235,238,255', '255,246,226'] },
  };

  /* ---------- tiny binary heap for the stem router ---------- */
  function Heap() {
    const a = [];
    return {
      get size() { return a.length; },
      push(d, i) {
        a.push([d, i]); let k = a.length - 1;
        while (k > 0) { const p = (k - 1) >> 1; if (a[p][0] <= a[k][0]) break; [a[p], a[k]] = [a[k], a[p]]; k = p; }
      },
      pop() {
        const top = a[0], last = a.pop();
        if (a.length) {
          a[0] = last; let k = 0;
          for (;;) {
            const l = 2 * k + 1, r = l + 1; let m = k;
            if (l < a.length && a[l][0] < a[m][0]) m = l;
            if (r < a.length && a[r][0] < a[m][0]) m = r;
            if (m === k) break; [a[m], a[k]] = [a[k], a[m]]; k = m;
          }
        }
        return top;
      },
    };
  }

  /* ---------- scene building ---------- */
  function buildScene(src, idx) {
    const cfg = CONFIG[idx];
    const pal = PALETTES[cfg.palette || 'rose'];
    const W = src.w, H = src.h, TH = H + cfg.pad;

    // pass 1 — read raw cells
    const grid = Array.from({ length: H }, () => new Array(W).fill(null));
    const raw = [];
    for (let y = 0; y < H; y++) {
      const chars = src.chars[y], cols = src.cols[y];
      for (let x = 0; x < W; x++) {
        const ch = chars[x];
        if (ch === ' ') continue;
        const r = parseInt(cols.substr(x * 6, 2), 16);
        const g = parseInt(cols.substr(x * 6 + 2, 2), 16);
        const b = parseInt(cols.substr(x * 6 + 4, 2), 16);
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        if (mx < 26) continue;
        const type = (g > r + 5 && g > b + 5) ? 'G' : (r > g + 12 ? 'P' : 'N');
        const cell = { x, y, ch, r, g, b, mx, mn, type, kind: K_PETAL, cand: false };
        grid[y][x] = cell; raw.push(cell);
      }
    }
    const countAround = (cx, cy, rad, type) => {
      let n = 0;
      for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
        if (!dx && !dy) continue;
        const o = grid[cy + dy] && grid[cy + dy][cx + dx];
        if (o && o.type === type) n++;
      }
      return n;
    };
    // pass 2 — green-ish cells that are not buried in a head are leaf / stem candidates
    for (const c of raw) {
      const nG = countAround(c.x, c.y, 2, 'G'), nP = countAround(c.x, c.y, 2, 'P');
      if (c.type === 'G') c.cand = nP < 10;
      else c.cand = c.type === 'N' && nG > nP && nG >= 3;
    }

    // pass 3 — split the head cells into separate blooms (a few k-means rounds from the seeds)
    const px = c => c.x * 0.6;
    let centers = cfg.heads.map(h => [h[0] * 0.6, h[1]]);
    const headCells = raw.filter(c => !c.cand);
    const nearestHead = (x, y) => {
      let b = 0, bd = 1e12;
      for (let k = 0; k < centers.length; k++) { const d = (centers[k][0] - x) ** 2 + (centers[k][1] - y) ** 2; if (d < bd) { bd = d; b = k; } }
      return b;
    };
    for (let it = 0; it < 4; it++) {
      const acc = centers.map(() => [0, 0, 0]);
      for (const c of headCells) { const k = nearestHead(px(c), c.y); acc[k][0] += px(c); acc[k][1] += c.y; acc[k][2]++; }
      centers = centers.map((ce, k) => acc[k][2] ? [acc[k][0] / acc[k][2], acc[k][1] / acc[k][2]] : ce);
    }
    const heads = centers.map((ce, k) => ({ k, hx: ce[0] / 0.6, hy: ce[1], maxVx: 1, maxVy: 1, maxD: 1, n: 0 }));
    for (const c of headCells) {
      c.head = nearestHead(px(c), c.y);
      const h = heads[c.head];
      h.n++; h.maxVx = Math.max(h.maxVx, Math.abs(c.x - h.hx)); h.maxVy = Math.max(h.maxVy, Math.abs(c.y - h.hy));
      h.maxD = Math.max(h.maxD, Math.hypot((c.x - h.hx) * 0.6, c.y - h.hy));
    }
    for (const h of heads) {
      h.budRy = BUD_SY * h.maxVy + 1.2;
      h.endX = Math.round(h.hx); h.endY = Math.round(h.hy + h.budRy * 0.5);
    }

    // pass 4 — route one stem to every head with a shortest-path tree grown from the root;
    //          stems like to follow the art's own green strokes
    const cost = new Float32Array(W * TH).fill(1);
    for (const c of raw) cost[c.y * W + c.x] = c.cand ? 0.3 : 1.6;
    for (let y = H; y < TH; y++) for (let x = 0; x < W; x++) if (Math.abs(x - cfg.root) > 1) cost[y * W + x] = 60;   // keep the trunk upright below the art
    const dist = new Float64Array(W * TH).fill(1e9), par = new Int32Array(W * TH).fill(-1);
    const rootIdx = (TH - 1) * W + Math.round(cfg.root);
    {
      const hp = Heap(); dist[rootIdx] = 0; hp.push(0, rootIdx);
      const moves = [[0, -1, 1.0], [1, -1, 1.25], [-1, -1, 1.25], [1, 0, 2.6], [-1, 0, 2.6], [0, 1, 3.0], [1, 1, 3.2], [-1, 1, 3.2]];
      while (hp.size) {
        const [d, i] = hp.pop();
        if (d > dist[i]) continue;
        const x = i % W, y = (i / W) | 0;
        for (const [dx, dy, f] of moves) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= W || ny < 0 || ny >= TH) continue;
          const j = ny * W + nx, nd = d + f * cost[j];
          if (nd < dist[j]) { dist[j] = nd; par[j] = i; hp.push(nd, j); }
        }
      }
    }
    // order of blooming: the head closest to the roots goes first
    const order = heads.slice().sort((a, b) => Math.hypot((a.hx - cfg.root) * 0.6, TH - a.hy) - Math.hypot((b.hx - cfg.root) * 0.6, TH - b.hy));
    order.forEach((h, rank) => { h.t0 = rank * HEAD_STAGGER; });

    const stemInfo = new Map();                // cell idx → { usage, delay, dx }
    const pathPts = [];                        // for anchoring leaves: { x, y, delay }
    for (const h of heads) {
      let i = h.endY * W + h.endX;
      const chain = [];
      let guard = 0;
      while (i !== -1 && guard++ < 5000) { chain.push(i); i = par[i]; }
      chain.reverse();                         // root → head
      h.path = chain;
      // smooth the jagged router output into a flowing line, then rasterise it back to cells
      let pts = chain.map(id => [id % W, (id / W) | 0]);
      for (let pass = 0; pass < 3; pass++) {
        const cp = pts.map(p => p.slice());
        for (let q = 1; q < pts.length - 1; q++) {
          let sx = 0, sy = 0, m = 0;
          for (let j = -4; j <= 4; j++) { const o = cp[q + j]; if (o) { sx += o[0]; sy += o[1]; m++; } }
          pts[q] = [sx / m, sy / m];
        }
      }
      const cellsAlong = [];
      for (let q = 0; q < pts.length - 1; q++) {
        const [x0, y0] = pts[q], [x1, y1] = pts[q + 1];
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2));
        for (let k = 0; k < steps; k++) {
          const x = Math.round(lerp(x0, x1, k / steps)), y = Math.round(lerp(y0, y1, k / steps));
          const last = cellsAlong[cellsAlong.length - 1];
          if (!last || last[0] !== x || last[1] !== y) cellsAlong.push([x, y]);
        }
      }
      const lastPt = pts[pts.length - 1];
      cellsAlong.push([Math.round(lastPt[0]), Math.round(lastPt[1])]);
      for (let q = 0; q < cellsAlong.length; q++) {
        const [x, y] = cellsAlong[q];
        if (x < 0 || x >= W || y < 0 || y >= TH) continue;
        const id = y * W + x;
        const s = q / Math.max(1, cellsAlong.length - 1);
        const delay = h.t0 + 0.02 + s * 0.34;
        const prev = cellsAlong[Math.max(0, q - 3)], next = cellsAlong[Math.min(cellsAlong.length - 1, q + 3)];
        const dx = next[0] - prev[0];
        const e = stemInfo.get(id);
        if (!e) stemInfo.set(id, { x, y, usage: 1, delay, dx });
        else { e.usage++; if (delay < e.delay) { e.delay = delay; e.dx = dx; } }
      }
    }
    for (const e of stemInfo.values()) pathPts.push(e);

    // pass 5 — leaves: candidates that sit next to a stem stay leaves, the rest become sepals of the nearest head
    const nearestPath = (x, y) => {
      let best = null, bd = 1e9;
      for (const p of pathPts) { const d = ((p.x - x) * 0.6) ** 2 + (p.y - y) ** 2; if (d < bd) { bd = d; best = p; } }
      return [best, Math.sqrt(bd)];
    };
    for (const c of raw) if (c.cand) {
      const [p, d] = nearestPath(c.x, c.y);
      if (d <= (cfg.leafReach || 7) && c.y >= (cfg.leafMinY || 0)) { c.kind = K_LEAF; c.anchor = p; c.pd = d; }
      else { c.kind = K_PETAL; c.head = nearestHead(px(c), c.y); }
    }

    // florets (hydrangea): split the head into many small flowers that open on their own
    let florets = null;
    if (cfg.florets) {
      const hc = raw.filter(c => c.kind === K_PETAL);
      let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
      for (const c of hc) { minX = Math.min(minX, c.x); maxX = Math.max(maxX, c.x); minY = Math.min(minY, c.y); maxY = Math.max(maxY, c.y); }
      let fcs = [];
      const fw = cfg.floretW || 8, fh = cfg.floretH || 4.4;
      for (let gy = minY; gy <= maxY; gy += fh) for (let gx = minX; gx <= maxX; gx += fw) {
        fcs.push([gx + (hash(gx, gy) - 0.5) * fw * 0.8 + fw / 2, gy + (hash(gy, gx) - 0.5) * fh * 0.8 + fh / 2]);
      }
      const nearestF = (x, y) => {
        let b = 0, bd = 1e12;
        for (let k = 0; k < fcs.length; k++) { const d = ((fcs[k][0] - x) * 0.6) ** 2 + (fcs[k][1] - y) ** 2; if (d < bd) { bd = d; b = k; } }
        return [b, Math.sqrt(bd)];
      };
      for (let it = 0; it < 2; it++) {                         // settle the centres onto the cells they own
        const acc = fcs.map(() => [0, 0, 0]);
        for (const c of hc) { const [k] = nearestF(c.x, c.y); acc[k][0] += c.x; acc[k][1] += c.y; acc[k][2]++; }
        fcs = fcs.map((f, k) => acc[k][2] ? [acc[k][0] / acc[k][2], acc[k][1] / acc[k][2]] : f);
      }
      const owned = fcs.map(() => []);
      for (const c of hc) { const [k, d] = nearestF(c.x, c.y); c.fi = k; c.fd = d; owned[k].push(c); }
      florets = [];
      const remap = new Array(fcs.length).fill(-1);
      fcs.forEach((f, k) => { if (owned[k].length) { remap[k] = florets.length; florets.push({ x: f[0], y: f[1], n: owned[k].length }); } });
      for (const c of hc) c.fi = remap[c.fi];
      // the cell nearest each centre is that floret's closed bud
      for (let k = 0; k < fcs.length; k++) if (owned[k].length) {
        let best = owned[k][0]; for (const c of owned[k]) if (c.fd < best.fd) best = c; best.core = true;
      }
      // a handful of florets open first; the opening spreads outward from them in patches
      const order2 = florets.map((f, i) => i).sort((a, b) => hash(a * 7.7, 3.3) - hash(b * 7.7, 3.3));
      const seeds = order2.slice(0, 7).map(i => florets[i]);
      let maxDs = 1;
      for (const f of florets) { f.ds = Math.min(...seeds.map(q => Math.hypot((q.x - f.x) * 0.6, q.y - f.y))); maxDs = Math.max(maxDs, f.ds); }
      const gfrom = cfg.growFrom || [heads[0].hx, heads[0].hy];
      let maxDg = 1;
      for (const f of florets) { f.dg = Math.hypot((f.x - gfrom[0]) * 0.6, f.y - gfrom[1]); maxDg = Math.max(maxDg, f.dg); }
      florets.forEach((f, i) => { f.dsN = f.ds / maxDs; f.dg = f.dg / maxDg; f.seed = hash(i * 1.9, 5.1); });
    }

    // leaves that fold open on their node: one shared hinge per side, at the stem point nearest the leaf's base
    const sideAnchor = {};
    if (cfg.leafUnfold) {
      for (const side of [-1, 1]) {
        let best = null;
        for (const c of raw) if (c.kind === K_LEAF && (c.x < cfg.root ? -1 : 1) === side && (!best || c.pd < best.pd)) best = c;
        if (best) sideAnchor[side] = best.anchor;
      }
    }

    // pass 6 — final cell objects
    const cells = [];
    for (const c of raw) {
      const pale = c.mn >= 165 && c.mx - c.mn <= 45;
      const lum = 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
      const gain = lum < 90 ? 1.45 : lum < 150 ? 1.2 : 1.05;
      let r = Math.min(255, c.r * gain + 6), g = Math.min(255, c.g * gain + 4), b = Math.min(255, c.b * gain + 6);
      if (pale && c.kind === K_PETAL) { if (pal.rose) { r = lerp(r, 255, 0.62) * 0.92; g = lerp(g, 150, 0.62) * 0.92; b = lerp(b, 182, 0.62) * 0.92; } }
      else if (pale && c.kind === K_LEAF) { const lp = cfg.leafPale || [150, 208, 135]; r = lerp(r, lp[0], 0.6); g = lerp(g, lp[1], 0.6); b = lerp(b, lp[2], 0.6); }
      else if (c.kind === K_LEAF) { const lb = cfg.leafBoost || 1; r = Math.min(255, r * 0.86 * lb); g = Math.min(255, g * 1.10 * lb); b = Math.min(255, b * 0.95 * lb); }
      const cell = { x: c.x, y: c.y, ch: c.ch, r, g, b, kind: c.kind, seed: hash(c.x, c.y), phase: hash(c.y, c.x) * 6.283, shed: -1e9 };
      c.cell = cell;
      if (c.kind === K_LEAF) {
        cell.ax = c.anchor.x; cell.ay = c.anchor.y;
        cell.dur = cfg.leafDur || LEAF_DUR;
        if (cfg.leafUnfold) {
          const side = c.x < cfg.root ? -1 : 1, an = sideAnchor[side] || c.anchor;
          cell.ax = an.x; cell.ay = an.y; cell.side = side; cell.unfold = true;
          if (c.pd <= 2.2) {                       // bits of the original stem count as stem: they grow with it
            cell.near = true; cell.dur = STEM_DUR; cell.delay = c.anchor.delay + cell.seed * 0.012;
          } else {                                 // the rest of the leaf grows outward along its length
            cell.delay = an.delay + 0.03 + (side > 0 ? 0.06 : 0) + c.pd * 0.011 + cell.seed * 0.02;
          }
        } else {
          cell.delay = c.anchor.delay + 0.03 + c.pd * (cfg.leafDur ? 0.016 : 0.012) + cell.seed * 0.03;
        }
      } else {
        const h = heads[c.head];
        cell.vx0 = c.x - h.hx; cell.vy0 = c.y - h.hy;
        cell.d = Math.hypot(cell.vx0 * 0.6, cell.vy0);
        const dn = clamp(cell.d / h.maxD, 0, 1.2);
        const ang = Math.atan2(cell.vy0, cell.vx0 * 0.6);
        cell.dn = dn; cell.ang = ang; cell.head = c.head; cell.hx = h.hx; cell.hy = h.hy;
        cell.t0 = h.t0;
        if (florets && c.fi !== undefined) {
          const f = florets[c.fi];
          cell.fx = f.x; cell.fy = f.y; cell.fs = f.seed;
          cell.growDelay = h.t0 + 0.34 + f.dg * 0.52 + f.seed * 0.05;     // florets appear outward from where the stem meets the head
          cell.openDelay = h.t0 + 0.80 + f.dsN * 0.55 + f.seed * 0.12 + cell.seed * 0.03;
          cell.inBud = false;
        } else {
          cell.budDelay = h.t0 + 0.33 + dn * 0.05 + cell.seed * 0.05;
          cell.openDelay = h.t0 + 0.54 + dn * 0.50 + 0.05 * Math.sin(ang * 5 + dn * 5) + cell.seed * 0.05;
          cell.inBud = cell.seed < 0.10;
        }
      }
      cells.push(cell);
    }

    // when does each spot of the head open? (so the stem inside the head can fade as petals cover it)
    const openAt = Array.from({ length: H }, () => new Array(W).fill(undefined));
    for (const c of raw) if (c.kind === K_PETAL) openAt[c.y][c.x] = c.cell.fx !== undefined ? c.cell.growDelay : c.cell.openDelay;

    // synthetic stem cells (the original art wins wherever it already has a leaf/stem glyph)
    for (const e of stemInfo.values()) {
      const w = cfg.stemW ? cfg.stemW : (e.usage >= 3 ? 3 : 2);
      const glyph = e.dx >= 1 ? '/' : e.dx <= -1 ? '\\' : '|';
      const left = e.x - (w === 3 ? 1 : 0);
      for (let k = 0; k < w; k++) {
        const x = left + k, y = e.y;
        if (x < 0 || x >= W) continue;
        const under = y < H ? grid[y][x] : null;
        if (under && under.kind === K_LEAF) continue;
        const seed = hash(x * 3.1, y * 1.7);
        const tt = w > 1 ? k / (w - 1) : 0.3;
        const lit = lerp(1.0, 0.5, tt) * (0.9 + 0.2 * seed);
        let minOpen = 1e9, cnt = 0;
        for (let yy = -3; yy <= 3; yy++) for (let xx = -3; xx <= 3; xx++) {
          const o = openAt[y + yy] && openAt[y + yy][x + xx];
          if (o !== undefined) { cnt++; if (o < minOpen) minOpen = o; }
        }
        const stem = {
          x, y, ch: (k === 0 || k === w - 1) ? glyph : (seed > 0.5 ? ':' : '|'),
          r: 80 * lit + 40, g: 190 * lit + 55, b: 105 * lit + 40,
          kind: K_STEM, seed, phase: seed * 6.283, shed: -1e9,
          delay: e.delay + seed * 0.012,
        };
        if (under || cnt >= 6) stem.hideAt = minOpen + 0.10;
        cells.push(stem);
      }
    }

    cells.sort((a, b) => a.kind - b.kind);          // stems → leaves → petals
    let uMax = 0;
    for (const c of cells) {
      const end = c.kind === K_PETAL ? c.openDelay + OPEN_DUR : c.delay + (c.kind === K_LEAF ? (c.dur || LEAF_DUR) : STEM_DUR);
      if (end > uMax) uMax = end;
    }

    // overall head centre (for the glow and the gust direction)
    let sx = 0, sy = 0, sn = 0;
    for (const c of cells) if (c.kind === K_PETAL) { sx += c.x; sy += c.y; sn++; }
    const n = cells.length;
    return {
      w: W, h: TH, cells, hx: sx / sn, hy: sy / sn, uMax: uMax + 0.03, pal,
      pivX: cfg.root, pivY: TH,
      ox: new Float32Array(n), oy: new Float32Array(n),
      vx: new Float32Array(n), vy: new Float32Array(n),
    };
  }

  const scenes = window.CARNATIONS.map(buildScene);
  let sceneIndex = 0;
  let scene = scenes[0];

  /* ---------- layout ---------- */
  let VW = 0, VH = 0, DPR = 1;
  let cw = 8, ch = 14, fontSize = 13, gx0 = 0, gy0 = 0;
  let charRatio = 0.6;

  function measureFont() {
    ctx.font = `400 100px 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace`;
    const w = ctx.measureText('M').width / 100;
    if (w > 0.3 && w < 0.9) charRatio = w;
  }

  function layout() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    VW = window.innerWidth; VH = window.innerHeight;
    canvas.width = Math.round(VW * DPR);
    canvas.height = Math.round(VH * DPR);
    const usableH = VH * 0.78, usableW = VW * 0.96;
    ch = Math.min(usableH / scene.h, usableW / (scene.w * 0.6));
    cw = ch * 0.6;
    fontSize = (cw / charRatio) * 1.02;
    gx0 = (VW - scene.w * cw) / 2;
    gy0 = (VH - scene.h * ch) / 2 - Math.min(26, VH * 0.03);
    scene.ox.fill(0); scene.oy.fill(0); scene.vx.fill(0); scene.vy.fill(0);
  }

  /* ---------- state ---------- */
  let u = 0, target = scene.uMax, pending = null;
  let t = 0, last = performance.now();

  const pointer = { x: -9999, y: -9999, vx: 0, vy: 0, active: false, px: -9999, py: -9999 };
  let lean = 0;
  let gustA = 0, gustV = 0;          // wind gust (damped spring)
  let burst = null;                  // one-shot petal flutter requested by a click
  const fallers = [];                // petals shaken loose

  /* ---------- background dust ---------- */
  const DUST_CHARS = ['·', '.', ':', '*', '+', '°'];
  const dust = [];
  function initDust() {
    dust.length = 0;
    const n = Math.round(clamp(VW * VH / 14000, 40, 110));
    for (let i = 0; i < n; i++) {
      dust.push({
        x: Math.random() * VW, y: Math.random() * VH,
        vy: -(5 + Math.random() * 16), sway: 6 + Math.random() * 18,
        ph: Math.random() * 6.283, ch: DUST_CHARS[(Math.random() * DUST_CHARS.length) | 0],
        a: 0.12 + Math.random() * 0.4, warm: Math.random(), ox: 0, oy: 0,
      });
    }
  }

  /* ---------- the garden: names + menu ---------- */
  const META = [
    { name: 'Pink Carnation',    sub: 'Dianthus caryophyllus', color: '#ff7fa6' },
    { name: 'Carnation Bouquet', sub: 'Dianthus caryophyllus', color: '#e4608d' },
    { name: 'White Carnation',   sub: 'Dianthus caryophyllus', color: '#f1efe8' },
    { name: 'Hydrangea',         sub: 'Hydrangea macrophylla', color: '#7fa4f2' },
  ];
  const $ = id => document.getElementById(id);
  const menuEl = $('menu'), menuBtn = $('menuBtn'), menuList = $('menuList'), scrim = $('scrim');
  const capEl = $('caption'), capNum = $('capNum'), capName = $('capName'), capSub = $('capSub'), curBtn = $('current');

  META.forEach((m, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<button type="button" data-i="${i}"><span class="m-num">${String(i + 1).padStart(2, '0')}</span>` +
      `<span><span class="m-name">${m.name.toLowerCase()}</span><span class="m-sub">${m.sub}</span></span>` +
      `<span class="m-dot" style="--c:${m.color}"></span></button>`;
    li.firstChild.addEventListener('click', () => { goTo(i); setMenu(false); });
    menuList.appendChild(li);
  });

  function setMenu(open) {
    menuEl.classList.toggle('open', open);
    scrim.classList.toggle('on', open);
    menuBtn.setAttribute('aria-expanded', String(open));
    menuEl.setAttribute('aria-hidden', String(!open));
  }

  let capTimer;
  function showInfo(i) {
    const m = META[i];
    menuList.querySelectorAll('button').forEach(b => b.setAttribute('aria-current', String(+b.dataset.i === i)));
    curBtn.textContent = m.name.toLowerCase();
    capEl.classList.remove('show');
    clearTimeout(capTimer);
    capTimer = setTimeout(() => {
      capNum.textContent = String(i + 1).padStart(2, '0');
      capName.textContent = m.name;
      capSub.textContent = m.sub;
      capEl.classList.add('show');
    }, 500);
  }

  function goTo(i) {
    pending = i; target = 0;
    showInfo(i);
    if (hint) hint.classList.add('gone');
  }

  /* ---------- main loop ---------- */
  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now; t += dt;

    if (target > u) u = Math.min(target, u + dt / SECONDS_PER_UNIT);
    else if (target < u) u = Math.max(target, u - dt * CLOSE_SPEED / SECONDS_PER_UNIT);
    if (u <= 0 && pending !== null) {
      sceneIndex = pending; scene = scenes[sceneIndex]; pending = null;
      fallers.length = 0; gustA = gustV = 0;
      layout(); target = scene.uMax;
    }

    pointer.vx = lerp(pointer.vx, (pointer.x - pointer.px) / Math.max(dt, 1e-3), 0.25);
    pointer.vy = lerp(pointer.vy, (pointer.y - pointer.py) / Math.max(dt, 1e-3), 0.25);
    pointer.px = pointer.x; pointer.py = pointer.y;
    if (!pointer.active) { pointer.vx *= 0.9; pointer.vy *= 0.9; }

    // wind gust spring
    const om = 5.2, zeta = 0.26;
    gustV += (-om * om * gustA - 2 * zeta * om * gustV) * dt;
    gustA += gustV * dt;

    draw(dt);
    requestAnimationFrame(frame);
  }

  function draw(dt) {
    const f = scene;
    const pal = f.pal;
    const bloomed = smooth(clamp((u - 0.6) / (scene.uMax - 0.6)));      // how open the head is
    const grown = smooth(clamp((u - 0.25) / 0.6));                 // how established the plant is

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, VW, VH);

    const Bx = gx0 + (f.hx + 0.5) * cw, By = gy0 + (f.hy + 0.5) * ch;
    const pivXPx = gx0 + (f.pivX + 0.5) * cw, pivYPx = gy0 + f.pivY * ch;
    const flowerR = Math.max(cw * f.w, ch * f.h) * 0.34;

    /* glow behind the head */
    {
      const pulse = 0.85 + 0.15 * Math.sin(t * 0.9);
      const R = flowerR * (0.45 + 0.75 * bloomed) * (reduceMotion ? 1 : pulse);
      const g = ctx.createRadialGradient(Bx, By, 0, Bx, By, R * 1.6);
      g.addColorStop(0, `rgba(${pal.glow}, ${0.20 * bloomed})`);
      g.addColorStop(0.45, `rgba(${pal.glow2}, ${0.10 * bloomed})`);
      g.addColorStop(1, `rgba(${pal.glow2}, 0)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, VW, VH);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    /* dust */
    {
      ctx.font = `300 12px 'JetBrains Mono', monospace`;
      const dAlpha = smooth(clamp(u / 0.9));
      for (const p of dust) {
        p.y += p.vy * dt;
        const xx = p.x + Math.sin(t * 0.35 + p.ph) * p.sway;
        if (p.y < -20) { p.y = VH + 20; p.x = Math.random() * VW; }
        const dx = xx + p.ox - pointer.x, dy = p.y + p.oy - pointer.y, d2 = dx * dx + dy * dy;
        if (d2 < 110 * 110 && pointer.active) { const d = Math.sqrt(d2) + 0.01; const k = (1 - d / 110) * 90 * dt; p.ox += dx / d * k; p.oy += dy / d * k; }
        p.ox += gustV * 260 * dt * (0.4 + p.warm);       // dust rides the gusts
        p.ox *= 0.96; p.oy *= 0.96;
        const a = p.a * (0.55 + 0.45 * Math.sin(t * 1.6 + p.ph * 3)) * dAlpha;
        ctx.fillStyle = `rgba(${p.warm > 0.6 ? pal.dust[0] : pal.dust[1]}, ${a})`;
        ctx.fillText(p.ch, xx + p.ox, p.y + p.oy);
      }
    }

    /* sway of the whole plant — gentle wind, leaning toward the cursor, plus click gusts */
    const wind = reduceMotion ? 0 : Math.sin(t * 0.55) * 0.011 + Math.sin(t * 1.31 + 1.3) * 0.0045;
    const leanTarget = pointer.active ? clamp((pointer.x - pivXPx) / VW, -0.5, 0.5) * 0.045 : 0;
    lean = lerp(lean, leanTarget, 1 - Math.pow(0.001, dt));
    const sway = (wind + lean) * grown + (reduceMotion ? 0 : gustA) * grown;

    /* glyphs */
    ctx.font = `400 ${fontSize.toFixed(2)}px 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace`;
    const cells = f.cells, n = cells.length;
    const R = Math.max(90, Math.min(VW, VH) * 0.17), R2 = R * R;
    const k = dt * 60;
    const spring = 0.030, damp = 0.90, dm = Math.pow(damp, k);
    const bRx = Bx, bRy = By;
    const burstR = Math.max(140, Math.min(VW, VH) * 0.30);
    const shedR = burstR * 0.62;
    const candidates = burst ? [] : null;

    for (let i = 0; i < n; i++) {
      const c = cells[i];
      let X, Y, rr = c.r, gg = c.g, bb = c.b, a;

      if (c.kind === K_STEM) {
        const p = clamp((u - c.delay) / STEM_DUR);
        if (p <= 0) continue;
        const e = easeOutCubic(p);
        X = gx0 + (c.x + 0.5) * cw;
        Y = gy0 + (c.y + 0.5) * ch + (1 - e) * ch * 0.9;
        a = smooth(p);
        const m = 1 - e;                                   // growing tip is a fresher, lighter green
        rr = lerp(rr, 190, m * 0.55); gg = lerp(gg, 240, m * 0.55); bb = lerp(bb, 160, m * 0.55);
        if (c.hideAt !== undefined) a *= 1 - smooth(clamp((u - c.hideAt) / 0.30));   // the part inside a head gets covered by its petals

      } else if (c.kind === K_LEAF) {
        const p = clamp((u - c.delay) / (c.dur || LEAF_DUR));
        if (p <= 0) continue;
        const fx = gx0 + (c.x + 0.5) * cw, fy = gy0 + (c.y + 0.5) * ch;
        const ax = gx0 + (c.ax + 0.5) * cw, ay = gy0 + (c.ay + 0.5) * ch;
        if (c.unfold) {
          const e = easeOutCubic(p);
          if (c.near) { X = fx; Y = fy + (1 - e) * ch * 0.9; a = smooth(p); }
          else {                                   // grows outward from the stem, tip last
            X = fx + (ax - fx) * (1 - e) * 0.16; Y = fy + (ay - fy) * (1 - e) * 0.16;
            a = smooth(clamp(p * 2));
          }
        } else {
          const e = easeOutBack(p);
          X = lerp(ax, fx, e); Y = lerp(ay, fy, e);
          a = smooth(clamp(p * 1.5));
        }
        const m = 1 - easeOutCubic(p);
        rr = lerp(rr, 170, m * 0.5); gg = lerp(gg, 230, m * 0.5); bb = lerp(bb, 150, m * 0.5);

      } else if (c.fx !== undefined) {   // hydrangea head: a solid dome grows outward from the stem, then turns blue in patches
        const gp = clamp((u - c.growDelay) / 0.28);
        if (gp <= 0) continue;
        a = smooth(clamp(gp * 2.2));
        const op = clamp((u - c.openDelay) / OPEN_DUR), eo = easeOutCubic(op);
        const hsAll = 0.92 + 0.08 * easeOutCubic(clamp((u - c.t0 - 0.34) / 0.95));   // the whole head swells a little
        const hxPx = gx0 + (c.hx + 0.5) * cw, hyPx = gy0 + (c.hy + 0.5) * ch;
        const cxp = gx0 + (c.x + 0.5) * cw, cyp = gy0 + (c.y + 0.5) * ch;
        const fcx = gx0 + (c.fx + 0.5) * cw, fcy = gy0 + (c.fy + 0.5) * ch;
        const breathe = reduceMotion ? 1 : 1 + 0.018 * bloomed * Math.sin(t * 1.3 + c.fx * 0.17 + c.fy * 0.23);
        const sf = (0.30 + 0.70 * easeOutBack(gp)) * (0.90 + 0.10 * easeOutBack(op)) * breathe;   // each floret pops in place
        X = hxPx + (fcx - hxPx) * hsAll + (cxp - fcx) * hsAll * sf;
        Y = hyPx + (fcy - hyPx) * hsAll + (cyp - fcy) * hsAll * sf;
        const away = t - c.shed;
        if (away < 7.5) a *= away < 4.8 ? 0 : smooth(clamp((away - 4.8) / 2.7));
        const m = 1 - eo;                                               // fresh green → blue
        rr = lerp(rr, pal.bud[0], m * 0.86); gg = lerp(gg, pal.bud[1], m * 0.86); bb = lerp(bb, pal.bud[2], m * 0.86);
        const flash = Math.sin(op * Math.PI) * 0.26;
        rr = lerp(rr, pal.flash[0], flash); gg = lerp(gg, pal.flash[1], flash); bb = lerp(bb, pal.flash[2], flash);

      } else {   // petal
        const bp = smooth(clamp((u - c.budDelay) / 0.14));
        const op = clamp((u - c.openDelay) / OPEN_DUR);
        if (bp <= 0 && op <= 0) continue;
        const eo = easeOutCubic(op);
        const sxO = BUD_SX + (1 - BUD_SX) * easeOutBack(op);            // flare sideways
        const syO = BUD_SY + (1 - BUD_SY) * easeOutCubic(clamp(op * 1.35));   // rise first
        const mult = lerp(0.45 + 0.55 * bp, 1, eo);                      // the bud swells
        const breathe = reduceMotion ? 1 : 1 + 0.011 * bloomed * Math.sin(t * 1.15 + c.dn * 3.2 + c.ang * 2.0);
        const hxPx = gx0 + (c.hx + 0.5) * cw, hyPx = gy0 + (c.hy + 0.5) * ch;
        const sx = sxO * mult * breathe, sy = syO * mult * breathe;
        const rot = -Math.tanh(c.vx0 / 10) * (1 - eo) * 0.6;            // outer petals fall outward as they open
        const co = Math.cos(rot), si = Math.sin(rot);
        const vx = c.vx0 * cw * sx, vy = c.vy0 * ch * sy;
        X = hxPx + vx * co - vy * si;
        Y = hyPx + vx * si + vy * co;
        a = bp * (c.inBud ? 1 : smooth(clamp(op * 4)));
        // shed petals stay gone for a while, then grow back
        const away = t - c.shed;
        if (away < 7.5) a *= away < 4.8 ? 0 : smooth(clamp((away - 4.8) / 2.7));
        const m = 1 - eo;                                               // bud crimson → real colour
        rr = lerp(rr, pal.bud[0], m * 0.72); gg = lerp(gg, pal.bud[1], m * 0.72); bb = lerp(bb, pal.bud[2], m * 0.72);
        const flash = Math.sin(op * Math.PI) * 0.22;
        rr = lerp(rr, pal.flash[0], flash); gg = lerp(gg, pal.flash[1], flash); bb = lerp(bb, pal.flash[2], flash);
      }

      // plant sway: rigid lean about the base
      X += sway * (pivYPx - Y);

      if (!reduceMotion) {
        const sh = 1 + 0.07 * Math.sin(t * 2.1 + c.phase) * bloomed;
        rr *= sh; gg *= sh; bb *= sh;
      }

      /* ----- cursor / gust physics ----- */
      let ox = f.ox[i], oy = f.oy[i], vx2 = f.vx[i], vy2 = f.vy[i];
      let glow = 0;

      if (pointer.active) {
        const dx = (X + ox) - pointer.x, dy = (Y + oy) - pointer.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < R2) {
          const d = Math.sqrt(d2) + 0.001;
          const fall = 1 - d / R, fo = fall * fall;
          const nx = dx / d, ny = dy / d;
          vx2 += (nx * 2.6 - ny * 0.9 * (c.seed - 0.5) * 4) * fo * k * (cw * 0.22);
          vy2 += (ny * 2.6 + nx * 0.9 * (c.seed - 0.5) * 4) * fo * k * (cw * 0.22);
          vx2 += pointer.vx * fo * 0.0016 * k;
          vy2 += pointer.vy * fo * 0.0016 * k;
          glow = Math.pow(fall, 1.4);
        }
      }

      if (burst && a > 0.5) {
        // one-shot flutter: each petal gets its own kick, so it reads as fluttering rather than a ripple
        const dx = X - burst.x, dy = Y - burst.y, d = Math.hypot(dx, dy) + 0.001;
        if (d < burstR) {
          const fo = Math.pow(1 - d / burstR, 1.5);
          const ang = Math.atan2(dy, dx) + (c.seed - 0.5) * 2.4;
          const mag = fo * cw * (0.8 + c.phase * 0.12) * 2.2;
          vx2 += Math.cos(ang) * mag + burst.dir * fo * cw * 1.6;
          vy2 += Math.sin(ang) * mag * 0.7 - fo * cw * 0.5;
          glow = Math.max(glow, fo * 0.35);
          if (c.kind === K_PETAL && d < shedR && candidates) candidates.push({ c, X: X + ox, Y: Y + oy, d });
        }
      }

      vx2 -= ox * spring * k; vy2 -= oy * spring * k;
      vx2 *= dm; vy2 *= dm;
      ox += vx2 * k; oy += vy2 * k;
      f.ox[i] = ox; f.oy[i] = oy; f.vx[i] = vx2; f.vy[i] = vy2;

      const hl = clamp(glow * 0.65 + clamp(Math.hypot(ox, oy) / (cw * 3)) * 0.30);
      if (hl > 0.01) { rr = lerp(rr, pal.hover[0], hl); gg = lerp(gg, pal.hover[1], hl); bb = lerp(bb, pal.hover[2], hl); }

      if (a < 0.02) continue;
      ctx.fillStyle = `rgba(${rr > 255 ? 255 : rr | 0},${gg > 255 ? 255 : gg | 0},${bb > 255 ? 255 : bb | 0},${a.toFixed(2)})`;
      ctx.fillText(c.ch, X + ox, Y + oy);
    }

    /* shake a few petals loose */
    if (burst) {
      if (candidates.length) {
        candidates.sort(() => Math.random() - 0.5);
        const count = Math.min(candidates.length, 10 + (Math.random() * 6 | 0));
        for (let j = 0; j < count; j++) {
          const q = candidates[j], c = q.c;
          c.shed = t;
          const life = 4.5 + Math.random() * 2.2;
          fallers.push({
            ch: c.ch, r: Math.min(255, c.r * 1.1 + 20), g: c.g * 1.0, b: c.b * 1.05,
            x: q.X, y: q.Y,
            vx: burst.dir * (30 + Math.random() * 80) + (Math.random() - 0.5) * 40,
            vy: -(10 + Math.random() * 40),
            ph: Math.random() * 6.283, fr: 1.1 + Math.random() * 1.3, amp: 14 + Math.random() * 26,
            fall: 32 + Math.random() * 38, size: 1.15 + Math.random() * 0.35,
            life, max: life,
          });
        }
      }
      burst = null;
    }

    /* falling petals: drift down swaying like leaves in the air */
    if (fallers.length) {
      for (let i = fallers.length - 1; i >= 0; i--) {
        const s = fallers[i];
        s.life -= dt;
        if (s.life <= 0 || s.y > VH + 30) { fallers.splice(i, 1); continue; }
        s.vx *= Math.pow(0.55, dt);
        s.vy = lerp(s.vy, s.fall, 1 - Math.pow(0.25, dt));
        s.x += (s.vx + Math.cos(t * s.fr + s.ph) * s.amp) * dt;
        s.y += s.vy * dt;
        const tilt = Math.sin(t * s.fr + s.ph) * 0.9;
        const a = clamp(s.life / (s.max * 0.35));
        ctx.save();
        ctx.translate(s.x, s.y);
        ctx.rotate(tilt);
        ctx.font = `400 ${(fontSize * s.size).toFixed(1)}px 'JetBrains Mono', ui-monospace, monospace`;
        ctx.fillStyle = `rgba(${s.r | 0},${s.g | 0},${s.b | 0},${(a * 0.95).toFixed(2)})`;
        ctx.fillText(s.ch, 0, 0);
        ctx.restore();
      }
    }
  }

  /* ---------- input ---------- */
  function setPointer(e) { pointer.x = e.clientX; pointer.y = e.clientY; pointer.active = true; }
  canvas.addEventListener('pointermove', setPointer);
  canvas.addEventListener('pointerdown', e => {
    setPointer(e);
    pointer.px = pointer.x; pointer.py = pointer.y;
    if (u < scene.uMax * 0.95) return;                              // wait until the flower is open
    // the gust blows from the click, away across the flower
    const headX = gx0 + (scene.hx + 0.5) * cw;
    const dir = e.clientX < headX ? 1 : -1;
    burst = { x: e.clientX, y: e.clientY, dir };
    gustV += dir * 0.32;
    if (hint) hint.classList.add('gone');
  });
  canvas.addEventListener('pointerleave', () => { pointer.active = false; });
  canvas.addEventListener('pointercancel', () => { pointer.active = false; });
  window.addEventListener('blur', () => { pointer.active = false; });

  const cur = () => (pending !== null ? pending : sceneIndex);
  $('prev').addEventListener('click', () => goTo((cur() + scenes.length - 1) % scenes.length));
  $('next').addEventListener('click', () => goTo((cur() + 1) % scenes.length));
  $('replay').addEventListener('click', () => goTo(cur()));
  curBtn.addEventListener('click', () => setMenu(!menuEl.classList.contains('open')));
  menuBtn.addEventListener('click', () => setMenu(!menuEl.classList.contains('open')));
  scrim.addEventListener('click', () => setMenu(false));

  window.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'escape') setMenu(false);
    else if (k === 'm') setMenu(!menuEl.classList.contains('open'));
    else if (k === ' ' || k === 'r') { if (document.activeElement && document.activeElement.tagName === 'BUTTON' && k === ' ') return; e.preventDefault(); goTo(cur()); }
    else if (k >= '1' && k <= '9' && +k <= scenes.length) goTo(+k - 1);
    else if (k === 'arrowright') goTo((cur() + 1) % scenes.length);
    else if (k === 'arrowleft') goTo((cur() + scenes.length - 1) % scenes.length);
  });

  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { layout(); initDust(); }, 80); });

  /* ---------- go ---------- */
  function start() {
    measureFont();
    layout();
    initDust();
    if (reduceMotion) u = scene.uMax;
    showInfo(0);
    last = performance.now();
    requestAnimationFrame(frame);
  }
  if (document.fonts && document.fonts.load) {
    Promise.race([document.fonts.load("400 20px 'JetBrains Mono'"), new Promise(r => setTimeout(r, 1200))]).then(start, start);
  } else start();
})();
