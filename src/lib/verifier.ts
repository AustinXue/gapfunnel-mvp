import type { DocumentPages, HighlightRange, VerifiedStatus } from './types';

export interface NormalizedText {
  text: string;
  indexMap: number[];
}

export interface VerificationResult {
  verified_status: VerifiedStatus;
  match_tier: 'L1' | 'L2' | 'L3';
  matched_page_num: number | null;
  highlightRange: HighlightRange | null;
  reason?: string;
}

const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf]/;

export function isChineseQuote(text: string): boolean {
  return CJK_REGEX.test(text);
}

/**
 * Chinese & mixed normalization (PRD 五.3):
 * Full-width -> half-width, lowercase, strip all punctuation & whitespace,
 * maintaining exact normIdx -> rawIdx character offset map.
 */
export function normalizeZh(raw: string): NormalizedText {
  const chars: string[] = [];
  const indexMap: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    let code = raw.charCodeAt(i);
    if (code >= 0xff01 && code <= 0xff5e) {
      code -= 0xfee0;
    } else if (code === 0x3000) {
      code = 0x20;
    }
    const ch = String.fromCharCode(code).toLowerCase();
    const lc = ch.charCodeAt(0);
    const isCjk = (lc >= 0x4e00 && lc <= 0x9fff) || (lc >= 0x3400 && lc <= 0x4dbf);
    const isAlnum = (lc >= 97 && lc <= 122) || (lc >= 48 && lc <= 57);
    if (isCjk || isAlnum) {
      chars.push(ch);
      indexMap.push(i);
    }
  }
  return { text: chars.join(''), indexMap };
}

/**
 * Pure English normalization (PRD 五.3):
 * Merge cross-line hyphenation (-\s*\n\s* -> empty), lowercase,
 * non-alphanumeric -> single space, maintaining exact normIdx -> rawIdx offset map.
 */
export function normalizeEn(raw: string): NormalizedText {
  const chars: string[] = [];
  const indexMap: number[] = [];
  const n = raw.length;
  let i = 0;
  let inSpace = true;

  while (i < n) {
    const ch = raw[i];
    if (ch === '-' || ch === '\u2010' || ch === '\u00ad') {
      let j = i + 1;
      let sawNewline = false;
      while (j < n && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n')) {
        if (raw[j] === '\n') sawNewline = true;
        j++;
      }
      if (sawNewline) {
        i = j;
        continue;
      }
    }

    let code = raw.charCodeAt(i);
    if (code >= 0xff01 && code <= 0xff5e) {
      code -= 0xfee0;
    }
    const low = String.fromCharCode(code).toLowerCase();
    const lc = low.charCodeAt(0);
    const isAlnum = (lc >= 97 && lc <= 122) || (lc >= 48 && lc <= 57);

    if (isAlnum) {
      chars.push(low);
      indexMap.push(i);
      inSpace = false;
    } else if (!inSpace) {
      chars.push(' ');
      indexMap.push(i);
      inSpace = true;
    }
    i++;
  }

  if (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    indexMap.pop();
  }
  return { text: chars.join(''), indexMap };
}

function mapNormRangeToRaw(indexMap: number[], start: number, endExclusive: number): HighlightRange | null {
  if (start < 0 || endExclusive <= start || endExclusive - 1 >= indexMap.length) {
    return null;
  }
  const rawStart = indexMap[start];
  const rawEnd = indexMap[endExclusive - 1] + 1;
  if (rawEnd <= rawStart) return null;
  return { start: rawStart, end: rawEnd };
}

/**
 * Longest common contiguous substring between quote (a) and page (b).
 * Returns { length, pageStart, pageEnd }.
 */
