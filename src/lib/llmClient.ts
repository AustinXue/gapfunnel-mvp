import { buildPromptTextWithBudget } from './pdfExtractor';
import { maskApiKey } from './proxyGuard';
import type {
  ByokSettings,
  DocumentPages,
  FindingDirection,
  GapType,
  LanguageCode,
  PaperEvidence,
  ResearchGap,
  TopicProposal,
  UserConstraints,
  VerifiedQuote,
} from './types';
import { verifyQuoteAgainstPages } from './verifier';

export type LlmErrorCode =
  | 'AUTH_ERROR'
  | 'BILLING_ERROR'
  | 'RATE_LIMIT'
  | 'CONTEXT_LENGTH'
  | 'CORS_ERROR'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'PARSE_ERROR'
  | 'SERVER_ERROR'
  | 'HTTP_ERROR';

export class LlmClientError extends Error {
  code: LlmErrorCode;
  status?: number;
  constructor(code: LlmErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'LlmClientError';
    this.code = code;
    this.status = status;
  }
}

export interface LlmCallOptions {
  timeoutMs?: number;
  retryDelaysMs?: [number, number];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onRateLimit429?: () => void;
}

export const DEFAULT_PAPER_TIMEOUT_MS = 45_000;
export const DEFAULT_RETRY_DELAYS_MS: [number, number] = [2_000, 5_000];

export function sanitizeErrorMessage(rawMsg: string, apiKey?: string): string {
  return maskApiKey(rawMsg, apiKey);
}

/**
 * Tolerant JSON extraction from LLM outputs (handles markdown code blocks & surrounding text).
 */
export function extractJsonFromText(raw: string): unknown {
  const trimmed = (raw || '').trim();
  if (!trimmed) throw new LlmClientError('PARSE_ERROR', '模型返回空响应');

  // 1. Direct parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Markdown ```json ... ``` fence
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }

  // 3. Outermost balanced {...} or [...]
  const firstObj = trimmed.indexOf('{');
  const firstArr = trimmed.indexOf('[');
  let start = -1;
  let end = -1;
  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    start = firstObj;
    end = trimmed.lastIndexOf('}');
  } else if (firstArr !== -1) {
    start = firstArr;
    end = trimmed.lastIndexOf(']');
  }

  if (start !== -1 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      // continue
    }
  }

  throw new LlmClientError('PARSE_ERROR', '无法从模型响应中解析有效 JSON');
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LlmClientError('ABORTED', '已取消当前任务'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new LlmClientError('ABORTED', '已取消当前任务'));
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeEndpointUrl(baseUrl: string): string {
  const clean = (baseUrl || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  return `${clean}/chat/completions`;
}

/**
 * Low-level OpenAI-compatible chat completion call with:
 * - Direct vs /api/llm-proxy dual-track routing
 * - Per-call timeout (default 45s) + external AbortSignal
 * - 429 & 5xx exponential backoff retries (2s -> 5s, 2 retries)
 * - Clean classification of 401/402/400-context/CORS/network errors + API key redaction
 */
export async function callChatCompletion(
  settings: ByokSettings,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  options: LlmCallOptions = {}
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PAPER_TIMEOUT_MS;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  const targetUrl = normalizeEndpointUrl(settings.baseUrl);
  const apiKey = (settings.apiKey || '').trim();

  if (!apiKey) {
    throw new LlmClientError('AUTH_ERROR', '未配置 API Key，请先在右上角「模型设置」中填写');
  }

  const payload = {
    model: settings.model || 'deepseek-chat',
    temperature: 0.2,
    messages,
  };

  const maxAttempts = 1 + retryDelays.length; // initial + 2 retries
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new LlmClientError('ABORTED', '任务已被用户取消');
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const resp = settings.useProxy
        ? await fetchFn('./api/llm-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetUrl, apiKey, payload }),
            signal: controller.signal,
          })
        : await fetchFn(targetUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });

      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);

      if (resp.ok) {
        const data = (await resp.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          throw new LlmClientError('PARSE_ERROR', '模型返回内容为空');
        }
        return content;
      }

      const errText = sanitizeErrorMessage(await resp.text().catch(() => ''), apiKey);

      if (resp.status === 401 || resp.status === 403) {
        throw new LlmClientError(
          'AUTH_ERROR',
          `API Key 鉴权失败（HTTP ${resp.status}），请检查密钥与模型权限`,
          resp.status
        );
      }
      if (resp.status === 402) {
        throw new LlmClientError(
          'BILLING_ERROR',
          '账户余额不足或额度已耗尽（HTTP 402），已保留此前成功解析的文献',
          402
        );
      }
      if (
        resp.status === 400 &&
        /context_length|maximum context|too many tokens|token limit|exceed/i.test(errText)
      ) {
        throw new LlmClientError('CONTEXT_LENGTH', `上下文超限：${errText.slice(0, 160)}`, 400);
      }

      if (resp.status === 429) {
        options.onRateLimit429?.();
        if (attempt < retryDelays.length) {
          await sleepWithAbort(retryDelays[attempt], options.signal);
          continue;
        }
        throw new LlmClientError('RATE_LIMIT', '触发接口限流（HTTP 429），多次退避重试仍失败', 429);
      }

      if (resp.status >= 500) {
        if (attempt < retryDelays.length) {
          await sleepWithAbort(retryDelays[attempt], options.signal);
          continue;
        }
        throw new LlmClientError(
          'SERVER_ERROR',
          `模型网关服务端错误（HTTP ${resp.status}）：${errText.slice(0, 140)}`,
          resp.status
        );
      }

      throw new LlmClientError(
        'HTTP_ERROR',
        `请求失败（HTTP ${resp.status}）：${errText.slice(0, 160)}`,
        resp.status
      );
    } catch (err) {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);

      if (err instanceof LlmClientError) throw err;
      if (options.signal?.aborted) {
        throw new LlmClientError('ABORTED', '任务已被用户取消');
      }
      if (timedOut) {
        throw new LlmClientError('TIMEOUT', `单次请求超时（超过 ${Math.round(timeoutMs / 1000)}s）`);
      }

      const rawMsg = sanitizeErrorMessage((err as Error)?.message || String(err), apiKey);
      // Detect browser CORS / network errors
      if (
        err instanceof TypeError &&
        /failed to fetch|networkerror|load failed|cors/i.test(rawMsg)
      ) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          throw new LlmClientError('NETWORK_ERROR', '网络连接已断开，已保留此前成功的文献');
        }
        if (!settings.useProxy) {
          throw new LlmClientError(
            'CORS_ERROR',
            '浏览器跨域请求被拦截（CORS）或网络不可达，请在「模型设置」中开启同源代理或切换支持 CORS 的网关'
          );
        }
        throw new LlmClientError('NETWORK_ERROR', `网络请求失败：${rawMsg}`);
      }

      throw new LlmClientError('NETWORK_ERROR', `请求异常：${rawMsg}`);
    }
  }

  throw new LlmClientError('NETWORK_ERROR', '请求失败');
}

