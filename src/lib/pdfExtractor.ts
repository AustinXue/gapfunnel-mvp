import type { DocumentPages, LanguageCode, PageSlice, TruncatedInfo } from './types';

export type PdfExtractErrorCode = 'SCANNED_PDF' | 'ENCRYPTED_PDF' | 'CORRUPTED_PDF' | 'UNKNOWN_ERROR';

export interface PdfExtractResult {
  ok: boolean;
  docPages?: DocumentPages;
  validCharCount: number;
  language: LanguageCode;
  errorCode?: PdfExtractErrorCode;
  errorMessage?: string;
}

export const ZH_CHAR_BUDGET = 30_000;
export const EN_WORD_BUDGET = 22_000;
export const MIN_VALID_CHAR_COUNT = 200;

export const ECON_EMPIRICAL_KEYWORDS_REGEX =
  /Data|Empirical|Identification|Table|Robustness|Mechanism|Heterogeneity|Limitation|Conclusion|数据|变量|识别|实证|机制|异质性|稳健性|局限|结论/gi;

const REFERENCE_HEADING_REGEX = /(?:^|\n)\s*(?:references|bibliography|参考文献)\s*(?:\n|$)/i;
const APPENDIX_PROOF_REGEX = /(?:^|\n)\s*(?:appendix|online appendix|proof of (?:theorem|proposition|lemma)|附录|定理证明|命题证明)/i;
const CONCLUSION_HEADING_REGEX = /(?:^|\n)\s*(?:conclusion|concluding remarks|讨论与结论|结论与政策建议|结论与启示|五[、.\s]*结论|六[、.\s]*结论)/i;

export function countValidChars(text: string): number {
  const matches = text.match(/[\u4e00-\u9fffA-Za-z0-9]/g);
  return matches ? matches.length : 0;
}

export function detectLanguage(text: string): LanguageCode {
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const totalValid = Math.max(1, countValidChars(text));
  return cjkCount / totalValid >= 0.2 ? 'zh' : 'en';
}

export function countBudgetUnits(text: string, lang: LanguageCode): number {
  if (lang === 'zh') {
    return text.replace(/\s+/g, '').length;
  }
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length;
}

function isLikelyReferencePage(page: PageSlice, pageIdx: number, totalPages: number): boolean {
  if (pageIdx < Math.floor(totalPages * 0.5)) return false;
  const t = page.text;
  if (REFERENCE_HEADING_REGEX.test(t) && !CONCLUSION_HEADING_REGEX.test(t)) return true;
  // Heuristic: dense year citations like (2021), (2023) without empirical tables
  const yearMatches = (t.match(/\((?:19|20)\d{2}[a-z]?\)|（(?:19|20)\d{2}）/g) || []).length;
  const lines = Math.max(1, t.split('\n').length);
  if (yearMatches >= 8 && yearMatches / lines > 0.18 && !/Table\s*\d|表\s*\d/i.test(t)) {
    return true;
  }
  return false;
}

function isLikelyProofAppendix(page: PageSlice, pageIdx: number, totalPages: number): boolean {
  if (pageIdx < Math.floor(totalPages * 0.65)) return false;
  return APPENDIX_PROOF_REGEX.test(page.text);
}

function scoreEconKeywords(text: string): number {
  const matches = text.match(ECON_EMPIRICAL_KEYWORDS_REGEX);
  return matches ? matches.length : 0;
}

export interface PromptTextBudgetResult {
  promptText: string;
  language: LanguageCode;
  includedPages: number[];
  truncated_info: TruncatedInfo | null;
}

/**
 * Build physical-page-anchored prompt text (`[PDF_PAGE_k]`) with smart econ token budget truncation (PRD 四.3):
 * - Chinese <= 30,000 chars, English <= 22,000 words (scalable by budgetScale, e.g., 0.6 on 400 retry)
 * - Priority: first 3 pages -> conclusion page -> econ keyword pages -> remaining non-ref pages
 * - Excludes pure reference pages & lengthy proof appendices when over budget
 */