export function longestCommonContiguousSubstring(
  quoteNorm: string,
  pageNorm: string
): { length: number; pageStart: number; pageEnd: number } {
  const m = quoteNorm.length;
  const n = pageNorm.length;
  if (m === 0 || n === 0) return { length: 0, pageStart: 0, pageEnd: 0 };

  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  let bestLen = 0;
  let bestEndB = 0;

  for (let i = 1; i <= m; i++) {
    const qi = quoteNorm.charCodeAt(i - 1);
    curr.fill(0);
    for (let j = 1; j <= n; j++) {
      if (qi === pageNorm.charCodeAt(j - 1)) {
        const v = prev[j - 1] + 1;
        curr[j] = v;
        if (v > bestLen) {
          bestLen = v;
          bestEndB = j;
        }
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return {
    length: bestLen,
    pageStart: bestEndB - bestLen,
    pageEnd: bestEndB,
  };
}

/**
 * Compute Zh character bigram recall and dense highlight span in normPage.
 */
function checkZhBigramRecall(
  quoteNorm: string,
  pageNorm: string
): { recall: number; normStart: number; normEnd: number } {
  if (quoteNorm.length < 2 || pageNorm.length < 2) {
    return { recall: 0, normStart: 0, normEnd: 0 };
  }
  const quoteBigrams = new Map<string, number>();
  const totalBigrams = quoteNorm.length - 1;
  for (let i = 0; i < totalBigrams; i++) {
    const bg = quoteNorm.slice(i, i + 2);
    quoteBigrams.set(bg, (quoteBigrams.get(bg) || 0) + 1);
  }

  // Track multiset hits across page
  const remaining = new Map(quoteBigrams);
  const hitPositions: number[] = [];
  let matched = 0;
  for (let j = 0; j < pageNorm.length - 1; j++) {
    const bg = pageNorm.slice(j, j + 2);
    if (quoteBigrams.has(bg)) {
      hitPositions.push(j);
      const rem = remaining.get(bg) || 0;
      if (rem > 0) {
        remaining.set(bg, rem - 1);
        matched++;
      }
    }
  }

  const recall = matched / totalBigrams;
  if (hitPositions.length === 0) {
    return { recall, normStart: 0, normEnd: 0 };
  }

  // Find highest-density window of width ~ 1.25 * quoteNorm.length
  const winWidth = Math.max(quoteNorm.length, Math.ceil(quoteNorm.length * 1.25));
  let bestCount = 0;
  let bestL = 0;
  let bestR = 0;
  let left = 0;
  for (let right = 0; right < hitPositions.length; right++) {
    while (hitPositions[right] - hitPositions[left] > winWidth) {
      left++;
    }
    const count = right - left + 1;
    if (count > bestCount) {
      bestCount = count;
      bestL = left;
      bestR = right;
    }
  }

  const normStart = hitPositions[bestL];
  const normEnd = Math.min(pageNorm.length, hitPositions[bestR] + 2);
  return { recall, normStart, normEnd };
}

interface WordToken {
  word: string;
  start: number;
  end: number;
}

function tokenizeEnNormalized(normText: string): WordToken[] {
  const tokens: WordToken[] = [];
  let i = 0;
  while (i < normText.length) {
    if (normText[i] === ' ') {
      i++;
      continue;
    }
    const start = i;
    while (i < normText.length && normText[i] !== ' ') i++;
    tokens.push({ word: normText.slice(start, i), start, end: i });
  }
  return tokens;
}

/**
 * Compute English word trigram recall and dense highlight span in normPage.
 */
function checkEnTrigramRecall(
  quoteNorm: string,
  pageNorm: string
): { recall: number; normStart: number; normEnd: number } {
  const qTokens = tokenizeEnNormalized(quoteNorm);
  const pTokens = tokenizeEnNormalized(pageNorm);
  if (qTokens.length < 3 || pTokens.length < 3) {
    return { recall: 0, normStart: 0, normEnd: 0 };
  }
  const quoteTrigrams = new Map<string, number>();
  const totalTrigrams = qTokens.length - 2;
  for (let i = 0; i < totalTrigrams; i++) {
    const tg = `${qTokens[i].word} ${qTokens[i + 1].word} ${qTokens[i + 2].word}`;
    quoteTrigrams.set(tg, (quoteTrigrams.get(tg) || 0) + 1);
  }

  const remaining = new Map(quoteTrigrams);
  const hitTokenIdxs: number[] = [];
  let matched = 0;
  for (let j = 0; j < pTokens.length - 2; j++) {
    const tg = `${pTokens[j].word} ${pTokens[j + 1].word} ${pTokens[j + 2].word}`;
    if (quoteTrigrams.has(tg)) {
      hitTokenIdxs.push(j);
      const rem = remaining.get(tg) || 0;
      if (rem > 0) {
        remaining.set(tg, rem - 1);
        matched++;
      }
    }
  }

  const recall = matched / totalTrigrams;
  if (hitTokenIdxs.length === 0) {
    return { recall, normStart: 0, normEnd: 0 };
  }

  const winWords = Math.max(qTokens.length, Math.ceil(qTokens.length * 1.3));
  let bestCount = 0;
  let bestL = 0;
  let bestR = 0;
  let left = 0;
  for (let right = 0; right < hitTokenIdxs.length; right++) {
    while (hitTokenIdxs[right] - hitTokenIdxs[left] > winWords) {
      left++;
    }
    const count = right - left + 1;
    if (count > bestCount) {
      bestCount = count;
      bestL = left;
      bestR = right;
    }
  }

  const firstTok = pTokens[hitTokenIdxs[bestL]];
  const lastTok = pTokens[Math.min(pTokens.length - 1, hitTokenIdxs[bestR] + 2)];
  return { recall, normStart: firstTok.start, normEnd: lastTok.end };
}

function matchPageL1(
  quoteNorm: string,
  pageNormObj: NormalizedText
): HighlightRange | null {
  const pos = pageNormObj.text.indexOf(quoteNorm);
  if (pos === -1) return null;
  return mapNormRangeToRaw(pageNormObj.indexMap, pos, pos + quoteNorm.length);
}

function matchPageL2(
  quoteNorm: string,
  pageNormObj: NormalizedText,
  zh: boolean
): HighlightRange | null {
  const lcs = longestCommonContiguousSubstring(quoteNorm, pageNormObj.text);
  const lcsRatio = lcs.length / Math.max(1, quoteNorm.length);
  if (lcsRatio >= 0.7) {
    return mapNormRangeToRaw(pageNormObj.indexMap, lcs.pageStart, lcs.pageEnd);
  }

  const ngram = zh
    ? checkZhBigramRecall(quoteNorm, pageNormObj.text)
    : checkEnTrigramRecall(quoteNorm, pageNormObj.text);
  if (ngram.recall >= 0.8 && ngram.normEnd > ngram.normStart) {
    return mapNormRangeToRaw(pageNormObj.indexMap, ngram.normStart, ngram.normEnd);
  }

  return null;
}

/**
 * Deterministic 3-tier anti-hallucination quote verification (PRD 五.3).
 */
export function verifyQuoteAgainstPages(
  quoteText: string,
  pageNum: number,
  docPages: DocumentPages
): VerificationResult {
  const trimmed = (quoteText || '').trim();
  if (!trimmed) {
    return {
      verified_status: 'unverified',
      match_tier: 'L3',
      matched_page_num: null,
      highlightRange: null,
      reason: '引文为空',
    };
  }

  // Page bounds check
  if (
    !Number.isInteger(pageNum) ||
    pageNum < 1 ||
    pageNum > docPages.page_count ||
    !docPages.pages ||
    docPages.pages.length === 0
  ) {
    return {
      verified_status: 'unverified',
      match_tier: 'L3',
      matched_page_num: null,
      highlightRange: null,
      reason: `页码越界（P.${pageNum} / 共 ${docPages.page_count} 页）`,
    };
  }

  const zh = isChineseQuote(trimmed);
  const normQuote = zh ? normalizeZh(trimmed) : normalizeEn(trimmed);

  // Minimum length red line (PRD 五.3.1)
  if (zh) {
    if (normQuote.text.length < 8) {
      return {
        verified_status: 'unverified',
        match_tier: 'L3',
        matched_page_num: null,
        highlightRange: null,
        reason: `中文引文不足 8 字（仅 ${normQuote.text.length} 字）`,
      };
    }
  } else {
    const wordCount = normQuote.text ? normQuote.text.split(' ').filter(Boolean).length : 0;
    if (wordCount < 4) {
      return {
        verified_status: 'unverified',
        match_tier: 'L3',
        matched_page_num: null,
        highlightRange: null,
        reason: `英文引文不足 4 词（仅 ${wordCount} 词）`,
      };
    }
  }

  const isShortQuote = zh
    ? normQuote.text.length <= 11
    : normQuote.text.split(' ').filter(Boolean).length === 4;

  const getPageText = (p: number): string | null => {
    const found = docPages.pages.find((pg) => pg.page_num === p);
    return found ? found.text : null;
  };

  const normPage = (raw: string): NormalizedText => (zh ? normalizeZh(raw) : normalizeEn(raw));

  // 1. Target page L1
  const targetRaw = getPageText(pageNum);
  const targetNorm = targetRaw !== null ? normPage(targetRaw) : null;
  if (targetNorm) {
    const l1Range = matchPageL1(normQuote.text, targetNorm);
    if (l1Range) {
      return {
        verified_status: 'verified',
        match_tier: 'L1',
        matched_page_num: pageNum,
        highlightRange: l1Range,
      };
    }
  }

  // 2. Target page L2 (only for non-short quotes: Zh >= 12 chars / En >= 5 words)
  if (!isShortQuote && targetNorm) {
    const l2Range = matchPageL2(normQuote.text, targetNorm, zh);
    if (l2Range) {
      return {
        verified_status: 'verified',
        match_tier: 'L2',
        matched_page_num: pageNum,
        highlightRange: l2Range,
      };
    }
  }

  // 3. Adjacent pages (+/- 1)
  const adjacentPages = [pageNum - 1, pageNum + 1].filter(
    (p) => p >= 1 && p <= docPages.page_count
  );
  // First try L1 on adjacent pages (allowed for both short and normal quotes)
  for (const adj of adjacentPages) {
    const raw = getPageText(adj);
    if (!raw) continue;
    const nPage = normPage(raw);
    const l1Range = matchPageL1(normQuote.text, nPage);
    if (l1Range) {
      return {
        verified_status: 'verified',
        match_tier: 'L1',
        matched_page_num: adj,
        highlightRange: l1Range,
      };
    }
  }

  // Then try L2 on adjacent pages (only for non-short quotes)
  if (!isShortQuote) {
    for (const adj of adjacentPages) {
      const raw = getPageText(adj);
      if (!raw) continue;
      const nPage = normPage(raw);
      const l2Range = matchPageL2(normQuote.text, nPage, zh);
      if (l2Range) {
        return {
          verified_status: 'verified',
          match_tier: 'L2',
          matched_page_num: adj,
          highlightRange: l2Range,
        };
      }
    }
  }

  // L3 Failure
  return {
    verified_status: 'unverified',
    match_tier: 'L3',
    matched_page_num: null,
    highlightRange: null,
    reason: isShortQuote
      ? '短引文在本页及相邻页均未 L1 精确命中'
      : '本页及相邻页均未满足 L1/L2 原文校验阈值',
  };
}