/**
 * Concurrency queue with dynamic 429 downgrade to concurrency=1 and ETA calculation (PRD P0-08 / P1-01).
 */
export interface ConcurrentQueueProgress {
  done: number;
  total: number;
  currentLabel: string;
  effectiveConcurrency: number;
  etaSeconds: number | null;
  downgradedTo1: boolean;
}

export async function runConcurrentQueue<T, R>(
  items: T[],
  getLabel: (item: T) => string,
  worker: (item: T, helpers: { notify429: () => void }) => Promise<R>,
  options: {
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (p: ConcurrentQueueProgress) => void;
    onItemDone?: (item: T, result: R) => void;
    onConcurrencyDowngrade?: (newConcurrency: number) => void;
  } = {}
): Promise<R[]> {
  const total = items.length;
  const results = new Array<R>(total);
  if (total === 0) return results;

  let effectiveConcurrency = Math.max(1, Math.min(5, options.concurrency ?? 3));
  let consecutive429 = 0;
  let downgradedTo1 = false;
  let nextIndex = 0;
  let completed = 0;
  let totalCompletedDurationMs = 0;
  let activeCount = 0;

  const computeEta = (): number | null => {
    if (completed === 0) return null;
    const avgMs = totalCompletedDurationMs / completed;
    const remaining = Math.max(0, total - completed);
    const batchesLeft = Math.ceil(remaining / effectiveConcurrency);
    return Math.max(1, Math.round((avgMs * batchesLeft) / 1000));
  };

  return new Promise<R[]>((resolve, reject) => {
    let rejected = false;

    const launchNext = () => {
      if (rejected) return;
      if (options.signal?.aborted) {
        rejected = true;
        reject(new LlmClientError('ABORTED', '任务已被用户取消'));
        return;
      }
      if (completed === total) {
        resolve(results);
        return;
      }

      while (activeCount < effectiveConcurrency && nextIndex < total) {
        const idx = nextIndex++;
        const item = items[idx];
        const label = getLabel(item);
        activeCount++;

        options.onProgress?.({
          done: completed,
          total,
          currentLabel: label,
          effectiveConcurrency,
          etaSeconds: computeEta(),
          downgradedTo1,
        });

        const startedAt = Date.now();
        let saw429ThisItem = false;

        worker(item, {
          notify429: () => {
            saw429ThisItem = true;
            consecutive429++;
            if (consecutive429 >= 2 && effectiveConcurrency > 1) {
              effectiveConcurrency = 1;
              downgradedTo1 = true;
              options.onConcurrencyDowngrade?.(1);
            }
          },
        })
          .then((res) => {
            if (rejected) return;
            if (!saw429ThisItem) consecutive429 = 0;
            results[idx] = res;
            activeCount--;
            completed++;
            totalCompletedDurationMs += Math.max(100, Date.now() - startedAt);
            options.onItemDone?.(item, res);
            options.onProgress?.({
              done: completed,
              total,
              currentLabel: label,
              effectiveConcurrency,
              etaSeconds: computeEta(),
              downgradedTo1,
            });
            launchNext();
          })
          .catch((err) => {
            if (rejected) return;
            rejected = true;
            reject(err);
          });
      }
    };

    launchNext();
  });
}

