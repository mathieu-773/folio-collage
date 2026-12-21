export interface FuzzyMatch {
  matches: boolean;
  score: number;
}

/**
 * Fast fuzzy matcher for filenames and subfolder paths.
 * Prefers exact prefix > substring > word-boundary subsequence > loose subsequence.
 */
export function fuzzyMatch(query: string, target: string): FuzzyMatch {
  const q = query.trim().toLowerCase();
  if (!q) return { matches: true, score: 0 };
  const t = target.toLowerCase();

  // Fast exact substring bonus
  const idx = t.indexOf(q);
  if (idx !== -1) {
    const boundary = idx === 0 || t[idx - 1] === '/' || t[idx - 1] === '_' || t[idx - 1] === '-' || t[idx - 1] === ' ';
    return {
      matches: true,
      score: 1000 + (boundary ? 200 : 0) - idx * 2 - (t.length - q.length) * 0.1,
    };
  }

  // Multi-token AND match (space-separated keywords)
  if (q.includes(' ')) {
    const tokens = q.split(/\s+/).filter(Boolean);
    let total = 0;
    for (const tok of tokens) {
      const m = fuzzyMatch(tok, target);
      if (!m.matches) return { matches: false, score: 0 };
      total += m.score;
    }
    return { matches: true, score: total / tokens.length };
  }

  // Subsequence fuzzy scoring
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  let firstMatchIdx = -1;

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      if (firstMatchIdx === -1) firstMatchIdx = ti;
      const isBoundary =
        ti === 0 || t[ti - 1] === '/' || t[ti - 1] === '_' || t[ti - 1] === '-' || t[ti - 1] === '.' || t[ti - 1] === ' ';
      consecutive++;
      score += 10 + consecutive * 8 + (isBoundary ? 18 : 0);
      qi++;
    } else {
      consecutive = 0;
      score -= 0.5;
    }
  }

  if (qi < q.length) return { matches: false, score: 0 };
  score -= (firstMatchIdx ?? 0) * 0.5;
  return { matches: true, score };
}