export function buildPromptTextWithBudget(
  docPages: DocumentPages,
  langHint?: LanguageCode,
  budgetScale = 1.0
): PromptTextBudgetResult {
  const pages = docPages.pages || [];
  const allText = pages.map((p) => p.text).join('\n');
  const language = langHint || detectLanguage(allText);
  const maxUnits = Math.max(
    1000,
    Math.floor((language === 'zh' ? ZH_CHAR_BUDGET : EN_WORD_BUDGET) * budgetScale)
  );

  const pageUnits = pages.map((p) => countBudgetUnits(p.text, language));
  const totalUnits = pageUnits.reduce((acc, v) => acc + v, 0);

  if (totalUnits <= maxUnits) {
    const promptText = pages.map((p) => `[PDF_PAGE_${p.page_num}]\n${p.text}`).join('\n\n');
    return {
      promptText,
      language,
      includedPages: pages.map((p) => p.page_num),
      truncated_info: null,
    };
  }

  // Classify references & proof appendices
  let refStarted = false;
  const isRef = new Array<boolean>(pages.length).fill(false);
  const isApp = new Array<boolean>(pages.length).fill(false);

  for (let i = 0; i < pages.length; i++) {
    if (i >= Math.floor(pages.length * 0.5) && REFERENCE_HEADING_REGEX.test(pages[i].text)) {
      refStarted = true;
    }
    if (isLikelyProofAppendix(pages[i], i, pages.length)) {
      isApp[i] = true;
    }
    if ((refStarted && !isApp[i] && !CONCLUSION_HEADING_REGEX.test(pages[i].text)) || isLikelyReferencePage(pages[i], i, pages.length)) {
      isRef[i] = true;
    }
  }

  const selected = new Set<number>();
  let usedUnits = 0;

  const tryAdd = (idx: number): boolean => {
    if (idx < 0 || idx >= pages.length || selected.has(idx)) return false;
    const u = pageUnits[idx];
    if (usedUnits + u > maxUnits && selected.size > 0) return false;
    selected.add(idx);
    usedUnits += u;
    return true;
  };

  // Priority 1: First 3 pages (title / abstract / intro)
  for (let i = 0; i < Math.min(3, pages.length); i++) {
    tryAdd(i);
  }

  // Priority 2: Conclusion page(s) (last page matching conclusion heading, or last non-ref/non-appendix page)
  let conclusionIdx = -1;
  for (let i = pages.length - 1; i >= 3; i--) {
    if (!isRef[i] && !isApp[i] && CONCLUSION_HEADING_REGEX.test(pages[i].text)) {
      conclusionIdx = i;
      break;
    }
  }
  if (conclusionIdx === -1) {
    for (let i = pages.length - 1; i >= 3; i--) {
      if (!isRef[i] && !isApp[i]) {
        conclusionIdx = i;
        break;
      }
    }
  }
  if (conclusionIdx >= 0) {
    tryAdd(conclusionIdx);
    if (conclusionIdx + 1 < pages.length && !isRef[conclusionIdx + 1] && !isApp[conclusionIdx + 1]) {
      tryAdd(conclusionIdx + 1);
    }
  }

  // Priority 3: Pages hitting econ empirical keywords (sorted by score desc, then order asc)
  const keywordCandidates: Array<{ idx: number; score: number }> = [];
  for (let i = 3; i < pages.length; i++) {
    if (selected.has(i) || isRef[i] || isApp[i]) continue;
    const score = scoreEconKeywords(pages[i].text);
    if (score > 0) {
      keywordCandidates.push({ idx: i, score });
    }
  }
  keywordCandidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
  for (const cand of keywordCandidates) {
    tryAdd(cand.idx);
  }

  // Priority 4: Remaining non-reference, non-appendix pages in document order
  for (let i = 0; i < pages.length; i++) {
    if (selected.has(i) || isRef[i] || isApp[i]) continue;
    tryAdd(i);
  }

  const orderedIdxs = Array.from(selected).sort((a, b) => a - b);
  const includedPages = orderedIdxs.map((i) => pages[i].page_num);
  const promptText = orderedIdxs
    .map((i) => `[PDF_PAGE_${pages[i].page_num}]\n${pages[i].text}`)
    .join('\n\n');

  const truncated_info: TruncatedInfo | null =
    orderedIdxs.length < pages.length
      ? {
          covered_pages: orderedIdxs.length,
          total_pages: pages.length,
          label: `长文已裁剪（覆盖 ${orderedIdxs.length}/${pages.length} 页）`,
        }
      : null;

  return { promptText, language, includedPages, truncated_info };
}