// ============================================================================
// Step 2: Single Paper 9-Field Extraction + Deterministic 3-Tier Verification
// ============================================================================

function safeField(val: unknown): string {
  const s = typeof val === 'string' ? val.trim() : '';
  return s || '原文未报告';
}

function normalizeDirection(val: unknown): FindingDirection {
  const s = String(val || '').toLowerCase().trim();
  if (s === 'positive' || s === 'negative' || s === 'insignificant' || s === 'heterogeneous' || s === 'descriptive') {
    return s;
  }
  return 'heterogeneous';
}

export interface ExtractPaperMeta {
  doc_id: string;
  file_name: string;
  title?: string;
  authors?: string;
  year?: number;
  language?: LanguageCode;
}

export async function extractSinglePaperEvidence(
  meta: ExtractPaperMeta,
  docPages: DocumentPages,
  settings: ByokSettings,
  options: LlmCallOptions = {}
): Promise<PaperEvidence> {
  const runExtraction = async (budgetScale: number): Promise<PaperEvidence> => {
    const budget = buildPromptTextWithBudget(docPages, meta.language, budgetScale);
    const lang = meta.language || budget.language;

    const systemPrompt = `你是严谨的经管/社科实证研究助理。请严格基于用户提供的论文物理分页文本（每页以 [PDF_PAGE_k] 标注物理页码 k）抽取经管 9 字段证据矩阵与 4–8 条原文引证锚点。
输出必须为合法 JSON 对象（不要输出任何 Markdown 解释文字），字段如下：
{
  "citation_label": "作者 (年份)",
  "year": 2025,
  "research_question": "...",
  "x_variable_and_measure": "...",
  "y_variable": "...",
  "data_and_sample": "...",
  "identification_strategy": "...",
  "method_tags": ["DID"|"IV"|"面板FE"|"OLS"|"理论或综述"|"其他"],
  "core_findings": "...",
  "finding_direction": "positive"|"negative"|"insignificant"|"heterogeneous"|"descriptive",
  "mechanism_and_heterogeneity": "...",
  "author_limitations": "...",
  "verified_quotes": [
    {
      "field": "core_findings"|"x_variable_and_measure"|"data_and_sample"|"mechanism_and_heterogeneity"|"author_limitations",
      "page_num": 1,
      "verbatim_quote": "必须逐字复制自 [PDF_PAGE_k] 原文，中文>=12字，英文>=6词，严禁改写或编造",
      "zh_gloss": ${lang === 'en' ? '"英文原文的简明中文要点释义"' : 'null'}
    }
  ]
}
铁律：
1. 若论文原文未报告某字段，必须填 "原文未报告"，严禁编造或留空。
2. page_num 必须是 [PDF_PAGE_k] 中的物理页整数 k，不得使用印刷页码。
3. verbatim_quote 必须逐字照抄原文（中文>=8字，纯英文>=4词）；${
      lang === 'zh' ? '中文文献 zh_gloss 必须为 null。' : '英文文献 zh_gloss 必须提供简明中文释义。'
    }`;

    const userPrompt = `文献编号：${meta.doc_id}
文件名：${meta.file_name}
${meta.title ? `标题提示：${meta.title}\n` : ''}语种：${lang}
以下是带物理页锚点的论文正文：
${budget.promptText}`;

    let parsedObj: Record<string, unknown> | null = null;
    let lastParseErr: unknown = null;

    for (let parseTry = 0; parseTry < 2; parseTry++) {
      const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content:
            parseTry === 0
              ? userPrompt
              : `${userPrompt}\n\n【格式纠偏】：上一次返回不是合法 JSON，请仅输出纯 JSON 对象，不要包含注释或多余文字。`,
        },
      ];
      const raw = await callChatCompletion(settings, msgs, options);
      try {
        const obj = extractJsonFromText(raw);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsedObj = obj as Record<string, unknown>;
          break;
        }
        throw new LlmClientError('PARSE_ERROR', '返回 JSON 不是对象');
      } catch (e) {
        lastParseErr = e;
        if (parseTry === 1) throw e;
      }
    }

    if (!parsedObj) {
      throw lastParseErr || new LlmClientError('PARSE_ERROR', 'JSON 解析失败');
    }

    const rawQuotes = Array.isArray(parsedObj.verified_quotes) ? parsedObj.verified_quotes : [];
    const verifiedQuotes: VerifiedQuote[] = rawQuotes.slice(0, 8).map((item, idx) => {
      const q = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const pageNum = Number.parseInt(String(q.page_num ?? 0), 10);
      const verbatim = typeof q.verbatim_quote === 'string' ? q.verbatim_quote.trim() : '';
      const check = verifyQuoteAgainstPages(verbatim, pageNum, docPages);
      return {
        quote_id: `${meta.doc_id}_Q${idx + 1}`,
        field: typeof q.field === 'string' && q.field.trim() ? q.field.trim() : 'core_findings',
        doc_id: meta.doc_id,
        page_num: Number.isFinite(pageNum) && pageNum > 0 ? pageNum : 1,
        verbatim_quote: verbatim || '原文未报告',
        zh_gloss:
          lang === 'en' && typeof q.zh_gloss === 'string' && q.zh_gloss.trim()
            ? q.zh_gloss.trim()
            : null,
        verified_status: check.verified_status,
        matched_page_num: check.matched_page_num,
        match_tier: check.match_tier,
        highlight_range: check.highlightRange,
      };
    });

    const methodTagsRaw = Array.isArray(parsedObj.method_tags) ? parsedObj.method_tags : [];
    const methodTags = methodTagsRaw
      .map((x) => String(x || '').trim())
      .filter(Boolean);

    const parsedYear = Number.parseInt(String(parsedObj.year ?? meta.year ?? 2025), 10);

    return {
      doc_id: meta.doc_id,
      citation_label:
        safeField(parsedObj.citation_label) !== '原文未报告'
          ? safeField(parsedObj.citation_label)
          : `${meta.authors || meta.file_name.replace(/\.pdf$/i, '')} (${meta.year || 2025})`,
      language: lang,
      year: Number.isFinite(parsedYear) && parsedYear >= 1900 && parsedYear <= 2035 ? parsedYear : 2025,
      research_question: safeField(parsedObj.research_question),
      x_variable_and_measure: safeField(parsedObj.x_variable_and_measure),
      y_variable: safeField(parsedObj.y_variable),
      data_and_sample: safeField(parsedObj.data_and_sample),
      identification_strategy: safeField(parsedObj.identification_strategy),
      method_tags: methodTags.length > 0 ? methodTags : ['其他'],
      core_findings: safeField(parsedObj.core_findings),
      finding_direction: normalizeDirection(parsedObj.finding_direction),
      mechanism_and_heterogeneity: safeField(parsedObj.mechanism_and_heterogeneity),
      author_limitations: safeField(parsedObj.author_limitations),
      manual_review_status: 'unreviewed',
      truncated_info: budget.truncated_info,
      verified_quotes: verifiedQuotes,
      file_name: meta.file_name,
    };
  };

  try {
    return await runExtraction(1.0);
  } catch (err) {
    // Retry once with 60% token budget if context_length_exceeded (PRD 四.3.2)
    if (err instanceof LlmClientError && err.code === 'CONTEXT_LENGTH') {
      return await runExtraction(0.6);
    }
    throw err;
  }
}

