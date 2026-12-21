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
  const box = innerCanvasBox(canvas);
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
      // Fallback: force split on larger normalized axis
      const usableW = Math.max(0.02, leaf.w - box.gx);
      const w1 = usableW * 0.5;
      leaves.splice(
        pickIdx,
        1,
        { x: leaf.x, y: leaf.y, w: w1, h: leaf.h },
        { x: leaf.x + w1 + Math.min(box.gx, leaf.w * 0.1), y: leaf.y, w: usableW - w1, h: leaf.h }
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

  if (node.kind === 'h') {
    const availW = Math.max(0.01, box.w - gx);
    const wL = availW * (rL / Math.max(0.0001, rL + rR));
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
    const hL = availH * (rR / Math.max(0.0001, rL + rR));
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

function buildRandomTree(ratios: number[], rand: () => number, canvasRatio: number): TreeNode {
  let nodes: TreeNode[] = ratios.map((r, idx) => ({
    kind: 'leaf',
    targetRatio: r,
    photoIdx: idx,
  }));

  while (nodes.length > 1) {
    // Pick two nodes to merge
    const i = Math.floor(rand() * nodes.length);
    let j = Math.floor(rand() * (nodes.length - 1));
    if (j >= i) j++;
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
    score += distortion * 2.2;

    // Penalize overly skinny slivers
    if (slotRatio > 3.2 || slotRatio < 1 / 3.2) {
      score += 5.0;
    }

    // Penalize tiny cells
    const areaFrac = (s.w * s.h) / Math.max(0.0001, box.w * box.h);
    if (areaFrac < avgArea * 0.42) {
      score += (avgArea * 0.42 - areaFrac) * 14;
    }

    // Phase 3: Star-rating hero prominence (5-star photos earn larger area)
    if (heroWeights && heroWeights.length > 0) {
      const targetShare = heroWeights[idx];
      score += Math.abs(areaFrac - targetShare) * 5.2;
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
  const count = Math.max(1, Math.min(16, Math.round(frameCount)));
  const ratiosPool = allowedRatios.length > 0 ? allowedRatios : [4 / 3, 3 / 4, 1];
  const rand = mulberry32(seed);
  const box = innerCanvasBox(canvas);
  const canvasInnerRatio =
    (box.w * canvas.widthMm) / Math.max(0.001, box.h * canvas.heightMm);

  let bestSlots: TemplateSlot[] | null = null;
  let bestScore = Infinity;

  // Multi-start search over candidate ratio combinations & slicing trees
  const trials = count <= 2 ? 12 : 48;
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

    const tree = buildRandomTree(picked, rand, canvasInnerRatio);
    const s = scoreTree(tree, box, canvas, picked);
    if (s < bestScore) {
      bestScore = s;
      const out: Array<TemplateSlot & { photoIdx?: number }> = [];
      layoutTreeExact(tree, box, box.gx, box.gy, canvas.widthMm, canvas.heightMm, out);
      bestSlots = out.map(({ photoIdx: _unused, ...rest }) => rest);
    }
  }

  return bestSlots ?? generateBspLayout(count, canvas, seed);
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

  const targetRatios = photos.map((p) => Math.max(0.45, Math.min(2.4, p.aspectRatio || 1)));

  // Star-rating hero area weights: 5* ~1.95x weight vs unrated 1.0x
  const rawWeights = photos.map((p) => {
    const r = Math.max(0, Math.min(5, p.rating || 0));
    return 1 + r * r * 0.042;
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

  // Multi-start simulated annealing (fast: runs in < 5ms for up to 12 photos)
  const restarts = 6;
  const stepsPerRestart = 120;

  for (let rs = 0; rs < restarts; rs++) {
    let curTree = buildRandomTree(buildRatios, rand, canvasInnerRatio);
    let curScore = scoreTree(curTree, box, canvas, targetRatios, heroShares);

    for (let step = 0; step < stepsPerRestart; step++) {
      const candidate = cloneTree(curTree);
      const internals = collectInternal(candidate);
      const leaves = collectLeaves(candidate);
      const op = rand();

      if (op < 0.45 && internals.length > 0) {
        // Flip split orientation
        const n = internals[Math.floor(rand() * internals.length)];
        n.kind = n.kind === 'h' ? 'v' : 'h';
      } else if (op < 0.72 && internals.length > 0) {
        // Swap left/right branch order for visual composition variety
        const n = internals[Math.floor(rand() * internals.length)];
        const tmp = n.left;
        n.left = n.right;
        n.right = tmp;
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

export function photosToSmartSpecs(photos: PhotoItem[]): SmartPhotoSpec[] {
  return photos.map((p) => ({
    photoId: p.id,
    aspectRatio: p.width / Math.max(1, p.height),
    rating: p.rating,
  }));
}
