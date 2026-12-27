import type { CanvasConfig, PhotoItem, TemplateSlot } from './types';

/** Deterministic seeded PRNG (Mulberry32) so shuffles are reproducible and smooth. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface TreeNode {
  kind: 'leaf' | 'h' | 'v'; // h = side-by-side (columns), v = stacked (rows)
  targetRatio: number;
  photoIdx?: number;
  left?: TreeNode;
  right?: TreeNode;
  /**
   * Split-share multiplier (default 1). The ratio-implied split share is
   * scaled by this, letting the optimizer trade a little aspect distortion
   * for much fairer slot areas — without it, leaf area is fully coupled to
   * leaf ratio and tree depth, so identical photos could differ 7x in area.
   */
  bias?: number;
}

function leafCount(node: TreeNode): number {
  if (node.kind === 'leaf') return 1;
  return leafCount(node.left!) + leafCount(node.right!);
}

function innerCanvasBox(canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm' | 'gutterMm' | 'outerMarginMm'>) {
  const mx = canvas.outerMarginMm / Math.max(0.001, canvas.widthMm);
  const my = canvas.outerMarginMm / Math.max(0.001, canvas.heightMm);
  const gx = canvas.gutterMm / Math.max(0.001, canvas.widthMm);
  const gy = canvas.gutterMm / Math.max(0.001, canvas.heightMm);
  return {
    x: mx,
    y: my,
    w: Math.max(0.05, 1 - 2 * mx),
    h: Math.max(0.05, 1 - 2 * my),
    gx,
    gy,
  };
}

// =========================================================================
// Phase 1: Binary Space Partitioning (BSP / Guillotine cut) Randomizer
// =========================================================================