// ============================================================================
// Step 3 & Step 4: Closed Quote-ID Whitelist Sanitization & Corrective Retry
// ============================================================================

export function normalizeQuoteId(raw: string): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-]+/g, '_');
}

const VALID_GAP_TYPES = new Set<GapType>([
  'conflict',
  'sample_blank',
  'method_limit',
  'mechanism_blackbox',
  'timeliness_shift',
]);

export interface GapSanitizeResult {
  validGaps: ResearchGap[];
  violations: string[];
  droppedCount: number;
}

/**
 * Closed quote_id whitelist intersection + reverse calibration of related_doc_ids & contrast_sides (PRD 五.2 / R2-02).
 */
export function sanitizeAndValidateGaps(
  rawGaps: unknown[],
  allowedDocIds: Set<string>,
  quoteWhitelist: Map<string, VerifiedQuote>
): GapSanitizeResult {
  const validGaps: ResearchGap[] = [];
  const violations: string[] = [];
  let droppedCount = 0;

  rawGaps.forEach((item, idx) => {
    if (!item || typeof item !== 'object') {
      droppedCount++;
      violations.push(`第 ${idx + 1} 条缺口格式非法`);
      return;
    }
    const g = item as Record<string, unknown>;
    const gapId = typeof g.gap_id === 'string' && g.gap_id.trim() ? g.gap_id.trim() : `GAP_BYOK_${idx + 1}`;
    const gapTypeRaw = String(g.gap_type || '').trim() as GapType;
    const gapType: GapType = VALID_GAP_TYPES.has(gapTypeRaw) ? gapTypeRaw : 'method_limit';

    // 1. Normalize & intersect quote_ids with closed whitelist
    const rawQids = Array.isArray(g.quote_ids) ? g.quote_ids : [];
    const cleanQids: string[] = [];
    const seenQ = new Set<string>();
    for (const rq of rawQids) {
      const nq = normalizeQuoteId(String(rq || ''));
      const found = quoteWhitelist.get(nq);
      if (found && allowedDocIds.has(found.doc_id) && !seenQ.has(found.quote_id)) {
        seenQ.add(found.quote_id);
        cleanQids.push(found.quote_id);
      }
    }

    // 2. Reverse-calibrate related_doc_ids strictly from whitelisted quotes
    const calibratedDocSet = new Set<string>();
    for (const qid of cleanQids) {
      const q = quoteWhitelist.get(normalizeQuoteId(qid));
      if (q && allowedDocIds.has(q.doc_id)) calibratedDocSet.add(q.doc_id);
    }
    const relatedDocs = Array.from(calibratedDocSet);

    if (cleanQids.length === 0) {
      droppedCount++;
      violations.push(`${gapId}: quote_ids 经白名单清洗后为空（存在幽灵或越权引文 ID）`);
      return;
    }
    if (relatedDocs.length < 2) {
      droppedCount++;
      violations.push(`${gapId}: 有效支撑文献仅 ${relatedDocs.length} 篇（必须 >= 2 篇）`);
      return;
    }

    // 3. Reverse-calibrate contrast_sides for conflict gaps
    let contrastSides = null;
    if (gapType === 'conflict') {
      const cs = (g.contrast_sides && typeof g.contrast_sides === 'object'
        ? g.contrast_sides
        : null) as Record<string, unknown> | null;
      const sideADocs = Array.isArray(cs?.side_a_docs)
        ? Array.from(new Set(cs!.side_a_docs.map((d) => String(d).trim()).filter((d) => calibratedDocSet.has(d))))
        : [];
      const sideBDocs = Array.isArray(cs?.side_b_docs)
        ? Array.from(new Set(cs!.side_b_docs.map((d) => String(d).trim()).filter((d) => calibratedDocSet.has(d))))
        : [];
      if (sideADocs.length < 1 || sideBDocs.length < 1) {
        droppedCount++;
        violations.push(`${gapId}: conflict 型缺口正反双边校验不通过（立场 A=${sideADocs.length} 篇，立场 B=${sideBDocs.length} 篇）`);
        return;
      }
      contrastSides = {
        side_a_label: safeField(cs?.side_a_label),
        side_a_docs: sideADocs,
        side_b_label: safeField(cs?.side_b_label),
        side_b_docs: sideBDocs,
      };
    }

    validGaps.push({
      gap_id: gapId,
      gap_type: gapType,
      title: safeField(g.title),
      description: safeField(g.description),
      related_doc_ids: relatedDocs,
      contrast_sides: contrastSides,
      quote_ids: cleanQids,
      user_note: '',
    });
  });

  return { validGaps, violations, droppedCount };
}

