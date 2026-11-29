import type { ResearchGap, TopicProposal, UserConstraints, VerifiedQuote } from './types';

/**
 * Offline subset dynamic pruning for Demo mode (PRD P0-04 / R2-05):
 * - Prunes related_doc_ids to intersection with selectedDocIds (must retain >= 2 docs)
 * - For conflict gaps, prunes both contrast sides and requires >= 1 doc on EACH side
 * - Prunes quote_ids to quotes whose doc_id is in selectedDocIds
 */
export function matchOfflineGaps(
  gapPool: ResearchGap[],
  selectedDocIds: Set<string>,
  quoteIndex: Record<string, VerifiedQuote>
): ResearchGap[] {
  const matched: ResearchGap[] = [];
  for (const g of gapPool) {
    const docsInS = g.related_doc_ids.filter((id) => selectedDocIds.has(id));
    if (docsInS.length < 2) continue;

    let prunedContrast = null;
    if (g.gap_type === 'conflict' && g.contrast_sides) {
      const aDocs = g.contrast_sides.side_a_docs.filter((id) => selectedDocIds.has(id));
      const bDocs = g.contrast_sides.side_b_docs.filter((id) => selectedDocIds.has(id));
      if (aDocs.length < 1 || bDocs.length < 1) continue;
      prunedContrast = {
        side_a_label: g.contrast_sides.side_a_label,
        side_a_docs: aDocs,
        side_b_label: g.contrast_sides.side_b_label,
        side_b_docs: bDocs,
      };
    }

    const prunedQuotes = (g.quote_ids || []).filter((qid) => {
      const q = quoteIndex[qid];
      return q && selectedDocIds.has(q.doc_id);
    });

    matched.push({
      ...g,
      related_doc_ids: docsInS,
      contrast_sides: prunedContrast,
      quote_ids: prunedQuotes,
    });
  }
  return matched;
}

/**
 * Score constraint hits for Demo mode ranking & visible highlight tags (PRD P0-05 / AC-10).
 */
export function scoreTopicConstraints(topic: TopicProposal, constraints: UserConstraints): string[] {
  const hits: string[] = [];
  const tags = topic.tags || [];
  const idStrategy = topic.empirical_design?.identification_strategy || '';
  const pubData = topic.feasibility_assessment?.suggested_public_data || [];

  for (const m of constraints.preferred_methods || []) {
    if (tags.includes(m) || idStrategy.toLowerCase().includes(m.toLowerCase())) {
      hits.push(m);
    }
  }

  for (const d of constraints.preferred_data || []) {
    const prefix = d.slice(0, 4).toLowerCase();
    if (
      tags.includes(d) ||
      pubData.some((x) => x.toLowerCase().includes(prefix) || x.toLowerCase().includes(d.toLowerCase()))
    ) {
      hits.push(d);
    }
  }

  const kw = (constraints.research_interest || '').trim();
  if (kw) {
    const tokens = kw.split(/[\s,，、/；;]+/).filter((x) => x.length >= 2);
    const haystack = `${topic.title_zh} ${topic.title_en} ${topic.research_question} ${tags.join(' ')}`.toLowerCase();
    for (const tok of tokens) {
      if (haystack.includes(tok.toLowerCase())) {
        hits.push(`方向:${tok}`);
      }
    }
  }

  return Array.from(new Set(hits));
}

/**
 * Filter, prune, score, and rank candidate topics for selected gaps & selected docs.
 */
export function rankOfflineTopics(
  topicPool: TopicProposal[],
  selectedGapIds: Set<string>,
  constraints: UserConstraints,
  quoteIndex?: Record<string, VerifiedQuote>,
  selectedDocIds?: Set<string>
): TopicProposal[] {
  const ranked = topicPool
    .filter((t) => t.linked_gap_ids.some((gid) => selectedGapIds.has(gid)))
    .map((t) => {
      const prunedGaps = t.linked_gap_ids.filter((gid) => selectedGapIds.has(gid));
      const prunedQuotes =
        quoteIndex && selectedDocIds
          ? (t.quote_ids || []).filter((qid) => {
              const q = quoteIndex[qid];
              return q && selectedDocIds.has(q.doc_id);
            })
          : [...(t.quote_ids || [])];
      return {
        ...t,
        linked_gap_ids: prunedGaps,
        quote_ids: prunedQuotes.length > 0 ? prunedQuotes : [...(t.quote_ids || [])],
        matched_constraint_tags: scoreTopicConstraints(t, constraints),
      };
    });

  ranked.sort((a, b) => b.matched_constraint_tags.length - a.matched_constraint_tags.length);
  return ranked;
}

/**
 * Keep starred cards pinned on top and rotate unstarred slots through remaining candidates.
 */
export function rotateTopicsPreservingStarred(
  candidates: TopicProposal[],
  currentDisplayedIds: string[],
  starredIds: Set<string>,
  currentOffset: number,
  displayLimit = 4
): {
  nextDisplayedIds: string[];
  nextOffset: number;
  rotatedCount: number;
  exhausted: boolean;
} {
  const validCandidateIds = new Set(candidates.map((c) => c.topic_id));
  const starredPinned = currentDisplayedIds.filter(
    (id) => starredIds.has(id) && validCandidateIds.has(id)
  );
  // Also include any starred candidate not currently displayed
  for (const c of candidates) {
    if (starredIds.has(c.topic_id) && !starredPinned.includes(c.topic_id)) {
      starredPinned.push(c.topic_id);
    }
  }

  const unstarredPool = candidates
    .filter((c) => !starredIds.has(c.topic_id))
    .map((c) => c.topic_id);

  const targetTotal = Math.min(displayLimit, Math.max(3, Math.min(displayLimit, candidates.length)));
  const slots = Math.max(1, targetTotal - starredPinned.length);

  if (unstarredPool.length === 0) {
    return {
      nextDisplayedIds: starredPinned,
      nextOffset: currentOffset,
      rotatedCount: 0,
      exhausted: true,
    };
  }

  if (unstarredPool.length <= slots) {
    // Check if current unstarred set already covers the entire unstarred pool
    const currentUnstarred = currentDisplayedIds.filter((id) => !starredIds.has(id));
    const sameSet =
      currentUnstarred.length === unstarredPool.length &&
      unstarredPool.every((id) => currentUnstarred.includes(id));
    if (sameSet) {
      return {
        nextDisplayedIds: [...starredPinned, ...unstarredPool],
        nextOffset: currentOffset,
        rotatedCount: 0,
        exhausted: true,
      };
    }
    return {
      nextDisplayedIds: [...starredPinned, ...unstarredPool],
      nextOffset: 0,
      rotatedCount: unstarredPool.length,
      exhausted: false,
    };
  }

  const rotated: string[] = [];
  for (let i = 0; i < slots; i++) {
    rotated.push(unstarredPool[(currentOffset + i) % unstarredPool.length]);
  }
  const nextOffset = (currentOffset + slots) % unstarredPool.length;
  return {
    nextDisplayedIds: [...starredPinned, ...rotated],
    nextOffset,
    rotatedCount: rotated.length,
    exhausted: false,
  };
}