interface BspLeaf {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function generateBspLayout(
  frameCount: number,
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm' | 'gutterMm' | 'outerMarginMm'>,
  seed = 1
): TemplateSlot[] {
  const count = Math.max(1, Math.min(20, Math.round(frameCount)));
  const rand = mulberry32(seed);
  const rawBox = innerCanvasBox(canvas);
  // On tiny canvases / huge gutters the requested gutter cannot fit between
  // `count` slots; shrink it internally rather than producing overlaps.
  const box = {
    ...rawBox,
    gx: Math.min(rawBox.gx, rawBox.w / (count + 1)),
    gy: Math.min(rawBox.gy, rawBox.h / (count + 1)),
  };
  const leaves: BspLeaf[] = [{ x: box.x, y: box.y, w: box.w, h: box.h }];

  while (leaves.length < count) {
    // Pick a leaf weighted by physical area so no tiny sliver gets subdivided
    const weights = leaves.map((l) => {
      const areaMm = l.w * canvas.widthMm * l.h * canvas.heightMm;
      return Math.pow(Math.max(1, areaMm), 1.4);
    });
    const totalW = weights.reduce((a, b) => a + b, 0);
    let r = rand() * totalW;
    let pickIdx = 0;
    for (let i = 0; i < leaves.length; i++) {
      r -= weights[i];
      if (r <= 0) {
        pickIdx = i;
        break;
      }
    }

    const leaf = leaves[pickIdx];
    const physW = leaf.w * canvas.widthMm;
    const physH = leaf.h * canvas.heightMm;
    const ratio = physW / Math.max(0.001, physH);

    // Prefer splitting across the longer axis to avoid slivers
    let splitHorizontal: boolean; // true = left/right split (vertical cut line)
    if (ratio > 1.35) {
      splitHorizontal = true;
    } else if (ratio < 0.74) {
      splitHorizontal = false;
    } else {
      splitHorizontal = rand() < 0.5;
    }

    const frac = 0.36 + rand() * 0.28; // Balanced 36%..64% cut
    if (splitHorizontal && leaf.w > box.gx + 0.08) {
      const usableW = leaf.w - box.gx;
      const w1 = usableW * frac;
      const w2 = usableW - w1;
      leaves.splice(
        pickIdx,
        1,
        { x: leaf.x, y: leaf.y, w: w1, h: leaf.h },
        { x: leaf.x + w1 + box.gx, y: leaf.y, w: w2, h: leaf.h }
      );
    } else if (leaf.h > box.gy + 0.08) {
      const usableH = leaf.h - box.gy;
      const h1 = usableH * frac;
      const h2 = usableH - h1;
      leaves.splice(
        pickIdx,
        1,
        { x: leaf.x, y: leaf.y, w: leaf.w, h: h1 },
        { x: leaf.x, y: leaf.y + h1 + box.gy, w: leaf.w, h: h2 }
      );
    } else {
      // Fallback: leaf too small for a full gutter — split inside the leaf
      // with a proportional gap so children never escape or overlap.
      const gap = Math.min(box.gx, leaf.w * 0.2);
      const usableW = Math.max(0.001, leaf.w - gap);
      const w1 = usableW * 0.5;
      leaves.splice(
        pickIdx,
        1,
        { x: leaf.x, y: leaf.y, w: w1, h: leaf.h },
        { x: leaf.x + w1 + gap, y: leaf.y, w: usableW - w1, h: leaf.h }
      );
    }
  }

  return leaves.map((l, idx) => ({
    x: l.x,
    y: l.y,
    w: l.w,
    h: l.h,
    zIndex: idx + 1,
  }));
}

// =========================================================================
// Phase 2: Mathematically Harmonious Aspect-Ratio Slicing-Tree Layouts
// =========================================================================

/**
 * Compute exact physical aspect ratio of a binary slicing tree:
 * - Horizontal join ('h'): r = rA + rB  (same height)
 * - Vertical join ('v'):   r = (rA * rB) / (rA + rB)  (same width)
 */
function computeTreeRatio(node: TreeNode): number {
  if (node.kind === 'leaf') return node.targetRatio;
  const rA = computeTreeRatio(node.left!);
  const rB = computeTreeRatio(node.right!);
  if (node.kind === 'h') return rA + rB;
  return (rA * rB) / Math.max(0.0001, rA + rB);
}

/**
 * Lay out a slicing tree inside normalized box with exact physical gutters.
 * Accounts for nested horizontal/vertical split counts along each child so
 * gaps are uniform everywhere inside the canvas!
 */
function layoutTreeExact(
  node: TreeNode,
  box: { x: number; y: number; w: number; h: number },
  gx: number,
  gy: number,
  canvasWmm: number,
  canvasHmm: number,
  out: Array<TemplateSlot & { photoIdx?: number }>
): void {
  if (node.kind === 'leaf') {
    out.push({
      x: box.x,
      y: box.y,
      w: Math.max(0.001, box.w),
      h: Math.max(0.001, box.h),
      zIndex: out.length + 1,
      photoIdx: node.photoIdx,
    });
    return;
  }

  const rL = computeTreeRatio(node.left!);
  const rR = computeTreeRatio(node.right!);

  const bias = node.bias ?? 1;
  if (node.kind === 'h') {
    const availW = Math.max(0.01, box.w - gx);
    const share = Math.min(0.75, Math.max(0.25, (rL / Math.max(0.0001, rL + rR)) * bias));
    const wL = availW * share;
    const wR = availW - wL;
    layoutTreeExact(
      node.left!,
      { x: box.x, y: box.y, w: wL, h: box.h },
      gx,
      gy,
      canvasWmm,
      canvasHmm,
      out
    );
    layoutTreeExact(
      node.right!,
      { x: box.x + wL + gx, y: box.y, w: wR, h: box.h },
      gx,
      gy,
      canvasWmm,
      canvasHmm,
      out
    );
  } else {
    const availH = Math.max(0.01, box.h - gy);
    // For vertical join, heights satisfy w/hL = rL, w/hR = rR => hL : hR = (1/rL) : (1/rR) = rR : rL
    const share = Math.min(0.75, Math.max(0.25, (rR / Math.max(0.0001, rL + rR)) * bias));
    const hL = availH * share;
    const hR = availH - hL;
    layoutTreeExact(
      node.left!,
      { x: box.x, y: box.y, w: box.w, h: hL },
      gx,
      gy,
      canvasWmm,
      canvasHmm,
      out
    );
    layoutTreeExact(
      node.right!,
      { x: box.x, y: box.y + hL + gy, w: box.w, h: hR },
      gx,
      gy,
      canvasWmm,
      canvasHmm,
      out
    );
  }
}

function buildRandomTree(
  ratios: number[],
  rand: () => number,
  canvasRatio: number,
  balanced = true
): TreeNode {
  let nodes: TreeNode[] = ratios.map((r, idx) => ({
    kind: 'leaf',
    targetRatio: r,
    photoIdx: idx,
  }));

  while (nodes.length > 1) {
    // Merge among the smallest subtrees first (Huffman-style, with jitter).
    // Purely random pairing produced deep unbalanced trees whose shallow
    // leaves got several times the area of deep leaves.
    const order = nodes
      .map((n, idx) => ({ idx, leaves: leafCount(n) }))
      .sort((a, b) => a.leaves - b.leaves);
    const pool = balanced
      ? order.slice(0, Math.min(4, order.length))
      : order;
    const i = pool[Math.floor(rand() * pool.length)].idx;
    let j = pool[Math.floor(rand() * pool.length)].idx;
    if (j === i) {
      const rest = order.filter((o) => o.idx !== i);
      j = rest[Math.floor(rand() * Math.min(3, rest.length))].idx;
    }
    const a = nodes[Math.min(i, j)];
    const b = nodes[Math.max(i, j)];
    const ra = computeTreeRatio(a);
    const rb = computeTreeRatio(b);
    const rH = ra + rb;
    const rV = (ra * rb) / Math.max(0.0001, ra + rb);

    // Prefer whichever join brings ratio closer to canvas aspect ratio (zero awkward slivers)
    const errH = Math.abs(Math.log(rH / canvasRatio));
    const errV = Math.abs(Math.log(rV / canvasRatio));
    const kind: 'h' | 'v' =
      nodes.length === 2
        ? errH <= errV
          ? 'h'
          : 'v'
        : errH < errV - 0.15
          ? 'h'
          : errV < errH - 0.15
            ? 'v'
            : rand() < 0.5
              ? 'h'
              : 'v';

    const merged: TreeNode = {
      kind,
      targetRatio: kind === 'h' ? rH : rV,
      left: rand() < 0.5 ? a : b,
      right: a === b ? b : undefined,
    };
    merged.right = merged.left === a ? b : a;

    // Remove higher index first
    nodes.splice(Math.max(i, j), 1);
    nodes.splice(Math.min(i, j), 1, merged);
  }
  return nodes[0];
}

function scoreTree(
  tree: TreeNode,
  box: { x: number; y: number; w: number; h: number },
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm' | 'gutterMm' | 'outerMarginMm'>,
  targetRatios: number[],
  heroWeights?: number[]
): number {
  const gx = canvas.gutterMm / Math.max(0.001, canvas.widthMm);
  const gy = canvas.gutterMm / Math.max(0.001, canvas.heightMm);
  const slots: Array<TemplateSlot & { photoIdx?: number }> = [];
  layoutTreeExact(tree, box, gx, gy, canvas.widthMm, canvas.heightMm, slots);

  const canvasInnerRatio =
    (box.w * canvas.widthMm) / Math.max(0.001, box.h * canvas.heightMm);
  const treeRatio = computeTreeRatio(tree);

  // Global canvas fill harmony penalty
  let score = Math.abs(Math.log(treeRatio / canvasInnerRatio)) * 4.5;

  const avgArea = 1 / Math.max(1, slots.length);
  for (const s of slots) {
    const slotWmm = s.w * canvas.widthMm;
    const slotHmm = s.h * canvas.heightMm;
    const slotRatio = slotWmm / Math.max(0.001, slotHmm);
    const idx = s.photoIdx ?? 0;
    const desired = targetRatios[idx] ?? 1;

    // Per-cell aspect distortion penalty (avoids extreme crops & slivers!)
    const distortion = Math.abs(Math.log(slotRatio / desired));
    score += distortion * 3.0;

    // Penalize overly skinny slivers — but not when the photo itself is a
    // panorama / tall frame that wants that shape.
    if (
      (slotRatio > 3.2 && desired < 2.5) ||
      (slotRatio < 1 / 3.2 && desired > 0.4)
    ) {
      score += 5.0;
    }

    // Penalize tiny cells
    const areaFrac = (s.w * s.h) / Math.max(0.0001, box.w * box.h);
    if (areaFrac < avgArea * 0.42) {
      score += (avgArea * 0.42 - areaFrac) * 14;
    }

    // Area fairness / hero prominence on a log scale, so a slot at 1/7 of
    // its target share hurts far more than one at 80% of it. The old linear
    // penalty was too weak to stop identical photos differing 7x in area.
    if (heroWeights && heroWeights.length > 0) {
      const targetShare = heroWeights[idx];
      score += Math.abs(Math.log(Math.max(1e-4, areaFrac) / targetShare)) * 2.4;
    } else {
      score += Math.abs(Math.log(Math.max(1e-4, areaFrac) / avgArea)) * 0.8;
    }
  }
  return score;
}

/**
 * Generates mathematically harmonious slicing-tree compositions matching allowed ratios
 * so cells tile cleanly across the canvas with zero awkward slivers.
 */
export function generateHarmoniousRatioLayout(
  frameCount: number,
  allowedRatios: number[],
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm' | 'gutterMm' | 'outerMarginMm'>,
  seed = 1
): TemplateSlot[] {
  // No upper cap: capping silently dropped frames/photos above 16.
  const count = Math.max(1, Math.round(frameCount));
  const ratiosPool = allowedRatios.length > 0 ? allowedRatios : [4 / 3, 3 / 4, 1];
  const rand = mulberry32(seed);
  const box = innerCanvasBox(canvas);
  const canvasInnerRatio =
    (box.w * canvas.widthMm) / Math.max(0.001, box.h * canvas.heightMm);

  let bestTree: TreeNode | null = null;
  let bestPicked: number[] = [];
  let bestScore = Infinity;

  // Multi-start search over candidate ratio combinations & slicing trees.
  // Note: exact ratio tiling + exact canvas fill is geometrically impossible
  // for most count/canvas combos, so this is a best-effort optimization.
  const trials = count <= 2 ? 24 : count > 16 ? 32 : 96;
  for (let t = 0; t < trials; t++) {
    const picked: number[] = [];
    for (let i = 0; i < count; i++) {
      // Ensure variety when multiple ratios are enabled
      const rIdx =
        i < ratiosPool.length && rand() < 0.65
          ? i
          : Math.floor(rand() * ratiosPool.length);
      picked.push(ratiosPool[rIdx]);
    }
    // Shuffle picked order
    for (let i = picked.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [picked[i], picked[j]] = [picked[j], picked[i]];
    }

    const tree = buildRandomTree(picked, rand, canvasInnerRatio, t % 2 === 0);
    const s = scoreTree(tree, box, canvas, picked);
    if (s < bestScore) {
      bestScore = s;
      bestTree = tree;
      bestPicked = picked;
    }
  }

  if (!bestTree) return generateBspLayout(count, canvas, seed);

  // Hill-climb the winner: flip splits, swap branches, nudge split shares.
  for (let step = 0; step < 240; step++) {
    const candidate = cloneTree(bestTree);
    const internals = collectInternal(candidate);
    if (internals.length === 0) break;
    const n = internals[Math.floor(rand() * internals.length)];
    const op = rand();
    if (op < 0.4) {
      n.kind = n.kind === 'h' ? 'v' : 'h';
    } else if (op < 0.65) {
      const tmp = n.left;
      n.left = n.right;
      n.right = tmp;
    } else {
      const cur = n.bias ?? 1;
      n.bias = Math.min(1.35, Math.max(0.74, cur * Math.exp((rand() - 0.5) * 0.3)));
    }
    const s = scoreTree(candidate, box, canvas, bestPicked);
    if (s < bestScore) {
      bestScore = s;
      bestTree = candidate;
    }
  }

  const out: Array<TemplateSlot & { photoIdx?: number }> = [];
  layoutTreeExact(bestTree, box, box.gx, box.gy, canvas.widthMm, canvas.heightMm, out);
  return out.map(({ photoIdx: _unused, ...rest }) => rest);
}

// =========================================================================
// Phase 3: Photo-Driven Smart Composition (Simulated Annealing + Star Hero)
// =========================================================================

function cloneTree(node: TreeNode): TreeNode {
  if (node.kind === 'leaf') return { ...node };
  return {
    ...node,
    left: cloneTree(node.left!),
    right: cloneTree(node.right!),
  };
}

function collectInternal(node: TreeNode, list: TreeNode[] = []): TreeNode[] {
  if (node.kind !== 'leaf') {
    list.push(node);
    collectInternal(node.left!, list);
    collectInternal(node.right!, list);
  }
  return list;
}

function collectLeaves(node: TreeNode, list: TreeNode[] = []): TreeNode[] {
  if (node.kind === 'leaf') {
    list.push(node);
  } else {
    collectLeaves(node.left!, list);
    collectLeaves(node.right!, list);
  }
  return list;
}

export interface SmartPhotoSpec {
  photoId: string;
  aspectRatio: number;
  rating: number; // 0..5
}

export interface SmartLayoutResult {
  slots: Array<TemplateSlot & { assignedPhotoId?: string }>;
  score: number;
}

/**
 * Photo-driven layout composer (Phase 3):
 * Uses multi-start slicing-tree generation refined via simulated annealing over:
 *  - tree split orientation flips ('h' <-> 'v')
 *  - sibling swaps
 *  - photo leaf swaps
 * Optimizes:
 *  1) Exact canvas fill with zero overlaps and uniform physical gutters
 *  2) Minimum aspect-ratio crop distortion per actual photo
 *  3) Star-rating hero prominence (5-star photos earn noticeably larger focal frames)
 *  4) No narrow slivers or microscopic cells
 */
export function generateSmartPhotoLayout(
  photos: SmartPhotoSpec[],
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm' | 'gutterMm' | 'outerMarginMm'>,
  seed = 1
): SmartLayoutResult {
  if (photos.length === 0) {
    return { slots: generateBspLayout(4, canvas, seed), score: 0 };
  }
  if (photos.length === 1) {
    const box = innerCanvasBox(canvas);
    return {
      slots: [
        {
          x: box.x,
          y: box.y,
          w: box.w,
          h: box.h,
          zIndex: 1,
          assignedPhotoId: photos[0].photoId,
        },
      ],
      score: 0,
    };
  }

  const rand = mulberry32(seed);
  const box = innerCanvasBox(canvas);
  const canvasInnerRatio =
    (box.w * canvas.widthMm) / Math.max(0.001, box.h * canvas.heightMm);

  // Wide clamp: panoramas (4:1) and tall frames (1:3) are real photos.
  // The old 0.45..2.4 clamp capped them at ~65-68% visible area by design.
  const targetRatios = photos.map((p) => Math.max(0.28, Math.min(3.6, p.aspectRatio || 1)));

  // Star-rating hero area weights: 5* ~2.25x weight vs unrated 1.0x
  const rawWeights = photos.map((p) => {
    const r = Math.max(0, Math.min(5, p.rating || 0));
    return 1 + r * r * 0.05;
  });
  const totalWeight = rawWeights.reduce((a, b) => a + b, 0);
  const heroShares = rawWeights.map((w) => w / totalWeight);

  // Give targetRatios slight hero scaling hint during tree construction
  const buildRatios = targetRatios.map((r, i) => {
    const mult = photos[i].rating >= 5 ? 1.15 : 1.0;
    return r * (rand() * 0.02 + mult - 0.01);
  });

  let bestTree = buildRandomTree(buildRatios, rand, canvasInnerRatio);
  let bestScore = scoreTree(bestTree, box, canvas, targetRatios, heroShares);

  // Multi-start simulated annealing (still only a few ms for up to 12 photos)
  const restarts = 10;
  const stepsPerRestart = 240;

  for (let rs = 0; rs < restarts; rs++) {
    // Alternate balanced and free-form starting trees for topology diversity
    let curTree = buildRandomTree(buildRatios, rand, canvasInnerRatio, rs % 2 === 0);
    let curScore = scoreTree(curTree, box, canvas, targetRatios, heroShares);

    for (let step = 0; step < stepsPerRestart; step++) {
      const candidate = cloneTree(curTree);
      const internals = collectInternal(candidate);
      const leaves = collectLeaves(candidate);
      const op = rand();

      if (op < 0.32 && internals.length > 0) {
        // Flip split orientation
        const n = internals[Math.floor(rand() * internals.length)];
        n.kind = n.kind === 'h' ? 'v' : 'h';
      } else if (op < 0.62 && internals.length > 0) {
        // Nudge a split share (area fairness vs distortion tradeoff)
        const n = internals[Math.floor(rand() * internals.length)];
        const cur = n.bias ?? 1;
        n.bias = Math.min(1.35, Math.max(0.74, cur * Math.exp((rand() - 0.5) * 0.3)));
      } else if (op < 0.74 && internals.length > 0) {
        // Swap left/right branch order for visual composition variety
        const n = internals[Math.floor(rand() * internals.length)];
        const tmp = n.left;
        n.left = n.right;
        n.right = tmp;
      } else if (op < 0.88 && internals.length > 0) {
        // Tree rotation: ((A B) C) -> (A (B C)) and mirror. Without a
        // topology-changing move, annealing could never reach layouts like
        // "wide hero on top, portrait columns below" from a bad start.
        const parents = internals.filter(
          (n) => n.left!.kind !== 'leaf' || n.right!.kind !== 'leaf'
        );
        if (parents.length > 0) {
          const n = parents[Math.floor(rand() * parents.length)];
          if (n.left!.kind !== 'leaf' && (n.right!.kind === 'leaf' || rand() < 0.5)) {
            const a = n.left!;
            const b = a.right!;
            const c = n.right!;
            a.right = c;
            n.left = a.left;
            n.right = a;
            a.left = b;
            const k = n.kind;
            n.kind = a.kind;
            a.kind = k;
          } else if (n.right!.kind !== 'leaf') {
            const a = n.right!;
            const b = a.left!;
            const c = n.left!;
            a.left = c;
            n.right = a.right;
            n.left = a;
            a.right = b;
            const k = n.kind;
            n.kind = a.kind;
            a.kind = k;
          }
        }
      } else if (leaves.length >= 2) {
        // Swap two photos between leaves
        const a = leaves[Math.floor(rand() * leaves.length)];
        const b = leaves[Math.floor(rand() * leaves.length)];
        if (a !== b) {
          const tmpIdx = a.photoIdx;
          const tmpR = a.targetRatio;
          a.photoIdx = b.photoIdx;
          a.targetRatio = b.targetRatio;
          b.photoIdx = tmpIdx;
          b.targetRatio = tmpR;
        }
      }

      const candScore = scoreTree(candidate, box, canvas, targetRatios, heroShares);
      const temp = Math.max(0.05, 1.5 * (1 - step / stepsPerRestart));
      if (candScore < curScore || Math.exp((curScore - candScore) / temp) > rand()) {
        curTree = candidate;
        curScore = candScore;
        if (curScore < bestScore) {
          bestScore = curScore;
          bestTree = cloneTree(curTree);
        }
      }
    }
  }

  const rawSlots: Array<TemplateSlot & { photoIdx?: number }> = [];
  layoutTreeExact(bestTree, box, box.gx, box.gy, canvas.widthMm, canvas.heightMm, rawSlots);

  const slots = rawSlots.map((s) => ({
    x: s.x,
    y: s.y,
    w: s.w,
    h: s.h,
    zIndex: s.zIndex,
    assignedPhotoId:
      s.photoIdx !== undefined && photos[s.photoIdx]
        ? photos[s.photoIdx].photoId
        : undefined,
  }));

  return { slots, score: bestScore };
}

export function photosToSmartSpecs(photos: PhotoItem[], useStars = true): SmartPhotoSpec[] {
  return photos.map((p) => ({
    photoId: p.id,
    aspectRatio: p.width / Math.max(1, p.height),
    // Stars off: every photo weighs equally, layout is ratio-driven only.
    rating: useStars ? p.rating : 0,
  }));
}

/**
 * Shuffle/BSP slot count that can never silently drop placed work:
 * at least the current frame count (empty frames included), whatever
 * stale generator count the UI asked for. Requesting more still works.
 */
export function resolveShuffleCount(requested: number | undefined, frameCount: number): number {
  const floor = Math.max(2, frameCount || 4);
  if (requested === undefined || !Number.isFinite(requested)) return floor;
  return Math.max(floor, Math.round(requested));
}

/** Used counts derived from actual placements across all pages. */
export function computeUsageCounts(
  pages: Array<{ document: { frames: Array<{ image: { photoId: string } | null }> } }>
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const pg of pages)
    for (const f of pg.document.frames)
      if (f.image?.photoId) counts[f.image.photoId] = (counts[f.image.photoId] || 0) + 1;
  return counts;
}