export interface TopicSanitizeResult {
  validTopics: TopicProposal[];
  violations: string[];
  droppedCount: number;
}

export function sanitizeAndValidateTopics(
  rawTopics: unknown[],
  selectedGapIds: Set<string>,
  allowedDocIds: Set<string>,
  quoteWhitelist: Map<string, VerifiedQuote>
): TopicSanitizeResult {
  const validTopics: TopicProposal[] = [];
  const violations: string[] = [];
  let droppedCount = 0;

  rawTopics.forEach((item, idx) => {
    if (!item || typeof item !== 'object') {
      droppedCount++;
      violations.push(`第 ${idx + 1} 张选题卡格式非法`);
      return;
    }
    const t = item as Record<string, unknown>;
    const topicId =
      typeof t.topic_id === 'string' && t.topic_id.trim() ? t.topic_id.trim() : `TOPIC_BYOK_${idx + 1}`;

    // Intersect quote_ids with closed whitelist
    const rawQids = Array.isArray(t.quote_ids) ? t.quote_ids : [];
    const cleanQids: string[] = [];
    const seenQ = new Set<string>();
    for (const rq of rawQids) {
      const nq = normalizeQuoteId(String(rq || ''));
      const found = quoteWhitelist.get(nq);
      if (found && allowedDocIds.has(found.doc_id) && !seenQ.has(found.quote_id)) {
        seenQ.add(found.quote_id);
        cleanQids.push(found.quote_id);
      }
    }

    // Intersect linked_gap_ids with selectedGapIds
    const rawGaps = Array.isArray(t.linked_gap_ids) ? t.linked_gap_ids : [];
    const cleanGaps = Array.from(
      new Set(rawGaps.map((g) => String(g || '').trim()).filter((g) => selectedGapIds.has(g)))
    );

    const ed = (t.empirical_design && typeof t.empirical_design === 'object'
      ? t.empirical_design
      : {}) as Record<string, unknown>;
    const fa = (t.feasibility_assessment && typeof t.feasibility_assessment === 'object'
      ? t.feasibility_assessment
      : {}) as Record<string, unknown>;

    const pubData = Array.isArray(fa.suggested_public_data)
      ? fa.suggested_public_data.map((x) => String(x || '').trim()).filter(Boolean)
      : [];

    const missing: string[] = [];
    if (cleanQids.length === 0) missing.push('有效 quote_ids 为空');
    if (cleanGaps.length === 0) missing.push('linked_gap_ids 未命中已选缺口');
    if (pubData.length === 0) missing.push('缺少具名公开数据源');
    if (!String(ed.identification_strategy || '').trim()) missing.push('缺少识别策略');
    if (!String(t.title_zh || '').trim()) missing.push('缺少中文题目');

    if (missing.length > 0) {
      droppedCount++;
      violations.push(`${topicId}: ${missing.join('；')}`);
      return;
    }

    const rawRating = String(fa.rating || '中').trim();
    const rating: '高' | '中' | '低' = rawRating === '高' || rawRating === '低' ? rawRating : '中';

    validTopics.push({
      topic_id: topicId,
      title_zh: safeField(t.title_zh),
      title_en: safeField(t.title_en),
      research_question: safeField(t.research_question),
      empirical_design: {
        y_var: safeField(ed.y_var),
        x_measure: safeField(ed.x_measure),
        identification_strategy: safeField(ed.identification_strategy),
        mechanisms: safeField(ed.mechanisms),
        heterogeneity: safeField(ed.heterogeneity),
      },
      feasibility_assessment: {
        rating,
        suggested_public_data: pubData,
        endogeneity_and_review_risks: safeField(fa.endogeneity_and_review_risks),
        mitigation_plan: safeField(fa.mitigation_plan),
      },
      linked_gap_ids: cleanGaps,
      quote_ids: cleanQids,
      matched_constraint_tags: Array.isArray(t.matched_constraint_tags)
        ? t.matched_constraint_tags.map((x) => String(x).trim()).filter(Boolean)
        : [],
      is_starred: false,
    });
  });

  return { validTopics, violations, droppedCount };
}