let pdfjsReadyPromise: Promise<typeof import('pdfjs-dist')> | null = null;

async function getPdfJs(): Promise<typeof import('pdfjs-dist')> {
  if (!pdfjsReadyPromise) {
    pdfjsReadyPromise = (async () => {
      const pdfjsLib = await import('pdfjs-dist');
      const workerMod = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerMod.default;
      return pdfjsLib;
    })();
  }
  return pdfjsReadyPromise;
}

/**
 * Extract 1-indexed physical page texts from an uploaded PDF ArrayBuffer using local bundled pdf.js worker.
 * Isolates encrypted, corrupted, and scanned (< 200 valid chars) PDFs without crashing caller (PRD P0-08 / AC-08).
 */
export async function extractPdfFromBuffer(
  buffer: ArrayBuffer,
  docId: string
): Promise<PdfExtractResult> {
  try {
    const bytes = new Uint8Array(buffer);
    // Quick magic-header sanity check (still lets pdfjs validate structure)
    if (bytes.byteLength < 8) {
      return {
        ok: false,
        validCharCount: 0,
        language: 'zh',
        errorCode: 'CORRUPTED_PDF',
        errorMessage: 'PDF 文件为空或已损坏（已单篇隔离跳过）',
      };
    }

    const pdfjsLib = await getPdfJs();
    const loadingTask = pdfjsLib.getDocument({
      data: bytes,
      useSystemFonts: true,
      disableFontFace: true,
    });
    const pdf = await loadingTask.promise;
    const pageCount = pdf.numPages;
    const pages: PageSlice[] = [];
    let allText = '';

    for (let p = 1; p <= pageCount; p++) {
      const page = await pdf.getPage(p);
      const textContent = await page.getTextContent();
      const parts: string[] = [];
      for (const item of textContent.items) {
        if ('str' in item) {
          parts.push(item.str);
          if (item.hasEOL) parts.push('\n');
          else parts.push(' ');
        }
      }
      const pageText = parts
        .join('')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      pages.push({ page_num: p, text: pageText });
      allText += '\n' + pageText;
    }

    await pdf.destroy();

    const validCharCount = countValidChars(allText);
    const language = detectLanguage(allText);

    if (validCharCount < MIN_VALID_CHAR_COUNT) {
      return {
        ok: false,
        validCharCount,
        language,
        errorCode: 'SCANNED_PDF',
        errorMessage: `疑似纯图片扫描件（仅检出 ${validCharCount} 个有效字符 < 200），已单篇隔离跳过`,
      };
    }

    return {
      ok: true,
      docPages: {
        doc_id: docId,
        page_count: pageCount,
        pages,
      },
      validCharCount,
      language,
    };
  } catch (err) {
    const errObj = err as { name?: string; message?: string };
    const name = errObj?.name || '';
    const msg = errObj?.message || '';
    if (name === 'PasswordException' || /password|encrypted/i.test(msg)) {
      return {
        ok: false,
        validCharCount: 0,
        language: 'zh',
        errorCode: 'ENCRYPTED_PDF',
        errorMessage: '加密受保护的 PDF 无法读取文本层，已单篇隔离跳过',
      };
    }
    if (
      name === 'InvalidPDFException' ||
      name === 'FormatError' ||
      name === 'MissingPDFException' ||
      /invalid pdf|corrupt|xref|stream/i.test(msg)
    ) {
      return {
        ok: false,
        validCharCount: 0,
        language: 'zh',
        errorCode: 'CORRUPTED_PDF',
        errorMessage: 'PDF 文件结构损坏或格式无效，已单篇隔离跳过',
      };
    }
    return {
      ok: false,
      validCharCount: 0,
      language: 'zh',
      errorCode: 'UNKNOWN_ERROR',
      errorMessage: `PDF 解析异常（已单篇隔离跳过）：${msg || name || '未知错误'}`,
    };
  }
}