function buildQuoteWhitelist(docs: PaperEvidence[]): {
  allowedDocIds: Set<string>;
  whitelistMap: Map<string, VerifiedQuote>;
  promptWhitelistText: string;
} {
  const allowedDocIds = new Set<string>();
  const whitelistMap = new Map<string, VerifiedQuote>();
  const lines: string[] = [];

  for (const d of docs) {
    allowedDocIds.add(d.doc_id);
    const verifiedFirst = [...(d.verified_quotes || [])].sort((a, b) => {
      if (a.verified_status === b.verified_status) return 0;
      return a.verified_status === 'verified' ? -1 : 1;
    });
    for (const q of verifiedFirst) {
      whitelistMap.set(normalizeQuoteId(q.quote_id), q);
      lines.push(
        `- ${q.quote_id} [${q.doc_id}, P.${q.matched_page_num ?? q.page_num}, ${q.verified_status}]: ${q.verbatim_quote.slice(0, 140)}`
      );
    }
  }

  return { allowedDocIds, whitelistMap, promptWhitelistText: lines.join('\n') };
}

/**
 * Step 3 BYOK gap mining with closed quote_id whitelist & 1x corrective retry (PRD 五.2).
 */
export async function mineResearchGapsWithLlm(
  docs: PaperEvidence[],
  constraints: UserConstraints,
  settings: ByokSettings,
  options: LlmCallOptions = {}
): Promise<{ gaps: ResearchGap[]; droppedCount: number; warning?: string }> {
  const { allowedDocIds, whitelistMap, promptWhitelistText } = buildQuoteWhitelist(docs);

  const docsSummary = docs
    .map(
      (d) =>
        `[${d.doc_id}] ${d.citation_label} | X=${d.x_variable_and_measure} | Y=${d.y_variable} | 方法=${d.identification_strategy} | 结论(${d.finding_direction})=${d.core_findings} | 机制=${d.mechanism_and_heterogeneity} | 局限=${d.author_limitations}`
    )
    .join('\n');

  const systemPrompt = `你是经管实证研究缺口挖掘专家。请严格基于用户提供的文献矩阵摘要与封闭引文白名单，交叉比对并输出 4–6 条结构化研究缺口（纯 JSON 对象 {"gaps": [...] }）。
每条缺口必须包含：
- gap_id: "GAP_01" 等唯一编号
- gap_type: 必须属于枚举 "conflict" | "sample_blank" | "method_limit" | "mechanism_blackbox" | "timeliness_shift"
- title: 精炼中文缺口标题
- description: 结合具体文献编号的交叉比对阐述
- related_doc_ids: 至少 2 篇来自白名单的 doc_id
- contrast_sides: 仅当 gap_type=="conflict" 时必填 {"side_a_label":"...","side_a_docs":["..."],"side_b_label":"...","side_b_docs":["..."]}，且双边均至少 1 篇；其余类型为 null
- quote_ids: 只能从给定白名单中挑选已有 quote_id，严禁捏造或修改 ID，且所选 quote_ids 必须覆盖 related_doc_ids 中的至少 2 篇文献`;

  const baseUserPrompt = `研究偏好（供参考）：方向=${constraints.research_interest || '未限定'}；偏好数据=${
    constraints.preferred_data.join('、') || '未限定'
  }；偏好方法=${constraints.preferred_methods.join('、') || '未限定'}

已选有效文献矩阵（共 ${docs.length} 篇）：
${docsSummary}

封闭引文白名单（只允许引用下列 quote_id）：
${promptWhitelistText}`;

  let lastResult: GapSanitizeResult = { validGaps: [], violations: [], droppedCount: 0 };

  for (let attempt = 0; attempt < 2; attempt++) {
    const userMsg =
      attempt === 0
        ? baseUserPrompt
        : `${baseUserPrompt}\n\n【白名单纠偏重试】：上次输出存在以下违规被拦截：\n${lastResult.violations.join(
            '\n'
          )}\n请严格只使用上述白名单中的 quote_id，确保每条缺口覆盖 >=2 篇有效文献，conflict 型正反双边均 >=1 篇，并仅返回纯 JSON。`;

    const raw = await callChatCompletion(
      settings,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMsg },
      ],
      options
    );
    const parsed = extractJsonFromText(raw) as { gaps?: unknown[] } | unknown[];
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.gaps) ? parsed.gaps : [];
    lastResult = sanitizeAndValidateGaps(arr, allowedDocIds, whitelistMap);

    if (lastResult.violations.length === 0 && lastResult.validGaps.length > 0) {
      return { gaps: lastResult.validGaps, droppedCount: 0 };
    }
  }

  return {
    gaps: lastResult.validGaps,
    droppedCount: lastResult.droppedCount,
    warning:
      lastResult.droppedCount > 0
        ? `已按封闭引证白名单剔除 ${lastResult.droppedCount} 条引文/双边不达标缺口卡`
        : undefined,
  };
}

/**
 * Step 4 BYOK topic generation with closed quote_id whitelist & 1x corrective retry (PRD 五.2).
 */
export async function generateTopicsWithLlm(
  docs: PaperEvidence[],
  selectedGaps: ResearchGap[],
  gapNotes: Record<string, string>,
  constraints: UserConstraints,
  settings: ByokSettings,
  options: LlmCallOptions = {},
  excludeTitles: string[] = []
): Promise<{ topics: TopicProposal[]; droppedCount: number; warning?: string }> {
  const { allowedDocIds, whitelistMap, promptWhitelistText } = buildQuoteWhitelist(docs);
  const selectedGapIdSet = new Set(selectedGaps.map((g) => g.gap_id));

  const gapsText = selectedGaps
    .map(
      (g) =>
        `[${g.gap_id} · ${g.gap_type}] ${g.title}\n阐述：${g.description}\n支撑文献：${g.related_doc_ids.join(
          ','
        )}\n用户个人备注：${gapNotes[g.gap_id] || g.user_note || '无'}`
    )
    .join('\n\n');

  const systemPrompt = `你是经管实证论文开题导师。请基于选定研究缺口、用户备注与研究约束，生成 3–5 张高度可落地的经管实证选题建议卡（纯 JSON 对象 {"topics": [...] }）。
每张卡片必须包含全部 4 模块：
{
  "topic_id": "TOPIC_01",
  "title_zh": "中文参考题目",
  "title_en": "English Reference Title",
  "research_question": "一句话核心研究问题",
  "empirical_design": {
    "y_var": "被解释变量 Y",
    "x_measure": "核心解释变量 X 及具体测度",
    "identification_strategy": "具名计量方法与识别思路（如处理组/对照组、工具变量构造等）",
    "mechanisms": "独立机制检验路径",
    "heterogeneity": "独立异质性分组维度"
  },
  "feasibility_assessment": {
    "rating": "高"|"中"|"低",
    "suggested_public_data": ["至少1个具名公开数据源，如CSMAR/CFPS/中国统计年鉴等"],
    "endogeneity_and_review_risks": "潜在审稿质疑与内生性风险",
    "mitigation_plan": "具体稳健性/应对方案"
  },
  "linked_gap_ids": ["仅限用户勾选的 gap_id"],
  "quote_ids": ["仅限白名单中已有的 quote_id，至少 1 条"],
  "matched_constraint_tags": ["命中的用户偏好数据/方法标签"]
}`;

  const excludeHint =
    excludeTitles.length > 0
      ? `\n请勿重复以下已生成的选题方向：\n${excludeTitles.map((t) => `- ${t}`).join('\n')}`
      : '';

  const baseUserPrompt = `用户研究约束：
- 研究方向：${constraints.research_interest || '未限定'}
- 偏好数据源：${constraints.preferred_data.join('、') || '未限定'}
- 偏好识别方法：${constraints.preferred_methods.join('、') || '未限定'}

已选定研究缺口（linked_gap_ids 必须仅从中选取）：
${gapsText}

封闭引文白名单（quote_ids 必须仅从中选取）：
${promptWhitelistText}${excludeHint}`;

  let lastResult: TopicSanitizeResult = { validTopics: [], violations: [], droppedCount: 0 };

  for (let attempt = 0; attempt < 2; attempt++) {
    const userMsg =
      attempt === 0
        ? baseUserPrompt
        : `${baseUserPrompt}\n\n【白名单与结构纠偏重试】：上次输出存在以下违规：\n${lastResult.violations.join(
            '\n'
          )}\n请严格修正所有违规项，确保每张卡 quote_ids 均在白名单内、linked_gap_ids 均在已选缺口内、含具名公开数据源与完整实证设计，仅返回纯 JSON。`;

    const raw = await callChatCompletion(
      settings,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMsg },
      ],
      options
    );
    const parsed = extractJsonFromText(raw) as { topics?: unknown[] } | unknown[];
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.topics) ? parsed.topics : [];
    lastResult = sanitizeAndValidateTopics(arr, selectedGapIdSet, allowedDocIds, whitelistMap);

    if (lastResult.violations.length === 0 && lastResult.validTopics.length > 0) {
      return { topics: lastResult.validTopics, droppedCount: 0 };
    }
  }

  return {
    topics: lastResult.validTopics,
    droppedCount: lastResult.droppedCount,
    warning:
      lastResult.droppedCount > 0
        ? `已按封闭引证白名单剔除 ${lastResult.droppedCount} 张不达标选题卡`
        : undefined,
  };
}
