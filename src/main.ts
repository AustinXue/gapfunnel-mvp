import './styles.css';
import {
  buildSingleTopicMarkdown,
  GAP_TYPE_NAMES,
  generateEvidenceCSV,
  generateMemoMarkdown,
  REVIEW_STATUS_NAMES,
} from './lib/exporter';
import {
  matchOfflineGaps,
  rankOfflineTopics,
  rotateTopicsPreservingStarred,
  scoreTopicConstraints,
} from './lib/gapMatcher';
import {
  extractSinglePaperEvidence,
  generateTopicsWithLlm,
  LlmClientError,
  mineResearchGapsWithLlm,
  runConcurrentQueue,
  sanitizeErrorMessage,
} from './lib/llmClient';
import { extractPdfFromBuffer } from './lib/pdfExtractor';
import {
  clearAllLocalPdfPages,
  clearByokApiKey,
  clearWorkspaceStorage,
  deleteLocalPdfPages,
  getLocalPdfPages,
  loadByokSettings,
  loadWorkspace,
  saveByokSettings,
  saveLocalPdfPages,
  saveWorkspace,
} from './lib/storage';
import type {
  ByokSettings,
  CatalogData,
  CatalogItem,
  DocumentPages,
  ExtractionDocStatus,
  FindingDirection,
  GapType,
  LocalPdfMeta,
  ManualReviewStatus,
  PaperEvidence,
  PersistedWorkspace,
  PresetEvidenceData,
  ResearchGap,
  RunMode,
  TopicProposal,
  UserConstraints,
  VerifiedQuote,
} from './lib/types';
import { verifyQuoteAgainstPages } from './lib/verifier';

const PROXY_AVAILABLE = String(import.meta.env.VITE_PROXY_AVAILABLE ?? 'true') !== 'false';

const DATA_OPTIONS = ['上市公司年报', 'CFPS/CHIP微观调查', '在线招聘数据', '城市面板'];
const METHOD_OPTIONS = ['DID', 'IV', '面板FE', '任务暴露指数测度'];

const GAP_BADGE_CLS: Record<GapType, string> = {
  conflict: 'badge-red',
  sample_blank: 'badge-blue',
  method_limit: 'badge-amber',
  mechanism_blackbox: 'badge-violet',
  timeliness_shift: 'badge-green',
};

const DIR_LABELS: Record<FindingDirection, { name: string; cls: string }> = {
  positive: { name: '↑ 正向显著', cls: 'badge-green' },
  negative: { name: '↓ 负向显著', cls: 'badge-red' },
  insignificant: { name: '≈ 不显著/平缓', cls: 'badge-gray' },
  heterogeneous: { name: '⇅ 条件异质性', cls: 'badge-amber' },
  descriptive: { name: '○ 描述/测度', cls: 'badge-blue' },
};

const REVIEW_BADGE_CLS: Record<ManualReviewStatus, string> = {
  unreviewed: 'badge-gray',
  confirmed: 'badge-green',
  flagged: 'badge-red',
};

interface AppState {
  catalogData: CatalogData | null;
  presetData: PresetEvidenceData | null;
  pagesCache: Map<string, DocumentPages>;

  mode: RunMode;
  step: 1 | 2 | 3 | 4;
  maxCompletedStep: number;
  stale: { 2: boolean; 3: boolean; 4: boolean };
  constraintUpdatedBanner: boolean;
  narrowDismissed: boolean;

  activePackId: string | null;
  selectedSampleIds: Set<string>;
  localFiles: LocalPdfMeta[];
  onlyShowDemo24: boolean;
  catalogSeries: string;
  catalogSearch: string;
  constraintsOpen: boolean;
  constraints: UserConstraints;

  matrixView: 'compact' | 'full';
  matrixLang: string;
  matrixMethod: string;
  matrixSearch: string;
  expandedRows: Set<string>;
  matrixCheckedIds: Set<string>;
  manualReview: Record<string, ManualReviewStatus>;

  byokEvidenceByDoc: Record<string, PaperEvidence>;
  byokGaps: ResearchGap[];
  byokTopics: TopicProposal[];

  gapFilter: string;
  selectedGapIds: Set<string>;
  gapNotes: Record<string, string>;

  displayedTopicIds: string[];
  topicRotationOffset: number;
  starredTopicIds: Set<string>;
  exportOnlyStarred: boolean;

  isBusy: boolean;
  busyStage: 'extract' | 'gaps' | 'topics' | null;
  progress: {
    done: number;
    total: number;
    current: string;
    etaSeconds: number | null;
    effectiveConcurrency: number;
    downgradedTo1: boolean;
    items: ExtractionDocStatus[];
  };
  runId: number;
  activeController: AbortController | null;
  lastActionTs: number;

  byok: ByokSettings;
  quickExportOpen: boolean;
  drawerMode: 'none' | 'evidence' | 'settings';
  currentQuote: VerifiedQuote | null;
  evidenceDrawerLoading: boolean;
  evidencePageText: string | null;
  evidenceVerifyDetail: {
    status: 'verified' | 'unverified';
    tier: 'L1' | 'L2' | 'L3';
    matchedPage: number | null;
    highlightRange: { start: number; end: number } | null;
    reason?: string;
  } | null;
  modal: {
    title: string;
    desc: string;
    buttons: Array<{ label: string; primary?: boolean; onClick?: () => void }>;
  } | null;
}

const state: AppState = {
  catalogData: null,
  presetData: null,
  pagesCache: new Map(),

  mode: 'demo',
  step: 1,
  maxCompletedStep: 0,
  stale: { 2: false, 3: false, 4: false },
  constraintUpdatedBanner: false,
  narrowDismissed: false,

  activePackId: null,
  selectedSampleIds: new Set(),
  localFiles: [],
  onlyShowDemo24: true,
  catalogSeries: 'ALL',
  catalogSearch: '',
  constraintsOpen: false,
  constraints: { research_interest: '', preferred_data: [], preferred_methods: [] },

  matrixView: 'compact',
  matrixLang: 'ALL',
  matrixMethod: 'ALL',
  matrixSearch: '',
  expandedRows: new Set(),
  matrixCheckedIds: new Set(),
  manualReview: {},

  byokEvidenceByDoc: {},
  byokGaps: [],
  byokTopics: [],

  gapFilter: 'ALL',
  selectedGapIds: new Set(),
  gapNotes: {},

  displayedTopicIds: [],
  topicRotationOffset: 0,
  starredTopicIds: new Set(),
  exportOnlyStarred: false,

  isBusy: false,
  busyStage: null,
  progress: {
    done: 0,
    total: 0,
    current: '',
    etaSeconds: null,
    effectiveConcurrency: 3,
    downgradedTo1: false,
    items: [],
  },
  runId: 0,
  activeController: null,
  lastActionTs: 0,

  byok: loadByokSettings(),
  quickExportOpen: false,
  drawerMode: 'none',
  currentQuote: null,
  evidenceDrawerLoading: false,
  evidencePageText: null,
  evidenceVerifyDetail: null,
  modal: null,
};

function escapeHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (m) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m] || m)
  );
}

function toast(msg: string, type: '' | 'ok' | 'warn' = ''): void {
  const safe = sanitizeErrorMessage(msg, state.byok.apiKey);
  let wrap = document.getElementById('toastWrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'toastWrap';
    wrap.className = 'toast-wrap';
    document.body.appendChild(wrap);
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`.trim();
  el.textContent = safe;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function debounceAction(): boolean {
  const now = Date.now();
  if (now - state.lastActionTs < 300) return false;
  state.lastActionTs = now;
  return true;
}

function persistState(): void {
  const snapshot: PersistedWorkspace = {
    active_mode: state.mode,
    step: state.step,
    maxCompletedStep: state.maxCompletedStep,
    stale: { ...state.stale },
    constraintUpdatedBanner: state.constraintUpdatedBanner,
    activePackId: state.activePackId,
    selectedSampleIds: Array.from(state.selectedSampleIds),
    localFiles: state.localFiles,
    onlyShowDemo24: state.onlyShowDemo24,
    constraints: state.constraints,
    matrixView: state.matrixView,
    matrixCheckedIds: Array.from(state.matrixCheckedIds),
    manualReview: state.manualReview,
    byokEvidenceByDoc: state.byokEvidenceByDoc,
    byokGaps: state.byokGaps,
    selectedGapIds: Array.from(state.selectedGapIds),
    gapNotes: state.gapNotes,
    byokTopics: state.byokTopics,
    displayedTopicIds: state.displayedTopicIds,
    topicRotationOffset: state.topicRotationOffset,
    starredTopicIds: Array.from(state.starredTopicIds),
    exportOnlyStarred: state.exportOnlyStarred,
  };
  saveWorkspace(snapshot);
}

function restorePersistedState(): void {
  const saved = loadWorkspace();
  if (!saved) return;
  state.mode = saved.active_mode === 'byok' ? 'byok' : 'demo';
  state.step = saved.step >= 1 && saved.step <= 4 ? saved.step : 1;
  state.maxCompletedStep = saved.maxCompletedStep || 0;
  state.stale = saved.stale || { 2: false, 3: false, 4: false };
  state.constraintUpdatedBanner = Boolean(saved.constraintUpdatedBanner);
  state.activePackId = saved.activePackId || null;
  state.selectedSampleIds = new Set(saved.selectedSampleIds || []);
  state.localFiles = Array.isArray(saved.localFiles) ? saved.localFiles : [];
  state.onlyShowDemo24 = typeof saved.onlyShowDemo24 === 'boolean' ? saved.onlyShowDemo24 : state.mode === 'demo';
  state.constraints = saved.constraints || { research_interest: '', preferred_data: [], preferred_methods: [] };
  state.matrixView = saved.matrixView === 'full' ? 'full' : 'compact';
  state.matrixCheckedIds = new Set(saved.matrixCheckedIds || []);
  state.manualReview = saved.manualReview || {};
  state.byokEvidenceByDoc = saved.byokEvidenceByDoc || {};
  state.byokGaps = saved.byokGaps || [];
  state.selectedGapIds = new Set(saved.selectedGapIds || []);
  state.gapNotes = saved.gapNotes || {};
  state.byokTopics = saved.byokTopics || [];
  state.displayedTopicIds = saved.displayedTopicIds || [];
  state.topicRotationOffset = saved.topicRotationOffset || 0;
  state.starredTopicIds = new Set(saved.starredTopicIds || []);
  state.exportOnlyStarred = Boolean(saved.exportOnlyStarred);
}

// ============================================================================
// Lazy 3-tier Data Loaders (AC-01: catalog.json only on first paint)
// ============================================================================

async function loadCatalog(): Promise<CatalogData> {
  if (state.catalogData) return state.catalogData;
  const resp = await fetch('./data/catalog.json');
  if (!resp.ok) throw new Error(`加载 catalog.json 失败（HTTP ${resp.status}）`);
  const data = (await resp.json()) as CatalogData;
  state.catalogData = data;
  return data;
}

async function ensurePresetEvidenceLoaded(): Promise<PresetEvidenceData> {
  if (state.presetData) return state.presetData;
  const resp = await fetch('./data/preset-evidence.json');
  if (!resp.ok) throw new Error(`加载 preset-evidence.json 失败（HTTP ${resp.status}）`);
  const data = (await resp.json()) as PresetEvidenceData;
  state.presetData = data;
  return data;
}

async function loadDocumentPages(docId: string): Promise<DocumentPages | null> {
  if (state.pagesCache.has(docId)) return state.pagesCache.get(docId)!;
  if (docId.startsWith('LOCAL_')) {
    const localPages = await getLocalPdfPages(docId);
    if (localPages) state.pagesCache.set(docId, localPages);
    return localPages;
  }
  const resp = await fetch(`./data/pages/${encodeURIComponent(docId)}.json`);
  if (!resp.ok) return null;
  const data = (await resp.json()) as DocumentPages;
  state.pagesCache.set(docId, data);
  return data;
}

// ============================================================================
// Helpers: Evidence / Quote Index / Doc Counts
// ============================================================================

function getActiveDocIds(): string[] {
  const sampleIds = Array.from(state.selectedSampleIds);
  const readyLocalIds = state.localFiles.filter((f) => f.status === 'ready').map((f) => f.doc_id);
  return state.mode === 'byok' ? [...sampleIds, ...readyLocalIds] : sampleIds;
}

function totalSelectedCount(): number {
  return getActiveDocIds().length;
}

function getEvidenceByDocId(docId: string): PaperEvidence | null {
  if (state.mode === 'byok' && state.byokEvidenceByDoc[docId]) {
    return state.byokEvidenceByDoc[docId];
  }
  if (state.presetData?.evidenceByDoc[docId]) {
    return state.presetData.evidenceByDoc[docId];
  }
  if (state.byokEvidenceByDoc[docId]) {
    return state.byokEvidenceByDoc[docId];
  }
  return null;
}

function buildQuoteIndex(): Record<string, VerifiedQuote> {
  const index: Record<string, VerifiedQuote> = {};
  const addFrom = (map?: Record<string, PaperEvidence>) => {
    if (!map) return;
    Object.values(map).forEach((ev) => {
      (ev.verified_quotes || []).forEach((q) => {
        index[q.quote_id] = q;
      });
    });
  };
  addFrom(state.presetData?.evidenceByDoc);
  addFrom(state.byokEvidenceByDoc);
  return index;
}

function getCurrentGaps(): ResearchGap[] {
  if (state.mode === 'byok' && state.byokGaps.length > 0) {
    return state.byokGaps;
  }
  if (state.presetData) {
    return matchOfflineGaps(state.presetData.gapPool, state.matrixCheckedIds, buildQuoteIndex());
  }
  return [];
}

function getCurrentDisplayedTopics(): TopicProposal[] {
  if (state.mode === 'byok' && state.byokTopics.length > 0) {
    return state.byokTopics.map((t) => ({
      ...t,
      is_starred: state.starredTopicIds.has(t.topic_id),
    }));
  }
  if (!state.presetData) return [];
  const quoteIdx = buildQuoteIndex();
  const byId = new Map(state.presetData.topicPool.map((t) => [t.topic_id, t]));
  return state.displayedTopicIds
    .map((id) => {
      const t = byId.get(id);
      if (!t) return null;
      const prunedQuotes = (t.quote_ids || []).filter((qid) => {
        const q = quoteIdx[qid];
        return q && state.matrixCheckedIds.has(q.doc_id);
      });
      return {
        ...t,
        quote_ids: prunedQuotes.length > 0 ? prunedQuotes : t.quote_ids,
        matched_constraint_tags: scoreTopicConstraints(t, state.constraints),
        is_starred: state.starredTopicIds.has(t.topic_id),
      };
    })
    .filter((x): x is TopicProposal => x !== null);
}

// ============================================================================
// Actions & Transitions
// ============================================================================

function openModal(
  title: string,
  desc: string,
  buttons: Array<{ label: string; primary?: boolean; onClick?: () => void }>
): void {
  state.modal = { title, desc, buttons };
  render();
}

function closeModal(): void {
  state.modal = null;
  render();
}

function markUpstreamPapersChanged(): void {
  if (state.maxCompletedStep >= 2) {
    state.stale[2] = true;
    state.stale[3] = true;
    state.stale[4] = true;
  }
}

function markConstraintsChanged(): void {
  if (state.maxCompletedStep >= 3) state.constraintUpdatedBanner = true;
  if (state.maxCompletedStep >= 4) state.stale[4] = true;
  persistState();
}

function switchMode(newMode: RunMode): void {
  if (state.mode === newMode || state.isBusy) return;
  state.mode = newMode;
  if (newMode === 'demo') {
    let removed = 0;
    const cat = state.catalogData?.catalog || [];
    for (const id of Array.from(state.selectedSampleIds)) {
      const item = cat.find((c) => c.doc_id === id);
      if (!item || !item.has_preparsed_evidence) {
        state.selectedSampleIds.delete(id);
        removed++;
      }
    }
    state.onlyShowDemo24 = true;
    toast(
      removed > 0
        ? `已切回免Key演示模式，已暂存 ${removed} 篇需BYOK文献与本地PDF（切回BYOK可继续）`
        : '已切回免Key演示模式（24篇预解析样本开箱即用）'
    );
  } else {
    state.onlyShowDemo24 = false;
    toast('已切换至 BYOK 实时模式：可勾选全部可读样本并拖拽上传本地 PDF', 'ok');
  }
  persistState();
  render();
}

function selectPresetPack(packId: string): void {
  const pack = state.catalogData?.presetPacks.find((p) => p.id === packId);
  if (!pack) return;
  const applyPack = async (clearLocal: boolean) => {
    if (clearLocal) {
      for (const f of state.localFiles) {
        await deleteLocalPdfPages(f.doc_id);
      }
      state.localFiles = [];
    }
    state.activePackId = packId;
    state.selectedSampleIds = new Set(pack.docIds);
    markUpstreamPapersChanged();
    persistState();
    toast(`已一键载入「${pack.name}」（${pack.count} 篇真实样本）`, 'ok');
    render();
  };

  if (state.localFiles.length > 0) {
    openModal(
      '当前已有本地上传 PDF',
      `你已添加 ${state.localFiles.length} 篇本地 PDF。载入「${pack.name}」时希望清空本地文件还是保留并追加？`,
      [
        { label: '取消' },
        { label: '保留本地并追加', onClick: () => void applyPack(false) },
        { label: '替换并清空本地', primary: true, onClick: () => void applyPack(true) },
      ]
    );
  } else {
    void applyPack(false);
  }
}

function toggleSampleDoc(docId: string): void {
  const item = state.catalogData?.catalog.find((c) => c.doc_id === docId);
  if (!item || item.text_quality === 'unreadable') return;
  if (state.mode === 'demo' && !item.has_preparsed_evidence) {
    openModal(
      '该文献需 BYOK 实时解析',
      `「${item.doc_id}」不在免 Key 24 篇预解析演示集中，切换 BYOK 模式并填入 API Key 后即可基于分页切片实时抽取。`,
      [
        { label: '继续使用免 Key 样本' },
        {
          label: '去配置 BYOK',
          primary: true,
          onClick: () => {
            state.drawerMode = 'settings';
            render();
          },
        },
      ]
    );
    return;
  }

  if (state.selectedSampleIds.has(docId)) {
    state.selectedSampleIds.delete(docId);
  } else {
    if (totalSelectedCount() >= 30) {
      toast('单次上限 30 篇，当前还可添加 0 篇', 'warn');
      return;
    }
    state.selectedSampleIds.add(docId);
  }
  state.activePackId = null;
  markUpstreamPapersChanged();
  persistState();
  render();
}

async function handleLocalFiles(fileList: FileList | null): Promise<void> {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  if (state.mode === 'demo') {
    openModal(
      '本地 PDF 实时解析需要配置模型 API Key',
      '当前处于「免 Key 演示模式」。若需解析自备本地 PDF，请先配置 OpenAI 兼容 API Key 并切换至 BYOK 实时模式。',
      [
        { label: '继续使用免 Key 样本库' },
        {
          label: '去配置 BYOK',
          primary: true,
          onClick: () => {
            state.drawerMode = 'settings';
            render();
          },
        },
      ]
    );
    return;
  }

  let addedOk = 0;
  for (const f of files) {
    if (!f.name.toLowerCase().endsWith('.pdf')) {
      toast(`已拦截非 PDF 文件：${f.name}`, 'warn');
      continue;
    }
    const sizeMb = Number((f.size / (1024 * 1024)).toFixed(2));
    if (sizeMb > 25) {
      toast(`已拦截超 25MB 文件：${f.name}（${sizeMb} MB）`, 'warn');
      continue;
    }
    if (state.localFiles.some((x) => x.file_name === f.name)) {
      toast(`已跳过重复文件：${f.name}`, 'warn');
      continue;
    }
    const remainingSlots = 30 - totalSelectedCount();
    if (remainingSlots <= 0) {
      toast('单次上限 30 篇，当前还可添加 0 篇', 'warn');
      break;
    }

    const docId = `LOCAL_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const buf = await f.arrayBuffer();
    const res = await extractPdfFromBuffer(buf, docId);

    if (!res.ok || !res.docPages) {
      const statusMap: Record<string, LocalPdfMeta['status']> = {
        SCANNED_PDF: 'scanned',
        ENCRYPTED_PDF: 'encrypted',
        CORRUPTED_PDF: 'corrupted',
        UNKNOWN_ERROR: 'error',
      };
      state.localFiles.push({
        doc_id: docId,
        file_name: f.name,
        size_mb: sizeMb,
        page_count: 0,
        valid_char_count: res.validCharCount,
        language: res.language,
        status: statusMap[res.errorCode || 'UNKNOWN_ERROR'] || 'error',
        error_message: res.errorMessage || 'PDF 解析失败（已单篇隔离跳过）',
      });
      toast(`${f.name}：${res.errorMessage || '解析失败已隔离跳过'}`, 'warn');
      continue;
    }

    const saved = await saveLocalPdfPages(res.docPages);
    state.pagesCache.set(docId, res.docPages);
    if (saved.quotaExceeded) {
      toast('浏览器 IndexedDB 配额已满，已优雅降级仅保留结构化结果，刷新后查看本地原文需重选 PDF', 'warn');
    }
    state.localFiles.push({
      doc_id: docId,
      file_name: f.name,
      size_mb: sizeMb,
      page_count: res.docPages.page_count,
      valid_char_count: res.validCharCount,
      language: res.language,
      status: 'ready',
    });
    addedOk++;
  }

  if (addedOk > 0) {
    markUpstreamPapersChanged();
    toast(`已成功提取 ${addedOk} 篇本地 PDF 物理页文本`, 'ok');
  }
  persistState();
  render();
}

async function removeLocalFile(docId: string): Promise<void> {
  state.localFiles = state.localFiles.filter((f) => f.doc_id !== docId);
  state.matrixCheckedIds.delete(docId);
  delete state.byokEvidenceByDoc[docId];
  state.pagesCache.delete(docId);
  await deleteLocalPdfPages(docId);
  markUpstreamPapersChanged();
  persistState();
  toast('已移除本地 PDF 并同步清理 IndexedDB 分页缓存');
  render();
}

function handleLlmErrorWithGuidance(err: unknown, contextLabel: string): void {
  if (err instanceof LlmClientError && err.code === 'ABORTED') {
    toast('已取消当前请求');
    return;
  }
  const safeMsg = sanitizeErrorMessage((err as Error)?.message || String(err), state.byok.apiKey);
  if (err instanceof LlmClientError && err.code === 'CORS_ERROR') {
    if (PROXY_AVAILABLE) {
      openModal(
        '浏览器跨域（CORS）拦截',
        `${safeMsg}\n\n当前部署环境支持无状态同源转发代理 /api/llm-proxy（零日志、仅转发 HTTPS 标准端点），是否一键开启并重试？`,
        [
          { label: '切回免Key演示模式', onClick: () => switchMode('demo') },
          {
            label: '一键开启代理并保存',
            primary: true,
            onClick: () => {
              state.byok.useProxy = true;
              saveByokSettings(state.byok);
              toast('已开启无状态同源代理 /api/llm-proxy，请点击重试', 'ok');
              render();
            },
          },
        ]
      );
    } else {
      openModal(
        '纯静态托管跨域（CORS）引导',
        '当前为纯静态托管环境，不支持同源代理 /api/llm-proxy。请切换原生支持浏览器 CORS 的网关（DeepSeek / OpenAI / OpenRouter），或按 README 本地运行 npm run dev 启用代理。',
        [
          { label: '切回免Key演示模式', onClick: () => switchMode('demo') },
          {
            label: '去修改模型设置',
            primary: true,
            onClick: () => {
              state.drawerMode = 'settings';
              render();
            },
          },
        ]
      );
    }
    return;
  }

  toast(`${contextLabel}失败：${safeMsg}`, 'warn');
}

// ============================================================================
// Step 1 -> Step 2 (Demo lazy load OR BYOK concurrent queue)
// ============================================================================

async function goToStep2(forceRecompute = false, forceReextractDocIds: Set<string> = new Set()): Promise<void> {
  if (state.isBusy || !debounceAction()) return;
  const docIds = getActiveDocIds();
  if (docIds.length === 0) return;

  const needRun = forceRecompute || state.maxCompletedStep < 2 || state.stale[2] || forceReextractDocIds.size > 0;
  state.step = 2;

  if (!needRun) {
    persistState();
    render();
    return;
  }

  if (state.mode === 'demo') {
    try {
      await ensurePresetEvidenceLoaded();
      state.matrixCheckedIds = new Set(docIds.filter((id) => Boolean(state.presetData?.evidenceByDoc[id])));
      state.maxCompletedStep = Math.max(state.maxCompletedStep, 2);
      state.stale[2] = false;
      persistState();
      render();
    } catch (err) {
      toast(`加载演示数据失败：${(err as Error).message}`, 'warn');
    }
    return;
  }

  // BYOK Mode
  await ensurePresetEvidenceLoaded().catch(() => null);
  const toCallLlm: string[] = [];
  const reusedIds: string[] = [];

  for (const id of docIds) {
    const canReusePreset =
      !forceReextractDocIds.has(id) &&
      Boolean(state.presetData?.evidenceByDoc[id]) &&
      !state.byokEvidenceByDoc[id];
    const alreadyExtracted = !forceReextractDocIds.has(id) && Boolean(state.byokEvidenceByDoc[id]);

    if (canReusePreset) {
      state.byokEvidenceByDoc[id] = { ...state.presetData!.evidenceByDoc[id] };
      reusedIds.push(id);
    } else if (alreadyExtracted) {
      reusedIds.push(id);
    } else {
      toCallLlm.push(id);
    }
  }

  if (toCallLlm.length === 0) {
    state.matrixCheckedIds = new Set(docIds.filter((id) => Boolean(getEvidenceByDocId(id))));
    state.maxCompletedStep = Math.max(state.maxCompletedStep, 2);
    state.stale[2] = false;
    persistState();
    if (reusedIds.length > 0) toast(`已直接复用 ${reusedIds.length} 篇已解析证据矩阵（节省 Token）`, 'ok');
    render();
    return;
  }

  if (!state.byok.apiKey.trim()) {
    openModal(
      '需要配置 API Key',
      `共有 ${toCallLlm.length} 篇文献需要实时调用大模型抽取，请先在「模型设置」中填写 OpenAI 兼容 API Key（已有结果仍可只读查看与导出）。`,
      [
        { label: '切回免Key演示模式', onClick: () => switchMode('demo') },
        {
          label: '去填写 API Key',
          primary: true,
          onClick: () => {
            state.drawerMode = 'settings';
            render();
          },
        },
      ]
    );
    return;
  }

  const myRunId = ++state.runId;
  const controller = new AbortController();
  state.activeController = controller;
  state.isBusy = true;
  state.busyStage = 'extract';
  state.progress = {
    done: 0,
    total: toCallLlm.length,
    current: '正在准备并发抽取队列…',
    etaSeconds: null,
    effectiveConcurrency: state.byok.concurrency,
    downgradedTo1: false,
    items: toCallLlm.map((id) => {
      const c = state.catalogData?.catalog.find((x) => x.doc_id === id);
      const lf = state.localFiles.find((x) => x.doc_id === id);
      return {
        doc_id: id,
        label: c?.file_name || lf?.file_name || id,
        status: 'pending',
      };
    }),
  };
  render();

  let fatalError: LlmClientError | null = null;
  let successCount = reusedIds.length;

  try {
    await runConcurrentQueue(
      toCallLlm,
      (id) => {
        const c = state.catalogData?.catalog.find((x) => x.doc_id === id);
        const lf = state.localFiles.find((x) => x.doc_id === id);
        return c?.file_name || lf?.file_name || id;
      },
      async (docId, { notify429 }) => {
        if (fatalError) return null;
        const statusItem = state.progress.items.find((x) => x.doc_id === docId);
        if (statusItem) statusItem.status = 'running';
        render();

        const docPages = await loadDocumentPages(docId);
        if (!docPages) {
          if (statusItem) {
            statusItem.status = 'failed';
            statusItem.message = '未找到分页文本切片（请重新上传本地 PDF）';
          }
          return null;
        }
        const cat = state.catalogData?.catalog.find((x) => x.doc_id === docId);
        const lf = state.localFiles.find((x) => x.doc_id === docId);
        try {
          const ev = await extractSinglePaperEvidence(
            {
              doc_id: docId,
              file_name: cat?.file_name || lf?.file_name || `${docId}.pdf`,
              title: cat?.title,
              authors: cat?.authors,
              year: cat?.year,
              language: cat?.language || lf?.language,
            },
            docPages,
            state.byok,
            { signal: controller.signal, onRateLimit429: notify429 }
          );
          if (myRunId !== state.runId) return null;
          state.byokEvidenceByDoc[docId] = ev;
          successCount++;
          if (statusItem) statusItem.status = 'success';
          return ev;
        } catch (err) {
          if (err instanceof LlmClientError && ['AUTH_ERROR', 'BILLING_ERROR', 'CORS_ERROR', 'NETWORK_ERROR', 'ABORTED'].includes(err.code)) {
            fatalError = err;
            controller.abort();
            throw err;
          }
          // Single-paper isolation (PRD P0-08 / R1-07)
          if (statusItem) {
            statusItem.status = 'failed';
            statusItem.message = sanitizeErrorMessage((err as Error)?.message || '单篇抽取失败', state.byok.apiKey);
          }
          return null;
        }
      },
      {
        concurrency: state.byok.concurrency,
        signal: controller.signal,
        onProgress: (p) => {
          if (myRunId !== state.runId) return;
          state.progress.done = p.done;
          state.progress.total = p.total;
          state.progress.current = p.currentLabel;
          state.progress.etaSeconds = p.etaSeconds;
          state.progress.effectiveConcurrency = p.effectiveConcurrency;
          state.progress.downgradedTo1 = p.downgradedTo1;
          render();
        },
        onConcurrencyDowngrade: () => {
          toast('触发模型网关限流（429），已自动降并发至 1 保稳', 'warn');
        },
      }
    );
  } catch (err) {
    if (myRunId !== state.runId) return;
    handleLlmErrorWithGuidance(fatalError || err, '批量文献抽取');
  } finally {
    if (myRunId !== state.runId) return;
    state.isBusy = false;
    state.busyStage = null;
    state.activeController = null;
    const readyIds = docIds.filter((id) => Boolean(getEvidenceByDocId(id)));
    state.matrixCheckedIds = new Set(readyIds);
    if (readyIds.length > 0) {
      state.maxCompletedStep = Math.max(state.maxCompletedStep, 2);
      state.stale[2] = false;
    }
    if (successCount > 0 && !fatalError) {
      toast(`证据矩阵就绪：共 ${readyIds.length} 篇有效文献`, 'ok');
    }
    persistState();
    render();
  }
}

// ============================================================================
// Step 2 -> Step 3 (Offline subset match OR BYOK LLM gap mining)
// ============================================================================

async function goToStep3(forceRecompute = false): Promise<void> {
  if (state.isBusy || !debounceAction()) return;
  if (state.matrixCheckedIds.size < 2) return;

  const needRun = forceRecompute || state.maxCompletedStep < 3 || state.stale[3];
  state.step = 3;

  if (!needRun) {
    persistState();
    render();
    return;
  }

  if (state.mode === 'demo') {
    await ensurePresetEvidenceLoaded();
    const gaps = getCurrentGaps();
    state.selectedGapIds = new Set(Array.from(state.selectedGapIds).filter((gid) => gaps.some((g) => g.gap_id === gid)));
    if (state.selectedGapIds.size === 0 && gaps.length > 0) {
      state.selectedGapIds.add(gaps[0].gap_id);
    }
    state.maxCompletedStep = Math.max(state.maxCompletedStep, 3);
    state.stale[3] = false;
    state.constraintUpdatedBanner = false;
    persistState();
    render();
    return;
  }

  if (!state.byok.apiKey.trim()) {
    toast('未填写 API Key，无法实时挖掘缺口（已有结果可只读查看）', 'warn');
    state.drawerMode = 'settings';
    render();
    return;
  }

  const docs = Array.from(state.matrixCheckedIds)
    .map((id) => getEvidenceByDocId(id))
    .filter((d): d is PaperEvidence => d !== null);

  const myRunId = ++state.runId;
  const controller = new AbortController();
  state.activeController = controller;
  state.isBusy = true;
  state.busyStage = 'gaps';
  render();

  try {
    const res = await mineResearchGapsWithLlm(docs, state.constraints, state.byok, { signal: controller.signal });
    if (myRunId !== state.runId) return;
    state.byokGaps = res.gaps;
    state.selectedGapIds = new Set(res.gaps.length > 0 ? [res.gaps[0].gap_id] : []);
    state.maxCompletedStep = Math.max(state.maxCompletedStep, 3);
    state.stale[3] = false;
    state.constraintUpdatedBanner = false;
    if (res.warning) toast(res.warning, 'warn');
    else toast(`已完成跨篇缺口挖掘，共识别 ${res.gaps.length} 个合规缺口`, 'ok');
  } catch (err) {
    if (myRunId !== state.runId) return;
    handleLlmErrorWithGuidance(err, '跨篇研究缺口挖掘');
  } finally {
    if (myRunId === state.runId) {
      state.isBusy = false;
      state.busyStage = null;
      state.activeController = null;
      persistState();
      render();
    }
  }
}

// ============================================================================
// Step 3 -> Step 4 (Offline constraint scoring & rotation OR BYOK topic gen)
// ============================================================================

async function goToStep4(forceRecompute = false, isRegenerate = false): Promise<void> {
  if (state.isBusy || !debounceAction()) return;
  if (state.selectedGapIds.size === 0) return;

  const needRun = forceRecompute || isRegenerate || state.maxCompletedStep < 4 || state.stale[4];
  state.step = 4;

  if (!needRun) {
    persistState();
    render();
    return;
  }

  if (state.mode === 'demo') {
    await ensurePresetEvidenceLoaded();
    const candidates = rankOfflineTopics(
      state.presetData!.topicPool,
      state.selectedGapIds,
      state.constraints,
      buildQuoteIndex(),
      state.matrixCheckedIds
    );
    if (isRegenerate) {
      const rot = rotateTopicsPreservingStarred(
        candidates,
        state.displayedTopicIds,
        state.starredTopicIds,
        state.topicRotationOffset,
        4
      );
      state.displayedTopicIds = rot.nextDisplayedIds;
      state.topicRotationOffset = rot.nextOffset;
      if (rot.exhausted) {
        toast('演示模式该缺口备选选题已全部轮换，切换 BYOK 模式可无限实时生成', 'warn');
      } else {
        const pinnedCount = rot.nextDisplayedIds.filter((id) => state.starredTopicIds.has(id)).length;
        toast(`已保留 ${pinnedCount} 张已收藏选题置顶，轮换更新 ${rot.rotatedCount} 张新候选`, 'ok');
      }
    } else {
      const rot = rotateTopicsPreservingStarred(candidates, [], state.starredTopicIds, 0, 4);
      state.displayedTopicIds = rot.nextDisplayedIds;
      state.topicRotationOffset = rot.nextOffset;
    }
    state.maxCompletedStep = Math.max(state.maxCompletedStep, 4);
    state.stale[4] = false;
    persistState();
    render();
    return;
  }

  if (!state.byok.apiKey.trim()) {
    toast('未填写 API Key，无法实时生成新选题（已有结果可只读查看与导出）', 'warn');
    state.drawerMode = 'settings';
    render();
    return;
  }

  const docs = Array.from(state.matrixCheckedIds)
    .map((id) => getEvidenceByDocId(id))
    .filter((d): d is PaperEvidence => d !== null);
  const selGaps = getCurrentGaps().filter((g) => state.selectedGapIds.has(g.gap_id));
  const starredPinned = isRegenerate
    ? state.byokTopics.filter((t) => state.starredTopicIds.has(t.topic_id))
    : [];
  const excludeTitles = isRegenerate ? state.byokTopics.map((t) => t.title_zh) : [];

  const myRunId = ++state.runId;
  const controller = new AbortController();
  state.activeController = controller;
  state.isBusy = true;
  state.busyStage = 'topics';
  render();

  try {
    const res = await generateTopicsWithLlm(
      docs,
      selGaps,
      state.gapNotes,
      state.constraints,
      state.byok,
      { signal: controller.signal },
      excludeTitles
    );
    if (myRunId !== state.runId) return;
    const pinnedIds = new Set(starredPinned.map((t) => t.topic_id));
    const fresh = res.topics.filter((t) => !pinnedIds.has(t.topic_id));
    state.byokTopics = [...starredPinned, ...fresh];
    state.displayedTopicIds = state.byokTopics.map((t) => t.topic_id);
    state.maxCompletedStep = Math.max(state.maxCompletedStep, 4);
    state.stale[4] = false;
    if (res.warning) toast(res.warning, 'warn');
    else toast(`已生成 ${state.byokTopics.length} 张可落地经管实证选题卡片`, 'ok');
  } catch (err) {
    if (myRunId !== state.runId) return;
    handleLlmErrorWithGuidance(err, '实证选题生成');
  } finally {
    if (myRunId === state.runId) {
      state.isBusy = false;
      state.busyStage = null;
      state.activeController = null;
      persistState();
      render();
    }
  }
}

// ============================================================================
// Evidence Drawer (Real lazy pages/{doc_id}.json fetch + Deterministic 3-tier verification)
// ============================================================================

async function openEvidenceDrawer(quoteId: string): Promise<void> {
  const quote = buildQuoteIndex()[quoteId];
  if (!quote) {
    toast('未找到该引文锚点数据', 'warn');
    return;
  }
  state.drawerMode = 'evidence';
  state.currentQuote = quote;
  state.evidenceDrawerLoading = true;
  state.evidencePageText = null;
  state.evidenceVerifyDetail = null;
  render();

  const docPages = await loadDocumentPages(quote.doc_id);
  if (state.currentQuote?.quote_id !== quoteId) return; // stale click guard

  state.evidenceDrawerLoading = false;
  if (!docPages) {
    state.evidencePageText = null;
    state.evidenceVerifyDetail = {
      status: 'unverified',
      tier: 'L3',
      matchedPage: null,
      highlightRange: null,
      reason: '未找到该文献本地分页切片（若为刷新后本地 PDF 且配额降级，请重新上传查看原文）',
    };
    render();
    return;
  }

  const check = verifyQuoteAgainstPages(quote.verbatim_quote, quote.page_num, docPages);
  const targetPageNum = check.matched_page_num ?? quote.page_num;
  const pageObj = docPages.pages.find((p) => p.page_num === targetPageNum);
  state.evidencePageText = pageObj ? pageObj.text : null;
  state.evidenceVerifyDetail = {
    status: check.verified_status,
    tier: check.match_tier,
    matchedPage: check.matched_page_num,
    highlightRange: check.highlightRange,
    reason: check.reason,
  };
  render();

  setTimeout(() => {
    const mark = document.getElementById('evHighlightMark');
    if (mark) mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 60);
}

// ============================================================================
// Exports & Clipboard
// ============================================================================

function triggerDownload(content: string, mime: string, filename: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function copyText(text: string, msg: string): void {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(() => toast(msg, 'ok')).catch(() => fallbackCopy(text, msg));
  } else {
    fallbackCopy(text, msg);
  }
}

function fallbackCopy(text: string, msg: string): void {
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  toast(msg, 'ok');
}

function handleExportCSV(): void {
  if (state.maxCompletedStep < 2 || state.matrixCheckedIds.size === 0) {
    toast('请先完成 Step 2 并至少勾选 1 篇文献后再导出 CSV', 'warn');
    return;
  }
  const docs = Array.from(state.matrixCheckedIds)
    .map((id) => getEvidenceByDocId(id))
    .filter((d): d is PaperEvidence => d !== null);
  const csv = generateEvidenceCSV(docs);
  triggerDownload(csv, 'text/csv;charset=utf-8;', 'GapFunnel_文献证据矩阵_11列.csv');
  toast(`已导出完整 11 列 CSV（1 表头 + ${docs.length} 篇文献，UTF-8 BOM）`, 'ok');
}

function handleExportMarkdown(): void {
  if (state.maxCompletedStep < 4) {
    toast('完成 Step 4 选题生成后方可导出完整 Markdown 开题备忘录', 'warn');
    return;
  }
  const docs = Array.from(state.matrixCheckedIds)
    .map((id) => getEvidenceByDocId(id))
    .filter((d): d is PaperEvidence => d !== null);
  const gaps = getCurrentGaps().filter((g) => state.selectedGapIds.has(g.gap_id));
  const topics = getCurrentDisplayedTopics();
  if (state.exportOnlyStarred && topics.filter((t) => state.starredTopicIds.has(t.topic_id)).length === 0) {
    toast('你勾选了「仅导出已收藏选题」，但当前尚未收藏任何卡片', 'warn');
    return;
  }
  const md = generateMemoMarkdown({
    mode: state.mode,
    constraints: state.constraints,
    docs,
    gaps,
    gapNotes: state.gapNotes,
    topics,
    starredTopicIds: state.starredTopicIds,
    exportOnlyStarred: state.exportOnlyStarred,
    manualReview: state.manualReview,
    quoteIndex: buildQuoteIndex(),
  });
  triggerDownload(md, 'text/markdown;charset=utf-8;', 'GapFunnel_开题研究备忘录.md');
  toast('已导出完整 5 章节 Markdown 开题备忘录', 'ok');
}

async function resetWorkspace(): Promise<void> {
  state.activeController?.abort();
  state.isBusy = false;
  state.busyStage = null;
  state.step = 1;
  state.maxCompletedStep = 0;
  state.stale = { 2: false, 3: false, 4: false };
  state.constraintUpdatedBanner = false;
  state.activePackId = null;
  state.selectedSampleIds.clear();
  state.localFiles = [];
  state.constraints = { research_interest: '', preferred_data: [], preferred_methods: [] };
  state.matrixCheckedIds.clear();
  state.manualReview = {};
  state.expandedRows.clear();
  state.byokEvidenceByDoc = {};
  state.byokGaps = [];
  state.selectedGapIds.clear();
  state.gapNotes = {};
  state.byokTopics = [];
  state.displayedTopicIds = [];
  state.topicRotationOffset = 0;
  state.starredTopicIds.clear();
  state.exportOnlyStarred = false;
  state.pagesCache.clear();
  clearWorkspaceStorage();
  await clearAllLocalPdfPages();
  toast('已清空工作区并回收全部 IndexedDB 本地 PDF 缓存', 'ok');
  render();
}

// ============================================================================
// Rendering
// ============================================================================

function renderHighlightedPage(rawText: string, range: { start: number; end: number } | null): string {
  if (!range || range.start < 0 || range.end <= range.start || range.end > rawText.length) {
    return escapeHtml(rawText);
  }
  const before = escapeHtml(rawText.slice(0, range.start));
  const hit = escapeHtml(rawText.slice(range.start, range.end));
  const after = escapeHtml(rawText.slice(range.end));
  return `${before}<mark id="evHighlightMark">${hit}</mark>${after}`;
}

function renderStep1(): string {
  const cat = state.catalogData;
  if (!cat) {
    return `<section class="card"><p>正在加载 58 篇文献样本目录（catalog.json）…</p></section>`;
  }
  const totalSel = totalSelectedCount();
  const filteredCatalog = cat.catalog.filter((c: CatalogItem) => {
    if (state.onlyShowDemo24 && !c.has_preparsed_evidence) return false;
    if (state.catalogSeries !== 'ALL' && c.series !== state.catalogSeries) return false;
    if (state.catalogSearch.trim()) {
      const q = state.catalogSearch.trim().toLowerCase();
      if (!`${c.doc_id} ${c.title} ${c.authors} ${c.year}`.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const readableCount = cat.catalog.filter((c) => c.text_quality === 'ok').length;
  const unreadableCount = cat.catalog.length - readableCount;

  return `
    ${
      totalSel > 20
        ? `<div class="banner banner-amber"><span>⚠ 当前已选 <strong>${totalSel}</strong> 篇（超过推荐 20 篇），实时解析将增加耗时与 API 成本，建议分批（上限 30 篇）。</span></div>`
        : ''
    }

    <section class="card">
      <div class="section-head">
        <div>
          <h2 class="section-title">一键载入「AI 与就业」精选演示文献包（零配置新手推荐）</h2>
          <p class="section-sub">全部 24 篇绿标文献均已通过构建期物理页文本质检与 L1 原文核验，点击即可免 Key 完整走通 4 步漏斗。</p>
        </div>
        <span class="badge badge-green">已选 ${totalSel} / 30 篇</span>
      </div>
      <div class="pack-grid">
        ${cat.presetPacks
          .map(
            (p) => `
          <div class="pack-card ${state.activePackId === p.id ? 'selected' : ''}" data-action="select-pack" data-id="${p.id}">
            <div>
              <div class="pack-top">
                <span class="pack-name">${escapeHtml(p.name)}</span>
                <span class="badge badge-blue">${escapeHtml(p.badge)} · ${p.count}篇</span>
              </div>
              <p class="pack-desc">${escapeHtml(p.desc)}</p>
            </div>
            <div class="pack-foot">
              <span>${state.activePackId === p.id ? '✓ 当前已载入' : '点击一键载入此包 →'}</span>
              <span style="color:var(--text-muted);font-weight:400;">24篇真实物理页溯源</span>
            </div>
          </div>`
          )
          .join('')}
      </div>
    </section>

    <section class="card">
      <div class="section-head">
        <div>
          <h2 class="section-title">上传本地自备 PDF 文献 <span class="badge ${state.mode === 'byok' ? 'badge-green' : 'badge-gray'}">${
            state.mode === 'byok' ? 'BYOK实时解析已就绪（pdf.js本地worker）' : '切至BYOK模式启用实时解析'
          }</span></h2>
          <p class="section-sub">浏览器本地提取物理页文本（不上传服务器），单文件 ≤25MB；自动单篇隔离扫描件（&lt;200字符）、加密与损坏 PDF。</p>
        </div>
      </div>
      <div id="uploadZone" class="upload-zone">
        <div>
          <div style="font-weight:600;margin-bottom:2px;">拖拽本地 .pdf 至此，或点击右侧选择文件（支持与 58 篇样本库混选）</div>
          <div style="font-size:12px;color:var(--text-muted);">推荐单次 5–20 篇；混选时已预解析绿标文献自动复用省 Token（行内可点重抽）。</div>
        </div>
        <label class="btn btn-soft">
          ＋ 选择本地 PDF
          <input id="localPdfInput" type="file" multiple accept=".pdf" style="display:none;" />
        </label>
      </div>
      ${
        state.localFiles.length > 0
          ? `<div class="local-file-list">
              ${state.localFiles
                .map(
                  (f) => `
                <div class="local-file-row">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="badge ${f.status === 'ready' ? 'badge-violet' : 'badge-red'}">${
                      f.status === 'ready' ? `本地PDF · ${f.page_count}页` : '已单篇隔离跳过'
                    }</span>
                    <strong>${escapeHtml(f.file_name)}</strong>
                    <span style="color:var(--text-muted);font-size:12px;">${f.size_mb} MB · ${f.valid_char_count} 有效字符</span>
                    ${f.error_message ? `<span class="badge badge-red">${escapeHtml(f.error_message)}</span>` : ''}
                  </div>
                  <button class="btn btn-sm btn-ghost" style="color:var(--rose);" data-action="remove-local" data-id="${f.doc_id}">移除</button>
                </div>`
                )
                .join('')}
            </div>`
          : ''
      }
    </section>

    <section class="card">
      <div class="section-head">
        <div>
          <h2 class="section-title">课程「AI 与就业」完整样本库（共 ${cat.catalog.length} 篇 · ${readableCount} 篇可读 / ${unreadableCount} 篇不可读已禁用）</h2>
          <p class="section-sub">24 篇绿标支持免 Key 演示；其余 ${readableCount - 24} 篇灰标支持 BYOK 实时抽取；${unreadableCount} 篇扫描件/乱码篇目已构建期检出禁用。</p>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer;">
          <input id="onlyDemoToggle" type="checkbox" ${state.onlyShowDemo24 ? 'checked' : ''} />
          仅显示免 Key 可演示（24 篇）
        </label>
      </div>
      <div class="toolbar">
        <div class="toolbar-left">
          <div class="pill-tabs">
            ${['ALL', 'A', 'B', 'N', 'W']
              .map(
                (s) =>
                  `<button class="pill-tab ${state.catalogSeries === s ? 'active' : ''}" data-action="cat-series" data-val="${s}">${
                    s === 'ALL' ? '全部系列' : `${s} 系列`
                  }</button>`
              )
              .join('')}
          </div>
          <input id="catSearchInput" class="input" style="width:260px;" placeholder="搜索编号、篇名、作者或年份..." value="${escapeHtml(state.catalogSearch)}" />
        </div>
        <div class="toolbar-right" style="font-size:12.5px;color:var(--text-muted);">
          展示 ${filteredCatalog.length} 篇 · 已勾选样本库 ${state.selectedSampleIds.size} 篇
        </div>
      </div>
      <div class="table-wrap catalog-scroll">
        <table>
          <thead>
            <tr>
              <th style="width:42px;">选</th>
              <th style="width:68px;">编号</th>
              <th>篇名与作者</th>
              <th style="width:68px;">年份</th>
              <th style="width:62px;">语种</th>
              <th style="width:68px;">页数</th>
              <th style="width:140px;">质检分层</th>
            </tr>
          </thead>
          <tbody>
            ${filteredCatalog
              .map((c) => {
                const unreadable = c.text_quality === 'unreadable';
                const lockedDemo = state.mode === 'demo' && !c.has_preparsed_evidence;
                const checked = state.selectedSampleIds.has(c.doc_id);
                return `
                  <tr class="${unreadable || lockedDemo ? 'disabled-row' : ''}">
                    <td>
                      <input type="checkbox" data-action="toggle-sample" data-id="${c.doc_id}" ${checked ? 'checked' : ''} ${unreadable ? 'disabled' : ''} />
                    </td>
                    <td><strong>${c.doc_id}</strong></td>
                    <td>
                      <div style="font-weight:600;color:var(--text);">${escapeHtml(c.title)}</div>
                      <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(c.authors)}</div>
                    </td>
                    <td>${c.year}</td>
                    <td><span class="badge ${c.language === 'en' ? 'badge-blue' : 'badge-gray'}">${c.language === 'en' ? '英文' : '中文'}</span></td>
                    <td>${c.page_count} 页</td>
                    <td>
                      ${
                        unreadable
                          ? `<span class="badge badge-red" title="构建期质检有效字符不足或乱码率过高">无可用文本层</span>`
                          : c.has_preparsed_evidence
                          ? `<span class="badge badge-green">免Key可演示</span>`
                          : `<span class="badge badge-gray">需BYOK解析</span>`
                      }
                    </td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <div class="collapse-head" data-action="toggle-constraints">
        <div>
          <h2 class="section-title">研究兴趣与数据/方法约束（可选折叠，不填亦可直接运行）</h2>
          <p class="section-sub">仅修改此处绝不触发 Step 2 矩阵重抽；演示模式在 Step 4 按命中计分排序并高亮「命中约束」标签。</p>
        </div>
        <button class="btn btn-sm">${state.constraintsOpen ? '收起 ▲' : '展开设置 ▼'}</button>
      </div>
      ${
        state.constraintsOpen
          ? `<div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border);">
              <div class="form-group">
                <label class="form-label">一句话研究兴趣方向 / 关键词</label>
                <input id="interestInput" class="input" style="width:100%;" placeholder="例如：生成式AI对中国青年就业与技能溢价的影响" value="${escapeHtml(state.constraints.research_interest)}" />
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
                <div>
                  <label class="form-label">偏好公开数据源（多选）</label>
                  <div class="chip-group">
                    ${DATA_OPTIONS.map(
                      (d) =>
                        `<button class="filter-chip ${state.constraints.preferred_data.includes(d) ? 'selected' : ''}" data-action="toggle-constraint" data-field="preferred_data" data-val="${d}">${d}</button>`
                    ).join('')}
                  </div>
                </div>
                <div>
                  <label class="form-label">偏好计量识别方法（多选）</label>
                  <div class="chip-group">
                    ${METHOD_OPTIONS.map(
                      (m) =>
                        `<button class="filter-chip ${state.constraints.preferred_methods.includes(m) ? 'selected' : ''}" data-action="toggle-constraint" data-field="preferred_methods" data-val="${m}">${m}</button>`
                    ).join('')}
                  </div>
                </div>
              </div>
            </div>`
          : ''
      }
    </section>
  `;
}

function renderStep2(): string {
  if (state.isBusy && state.busyStage === 'extract') {
    const pct = state.progress.total > 0 ? Math.round((state.progress.done / state.progress.total) * 100) : 0;
    const etaLabel =
      state.progress.etaSeconds === null
        ? '预计耗时估算中…'
        : `预计剩余约 ${state.progress.etaSeconds} 秒（当前并发度 ${state.progress.effectiveConcurrency}）`;
    return `
      <section class="card" style="max-width:720px;margin:36px auto;padding:28px;">
        <h2 style="margin:0 0 8px;">正在逐篇抽取经管 9 字段证据矩阵…</h2>
        <p style="color:var(--text-muted);margin:0 0 12px;">
          已解析 <strong>${state.progress.done} / ${state.progress.total}</strong> 篇 · ${etaLabel}
          ${state.progress.downgradedTo1 ? '<span class="badge badge-amber" style="margin-left:6px;">429已自动降并发至1</span>' : ''}
        </p>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        <div style="font-size:12.5px;color:var(--text-secondary);margin:8px 0 14px;">当前处理：${escapeHtml(state.progress.current)}</div>
        <div style="max-height:200px;overflow-y:auto;border:1px solid var(--border);border-radius:6px;padding:8px 12px;margin-bottom:16px;font-size:12.5px;">
          ${state.progress.items
            .map(
              (it) =>
                `<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px dashed var(--border);">
                  <span>${escapeHtml(it.label)}</span>
                  <span class="badge ${
                    it.status === 'success'
                      ? 'badge-green'
                      : it.status === 'failed'
                      ? 'badge-red'
                      : it.status === 'running'
                      ? 'badge-blue'
                      : 'badge-gray'
                  }">${it.status === 'success' ? '完成' : it.status === 'failed' ? `失败:${escapeHtml(it.message || '')}` : it.status === 'running' ? '解析中…' : '排队中'}</span>
                </div>`
            )
            .join('')}
        </div>
        <div style="text-align:right;">
          <button class="btn" data-action="cancel-busy">取消当前解析（AbortController）</button>
        </div>
      </section>
    `;
  }

  const allDocIds = getActiveDocIds();
  const rows = allDocIds
    .map((id) => getEvidenceByDocId(id))
    .filter((r): r is PaperEvidence => r !== null)
    .filter((r) => {
      if (state.matrixLang !== 'ALL' && r.language !== state.matrixLang) return false;
      if (state.matrixMethod !== 'ALL' && !(r.method_tags || []).includes(state.matrixMethod)) return false;
      if (state.matrixSearch.trim()) {
        const q = state.matrixSearch.trim().toLowerCase();
        const blob = `${r.doc_id} ${r.citation_label} ${r.research_question} ${r.x_variable_and_measure} ${r.y_variable} ${r.core_findings}`.toLowerCase();
        if (!blob.includes(q)) return false;
      }
      return true;
    });

  const isFull = state.matrixView === 'full';
  const failedItems = state.progress.items.filter((it) => it.status === 'failed');

  return `
    ${
      state.stale[2]
        ? `<div class="banner banner-amber">
            <span>⚠ 上游 Step 1 文献清单已变更，当前保留上一版矩阵供对照。</span>
            <button class="btn btn-sm btn-primary" data-action="recompute-step2">按最新文献重抽矩阵</button>
          </div>`
        : ''
    }
    ${
      failedItems.length > 0
        ? `<div class="banner banner-rose">
            <span>⚠ ${failedItems.length} 篇文献单篇抽取失败已隔离跳过，其余 ${rows.length} 篇正常保留可用。</span>
            <button class="btn btn-sm" data-action="retry-failed-docs">重试失败篇目</button>
          </div>`
        : ''
    }
    <section class="card">
      <div class="section-head">
        <div>
          <h2 class="section-title">Step 2 · 经管实证文献证据矩阵（有效 ${rows.length} 篇 · 已勾选进入下游 ${state.matrixCheckedIds.size} 篇）</h2>
          <p class="section-sub">默认呈现「核心 5 列紧凑视图」适配 1280px 桌面阅读；可一键切换完整 9 列或点击来源徽章抽查物理页原文。</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <div class="pill-tabs">
            <button class="pill-tab ${!isFull ? 'active' : ''}" data-action="matrix-view" data-val="compact">核心 5 列紧凑视图</button>
            <button class="pill-tab ${isFull ? 'active' : ''}" data-action="matrix-view" data-val="full">完整 9 列视图</button>
          </div>
          <button class="btn btn-soft" data-action="export-csv" ${state.matrixCheckedIds.size === 0 ? 'disabled' : ''}>⬇ 导出完整 11 列 CSV</button>
        </div>
      </div>

      <div class="toolbar">
        <div class="toolbar-left">
          <select id="matrixLangSelect" class="select">
            <option value="ALL" ${state.matrixLang === 'ALL' ? 'selected' : ''}>全部语种</option>
            <option value="zh" ${state.matrixLang === 'zh' ? 'selected' : ''}>中文期刊</option>
            <option value="en" ${state.matrixLang === 'en' ? 'selected' : ''}>英文工作论文</option>
          </select>
          <select id="matrixMethodSelect" class="select">
            <option value="ALL" ${state.matrixMethod === 'ALL' ? 'selected' : ''}>全部识别方法</option>
            ${['DID', 'IV', '面板FE', 'OLS', 'RDD', '理论或综述', '其他']
              .map((m) => `<option value="${m}" ${state.matrixMethod === m ? 'selected' : ''}>${m}</option>`)
              .join('')}
          </select>
          <input id="matrixSearchInput" class="input" style="width:240px;" placeholder="检索变量、样本或结论关键词..." value="${escapeHtml(state.matrixSearch)}" />
        </div>
        <div class="toolbar-right" style="font-size:12.5px;color:var(--text-muted);">
          点击「人工核对」切换未核对 / 已核对 / 存疑
        </div>
      </div>

      <div class="table-wrap">
        <table class="${isFull ? '' : 'compact-matrix'}">
          <thead>
            <tr>
              <th style="width:36px;">选</th>
              <th style="min-width:155px;">① 文献标识</th>
              ${isFull ? '<th style="min-width:165px;">研究问题</th>' : ''}
              <th style="min-width:180px;">② 核心解释变量 X 及测度</th>
              <th style="min-width:145px;">③ 被解释变量 Y</th>
              ${isFull ? '<th style="min-width:160px;">数据来源与样本区间</th>' : ''}
              <th style="min-width:150px;">④ 识别策略与计量方法</th>
              <th style="min-width:245px;">⑤ 核心结论与原文引证</th>
              ${isFull ? '<th style="min-width:185px;">机制与异质性</th><th style="min-width:175px;">作者自述局限</th>' : ''}
              <th style="width:94px;">人工核对</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map((r) => {
                const checked = state.matrixCheckedIds.has(r.doc_id);
                const dir = DIR_LABELS[r.finding_direction] || DIR_LABELS.heterogeneous;
                const revKey: ManualReviewStatus = state.manualReview[r.doc_id] || r.manual_review_status || 'unreviewed';
                const exp = state.expandedRows.has(r.doc_id);
                return `
                  <tr>
                    <td><input type="checkbox" data-action="toggle-matrix-check" data-id="${r.doc_id}" ${checked ? 'checked' : ''} /></td>
                    <td>
                      <div style="font-weight:700;color:var(--primary);display:flex;align-items:center;gap:6px;">
                        ${escapeHtml(r.doc_id)}
                        ${
                          state.mode === 'byok'
                            ? `<button class="btn btn-sm btn-ghost" style="padding:1px 5px;font-size:11px;" title="强制调用BYOK实时重抽此篇" data-action="force-reextract" data-id="${r.doc_id}">↻重抽</button>`
                            : ''
                        }
                      </div>
                      <div style="font-size:12.5px;font-weight:600;">${escapeHtml(r.citation_label)}</div>
                      <div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap;">
                        <span class="badge ${r.language === 'en' ? 'badge-blue' : 'badge-gray'}">${r.language === 'en' ? 'EN' : 'ZH'}</span>
                        ${r.truncated_info ? `<span class="badge badge-amber">${escapeHtml(r.truncated_info.label)}</span>` : ''}
                        ${
                          !isFull
                            ? `<button class="btn btn-sm btn-ghost" style="padding:1px 6px;font-size:11px;" data-action="toggle-expand" data-id="${r.doc_id}">${
                                exp ? '收起4列▲' : '展开全部9列▼'
                              }</button>`
                            : ''
                        }
                      </div>
                    </td>
                    ${isFull ? `<td>${escapeHtml(r.research_question)}</td>` : ''}
                    <td>${escapeHtml(r.x_variable_and_measure)}</td>
                    <td>${escapeHtml(r.y_variable)}</td>
                    ${isFull ? `<td>${escapeHtml(r.data_and_sample)}</td>` : ''}
                    <td>
                      <div>${escapeHtml(r.identification_strategy)}</div>
                      <div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap;">
                        ${(r.method_tags || []).map((m) => `<span class="badge badge-gray">${escapeHtml(m)}</span>`).join('')}
                      </div>
                    </td>
                    <td>
                      <div style="margin-bottom:4px;"><span class="badge ${dir.cls}">${dir.name}</span></div>
                      <div>${escapeHtml(r.core_findings)}</div>
                      <div style="margin-top:6px;">
                        ${(r.verified_quotes || [])
                          .map(
                            (q) =>
                              `<button class="quote-chip" data-action="open-quote" data-id="${q.quote_id}">
                                <span class="dot" style="${q.verified_status === 'unverified' ? 'background:var(--rose);' : ''}"></span>
                                ${escapeHtml(q.doc_id)} · P.${q.matched_page_num ?? q.page_num}
                              </button>`
                          )
                          .join('')}
                      </div>
                    </td>
                    ${isFull ? `<td>${escapeHtml(r.mechanism_and_heterogeneity)}</td><td>${escapeHtml(r.author_limitations)}</td>` : ''}
                    <td>
                      <button class="badge ${REVIEW_BADGE_CLS[revKey]}" style="cursor:pointer;" data-action="cycle-review" data-id="${r.doc_id}">${REVIEW_STATUS_NAMES[revKey]}</button>
                    </td>
                  </tr>
                  ${
                    !isFull && exp
                      ? `<tr>
                          <td colspan="7" style="padding:0;">
                            <div class="expand-detail">
                              <div><strong>研究问题</strong>${escapeHtml(r.research_question)}</div>
                              <div><strong>数据来源与样本区间</strong>${escapeHtml(r.data_and_sample)}</div>
                              <div><strong>机制与异质性发现</strong>${escapeHtml(r.mechanism_and_heterogeneity)}</div>
                              <div><strong>作者自述局限</strong>${escapeHtml(r.author_limitations)}</div>
                            </div>
                          </td>
                        </tr>`
                      : ''
                  }`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderStep3(): string {
  if (state.isBusy && state.busyStage === 'gaps') {
    return `
      <section class="card" style="max-width:600px;margin:48px auto;text-align:center;padding:34px;">
        <h2 style="margin:0 0 8px;">正在基于封闭引文白名单挖掘跨篇研究缺口…</h2>
        <p style="color:var(--text-muted);margin:0 0 18px;">系统严格限定模型仅引用 Step 2 已核验的 quote_id，并对冲突型缺口做双边完整性校验。</p>
        <button class="btn" data-action="cancel-busy">取消任务</button>
      </section>
    `;
  }

  const allMatched = getCurrentGaps();
  const filtered = state.gapFilter === 'ALL' ? allMatched : allMatched.filter((g) => g.gap_type === state.gapFilter);
  const quoteIdx = buildQuoteIndex();

  return `
    ${
      state.stale[3]
        ? `<div class="banner banner-amber">
            <span>⚠ 上游 Step 2 入选文献已变更，请重算以确保缺口与支撑文献严格对齐。</span>
            <button class="btn btn-sm btn-primary" data-action="recompute-step3">按最新 ${state.matrixCheckedIds.size} 篇重新挖掘缺口</button>
          </div>`
        : ''
    }
    ${
      state.constraintUpdatedBanner
        ? `<div class="banner banner-blue">
            <span>ℹ 你在 Step 1 更新了研究约束，Step 2 矩阵保持有效未重抽；进入 Step 4 将按新约束排序高亮推荐选题。</span>
            <button class="btn btn-sm" data-action="dismiss-constraint-banner">知道了</button>
          </div>`
        : ''
    }
    <section class="card">
      <div class="section-head">
        <div>
          <h2 class="section-title">Step 3 · 跨篇研究缺口挖掘（共识别 ${allMatched.length} 个有效缺口 · 已勾选 ${state.selectedGapIds.size} / 3 个锚点）</h2>
          <p class="section-sub">每条缺口均强制绑定 ≥2 篇当前已勾选文献（结论冲突型双边均 ≥1 篇），点击来源徽章即可对照核验原文。</p>
        </div>
      </div>

      <div class="toolbar">
        <div class="pill-tabs">
          <button class="pill-tab ${state.gapFilter === 'ALL' ? 'active' : ''}" data-action="gap-filter" data-val="ALL">全部类型 (${allMatched.length})</button>
          ${(Object.keys(GAP_TYPE_NAMES) as GapType[])
            .map((k) => {
              const cnt = allMatched.filter((g) => g.gap_type === k).length;
              return `<button class="pill-tab ${state.gapFilter === k ? 'active' : ''}" data-action="gap-filter" data-val="${k}">${GAP_TYPE_NAMES[k]} (${cnt})</button>`;
            })
            .join('')}
        </div>
      </div>

      ${
        filtered.length === 0
          ? `<div class="banner banner-rose" style="display:block;padding:18px;">
              <strong>当前自定义文献组合在免 Key 演示池中无满足「≥2 篇有效交集（且冲突双边非空）」的预置缺口</strong>
              <p style="margin:6px 0 10px;">建议返回 Step 1 点击任一预设演示包、或在 Step 2 多勾选关联文献；也可切换 BYOK 模式实时推理挖掘。</p>
              <button class="btn btn-sm btn-primary" data-action="jump-step" data-val="1">返回 Step 1 选预设包</button>
            </div>`
          : `<div class="gap-list">
              ${filtered
                .map((g) => {
                  const checked = state.selectedGapIds.has(g.gap_id);
                  const locked = !checked && state.selectedGapIds.size >= 3;
                  return `
                    <div class="gap-card ${checked ? 'selected' : ''}">
                      <div class="gap-header">
                        <div style="flex:1;">
                          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                            <span class="badge ${GAP_BADGE_CLS[g.gap_type]}">${GAP_TYPE_NAMES[g.gap_type]}</span>
                            <span class="badge badge-gray">支撑文献：${g.related_doc_ids.join('、')}（共 ${g.related_doc_ids.length} 篇）</span>
                          </div>
                          <div class="gap-title">${escapeHtml(g.title)}</div>
                        </div>
                        <label style="display:flex;align-items:center;gap:6px;font-weight:600;color:${checked ? 'var(--primary)' : 'var(--text-secondary)'};cursor:${locked ? 'not-allowed' : 'pointer'};white-space:nowrap;">
                          <input type="checkbox" data-action="toggle-gap" data-id="${g.gap_id}" ${checked ? 'checked' : ''} ${locked ? 'disabled' : ''} />
                          ${checked ? '已选作选题锚点' : locked ? '已达上限(3)' : '勾选此缺口'}
                        </label>
                      </div>
                      <p style="margin:6px 0 8px;color:var(--text-secondary);font-size:13.5px;">${escapeHtml(g.description)}</p>
                      ${
                        g.contrast_sides
                          ? `<div class="contrast-box">
                              <div class="contrast-side contrast-a"><strong>立场 A（${g.contrast_sides.side_a_docs.join('、')}）：</strong>${escapeHtml(g.contrast_sides.side_a_label)}</div>
                              <div class="contrast-side contrast-b"><strong>立场 B（${g.contrast_sides.side_b_docs.join('、')}）：</strong>${escapeHtml(g.contrast_sides.side_b_label)}</div>
                            </div>`
                          : ''
                      }
                      <div style="margin-top:8px;">
                        <span style="font-size:12px;color:var(--text-muted);margin-right:6px;">原文引证抽查：</span>
                        ${(g.quote_ids || [])
                          .map((qid) => {
                            const q = quoteIdx[qid];
                            return q
                              ? `<button class="quote-chip" data-action="open-quote" data-id="${qid}">
                                  <span class="dot" style="${q.verified_status === 'unverified' ? 'background:var(--rose);' : ''}"></span>
                                  ${escapeHtml(q.doc_id)} · P.${q.matched_page_num ?? q.page_num}
                                </button>`
                              : '';
                          })
                          .join('')}
                      </div>
                      <input class="note-input" data-action="gap-note" data-id="${g.gap_id}"
                        placeholder="可选：为该缺口补充一句话个人研究想法备注（将传递至 Step 4 与导出备忘录）..."
                        value="${escapeHtml(state.gapNotes[g.gap_id] ?? g.user_note ?? '')}" />
                    </div>`;
                })
                .join('')}
            </div>`
      }
    </section>
  `;
}

function renderStep4(): string {
  if (state.isBusy && state.busyStage === 'topics') {
    return `
      <section class="card" style="max-width:600px;margin:48px auto;text-align:center;padding:34px;">
        <h2 style="margin:0 0 8px;">正在生成可落地经管实证选题建议卡片…</h2>
        <p style="color:var(--text-muted);margin:0 0 18px;">系统正在结合你勾选的缺口、备注与研究偏好构建 4 模块实证设计并校验引文白名单。</p>
        <button class="btn" data-action="cancel-busy">取消任务</button>
      </section>
    `;
  }

  const topics = getCurrentDisplayedTopics();
  const quoteIdx = buildQuoteIndex();

  return `
    ${
      state.stale[4]
        ? `<div class="banner banner-amber">
            <span>⚠ 上游研究约束、缺口勾选或备注已更新，建议按最新锚点重新生成选题建议。</span>
            <button class="btn btn-sm btn-primary" data-action="recompute-step4">按最新锚点重新生成</button>
          </div>`
        : ''
    }
    <section class="card">
      <div class="section-head">
        <div>
          <h2 class="section-title">Step 4 · 可落地经管实证选题建议（共 ${topics.length} 张 · 已收藏 ${state.starredTopicIds.size} 张）</h2>
          <p class="section-sub">每张选题卡严格包含中英文题目+RQ、实证设计雏形（Y/X/识别策略/机制/异质性）、具名公开数据源与审稿风险应对及页码级原文引证链。</p>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button class="btn" data-action="regenerate-topics" ${state.isBusy ? 'disabled' : ''}>↻ 重新生成 / 轮换未收藏选题</button>
          <label style="display:flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;">
            <input id="exportOnlyStarredToggle" type="checkbox" ${state.exportOnlyStarred ? 'checked' : ''} />
            仅导出已收藏
          </label>
          <button class="btn btn-soft" data-action="export-csv">⬇ CSV 矩阵</button>
          <button class="btn btn-primary" data-action="export-md">⬇ 导出 Markdown 开题备忘录</button>
        </div>
      </div>

      <div class="topic-grid">
        ${topics
          .map((t) => {
            const starred = state.starredTopicIds.has(t.topic_id);
            const ratingCls =
              t.feasibility_assessment.rating === '高'
                ? 'badge-green'
                : t.feasibility_assessment.rating === '中'
                ? 'badge-amber'
                : 'badge-red';
            return `
              <article class="topic-card ${starred ? 'starred' : ''}">
                <div class="topic-head">
                  <div style="flex:1;">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <span class="badge badge-blue">关联缺口：${t.linked_gap_ids.join(', ')}</span>
                      <span class="badge ${ratingCls}">可行性评级：${t.feasibility_assessment.rating}</span>
                      ${(t.matched_constraint_tags || [])
                        .map((tag) => `<span class="badge badge-green">✓ 命中约束：${escapeHtml(tag)}</span>`)
                        .join('')}
                    </div>
                    <div class="topic-title-zh">${escapeHtml(t.title_zh)}</div>
                    <div class="topic-title-en">${escapeHtml(t.title_en)}</div>
                  </div>
                  <div style="display:flex;gap:6px;flex-shrink:0;">
                    <button class="btn btn-sm ${starred ? 'btn-soft' : ''}" data-action="toggle-star" data-id="${t.topic_id}">
                      ${starred ? '★ 已收藏（重生成置顶）' : '☆ 收藏'}
                    </button>
                    <button class="btn btn-sm" data-action="copy-topic" data-id="${t.topic_id}">📋 复制单卡</button>
                  </div>
                </div>

                <div class="topic-rq"><strong>核心研究问题（RQ）：</strong>${escapeHtml(t.research_question)}</div>

                <div class="topic-modules">
                  <div class="module-box">
                    <h4>模块二 · 经管实证设计雏形</h4>
                    <div class="kv-row"><strong>被解释变量（Y）：</strong>${escapeHtml(t.empirical_design.y_var)}</div>
                    <div class="kv-row"><strong>核心解释变量（X 测度）：</strong>${escapeHtml(t.empirical_design.x_measure)}</div>
                    <div class="kv-row"><strong>识别策略：</strong>${escapeHtml(t.empirical_design.identification_strategy)}</div>
                    <div class="kv-row"><strong>机制检验：</strong>${escapeHtml(t.empirical_design.mechanisms)}</div>
                    <div class="kv-row"><strong>异质性检验：</strong>${escapeHtml(t.empirical_design.heterogeneity)}</div>
                  </div>
                  <div class="module-box">
                    <h4>模块三 · 公开数据源与审稿内生性风险应对</h4>
                    <div class="kv-row">
                      <strong>推荐具名公开数据源：</strong>
                      <div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:5px;">
                        ${t.feasibility_assessment.suggested_public_data
                          .map((d) => `<span class="badge badge-blue">${escapeHtml(d)}</span>`)
                          .join('')}
                      </div>
                    </div>
                    <div class="kv-row" style="margin-top:8px;"><strong>潜在审稿质疑/内生性风险：</strong>${escapeHtml(t.feasibility_assessment.endogeneity_and_review_risks)}</div>
                    <div class="kv-row"><strong>建议应对思路：</strong>${escapeHtml(t.feasibility_assessment.mitigation_plan)}</div>
                  </div>
                </div>

                <div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;padding-top:8px;border-top:1px dashed var(--border);">
                  <span style="font-size:12px;color:var(--text-muted);margin-right:6px;">模块四 · 原文引证链（点击抽屉实时回溯物理页）：</span>
                  ${(t.quote_ids || [])
                    .map((qid) => {
                      const q = quoteIdx[qid];
                      return q
                        ? `<button class="quote-chip" data-action="open-quote" data-id="${qid}">
                            <span class="dot" style="${q.verified_status === 'unverified' ? 'background:var(--rose);' : ''}"></span>
                            ${escapeHtml(q.doc_id)} · P.${q.matched_page_num ?? q.page_num}
                          </button>`
                        : '';
                    })
                    .join('')}
                </div>
              </article>`;
          })
          .join('')}
      </div>
    </section>
  `;
}

function renderEvidenceDrawerContent(): string {
  const q = state.currentQuote;
  if (!q) return '';
  if (state.evidenceDrawerLoading) {
    return `<p style="color:var(--text-muted);">正在按需加载该文献物理分页切片（data/pages/${escapeHtml(q.doc_id)}.json）并执行防幻觉校验…</p>`;
  }
  const cat = state.catalogData?.catalog.find((c) => c.doc_id === q.doc_id);
  const lf = state.localFiles.find((f) => f.doc_id === q.doc_id);
  const fileName = cat?.file_name || lf?.file_name || q.doc_id;
  const lang = cat?.language || lf?.language || 'zh';
  const totalPages = cat?.page_count || lf?.page_count || q.page_num;
  const vd = state.evidenceVerifyDetail;
  const isVerified = vd?.status === 'verified';
  const displayPage = vd?.matchedPage ?? q.page_num;
  const isAdjacent = isVerified && vd?.matchedPage !== null && vd?.matchedPage !== q.page_num;

  return `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px;flex-wrap:wrap;">
      <span class="badge badge-blue">PDF 第 ${displayPage} 页 / 共 ${totalPages} 页</span>
      ${
        isVerified
          ? `<span class="badge badge-green">✓ ${isAdjacent ? `命中相邻页 P.${displayPage}` : '已命中原文'}（${vd?.tier || 'L1'}）</span>`
          : `<span class="badge badge-red">⚠ 待人工核验${vd?.reason ? `（${escapeHtml(vd.reason)}）` : ''}</span>`
      }
    </div>
    <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;">
      <strong>来源文件：</strong>${escapeHtml(fileName)}
    </div>
    <div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin:10px 0 6px;">待核验引文摘录</div>
    <div style="font-size:12.5px;background:var(--surface-subtle);padding:9px 11px;border-radius:6px;margin-bottom:12px;">
      “${escapeHtml(q.verbatim_quote)}”
    </div>
    <div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin:10px 0 6px;">PDF 第 ${displayPage} 页完整原文上下文（自动定位高亮）</div>
    <div class="evidence-context">
      ${state.evidencePageText ? renderHighlightedPage(state.evidencePageText, vd?.highlightRange || null) : '（未加载到该页原文）'}
    </div>
    ${
      lang === 'en' && q.zh_gloss
        ? `<div class="gloss-box"><strong>中文要点释义（仅英文文献展示）：</strong><br/>${escapeHtml(q.zh_gloss)}</div>`
        : ''
    }
  `;
}

function renderBottomBar(): string {
  if (state.step === 1) {
    const n = totalSelectedCount();
    let hint = '请点击上方一键演示包，或在样本库勾选 5–20 篇文献。';
    let warn = false;
    if (n === 1) {
      hint = '提示：仅选 1 篇可抽取单篇矩阵，但进入 Step 3 跨篇缺口挖掘至少需 2 篇。';
      warn = true;
    } else if (n >= 2) {
      hint = `已就绪 ${n} 篇文献（样本库 ${state.selectedSampleIds.size} 篇 + 本地有效PDF ${state.localFiles.filter((f) => f.status === 'ready').length} 篇）。`;
    }
    return `
      <div class="gate-hint ${warn ? 'warn' : ''}">${hint}</div>
      <button class="btn btn-primary" data-action="go-step2" ${n === 0 || state.isBusy ? 'disabled' : ''}>
        开始抽取证据矩阵（已选 ${n} 篇）→
      </button>
    `;
  }
  if (state.step === 2) {
    const m = state.matrixCheckedIds.size;
    const blocked = m < 2;
    return `
      <div style="display:flex;align-items:center;gap:12px;">
        <button class="btn" data-action="jump-step" data-val="1" ${state.isBusy ? 'disabled' : ''}>← 返回 Step 1 选文</button>
        <span class="gate-hint ${blocked ? 'warn' : ''}">
          ${blocked ? `跨篇研究缺口挖掘至少需保留 2 篇有效文献（当前 ${m} 篇）` : `已勾选 ${m} 篇有效文献纳入跨篇缺口交叉比对`}
        </span>
      </div>
      <button class="btn btn-primary" data-action="go-step3" ${blocked || state.isBusy ? 'disabled' : ''}>
        基于已选 ${m} 篇挖掘研究缺口 →
      </button>
    `;
  }
  if (state.step === 3) {
    const k = state.selectedGapIds.size;
    const blocked = k === 0;
    return `
      <div style="display:flex;align-items:center;gap:12px;">
        <button class="btn" data-action="jump-step" data-val="2" ${state.isBusy ? 'disabled' : ''}>← 返回 Step 2 矩阵</button>
        <span class="gate-hint ${blocked ? 'warn' : ''}">
          ${blocked ? '请至少勾选 1 个研究缺口作为选题锚点（最多 3 个）' : `已锁定 ${k} 个研究缺口作为实证选题锚点`}
        </span>
      </div>
      <button class="btn btn-primary" data-action="go-step4" ${blocked || state.isBusy ? 'disabled' : ''}>
        基于已选 ${k} 个缺口生成实证选题 →
      </button>
    `;
  }
  return `
    <div style="display:flex;align-items:center;gap:12px;">
      <button class="btn" data-action="jump-step" data-val="3" ${state.isBusy ? 'disabled' : ''}>← 返回 Step 3 调整缺口</button>
      <span class="gate-hint">全部 4 步漏斗已跑通！可随时抽查来源徽章核验原文，或一键导出开题备忘录与 CSV 矩阵。</span>
    </div>
    <div style="display:flex;gap:8px;">
      <button class="btn btn-soft" data-action="export-csv">⬇ 导出 CSV 矩阵</button>
      <button class="btn btn-primary" data-action="export-md">⬇ 导出 Markdown 开题备忘录</button>
    </div>
  `;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const steps = [
    { num: 1 as const, title: '文献导入与约束', desc: '预设包 / 58篇样本库 / 本地PDF' },
    { num: 2 as const, title: '经管证据矩阵', desc: '5列紧凑 / 9列完整 · 筛选核对' },
    { num: 3 as const, title: '研究缺口挖掘', desc: '5类结构化缺口 · 勾选1–3锚点' },
    { num: 4 as const, title: '实证选题与导出', desc: '4模块设计卡 · 导出MD与CSV' },
  ];

  const mainHtml =
    state.step === 1
      ? renderStep1()
      : state.step === 2
      ? renderStep2()
      : state.step === 3
      ? renderStep3()
      : renderStep4();

  const csvDisabled = state.maxCompletedStep < 2 || state.matrixCheckedIds.size === 0;
  const mdDisabled = state.maxCompletedStep < 4;

  root.innerHTML = `
    <div class="narrow-banner ${state.narrowDismissed ? '' : 'active'}">
      <span>当前视口较窄，建议在 ≥1280px 桌面浏览器下查看 9 字段宽表与侧边原文抽屉。</span>
      <button class="btn btn-sm" data-action="dismiss-narrow">知道了</button>
    </div>

    <header class="app-header">
      <div class="brand">
        <div class="brand-logo">GF</div>
        <div>
          <span class="brand-title">GapFunnel</span>
          <span class="brand-sub">经管实证文献缺口与选题挖掘助手</span>
        </div>
        <span class="mvp-pill">MVP v1.1</span>
      </div>
      <div class="header-actions">
        <div class="mode-switch" role="group" aria-label="运行模式">
          <button class="mode-btn ${state.mode === 'demo' ? 'active' : ''}" data-action="switch-mode" data-val="demo" ${state.isBusy ? 'disabled' : ''}>免Key演示模式</button>
          <button class="mode-btn ${state.mode === 'byok' ? 'active' : ''}" data-action="switch-mode" data-val="byok" ${state.isBusy ? 'disabled' : ''}>BYOK实时模式</button>
        </div>
        <button class="btn" data-action="open-settings">⚙ 模型设置${state.byok.apiKey ? ' · 已配Key' : ''}</button>
        <div class="dropdown">
          <button class="btn" data-action="toggle-quick-export">⬇ 快速导出 ▾</button>
          <div class="dropdown-menu ${state.quickExportOpen ? 'open' : ''}">
            <button class="dropdown-item" data-action="export-csv" ${csvDisabled ? 'disabled' : ''}>
              <strong>导出 CSV 文献证据矩阵（11列）</strong>
              <small>${csvDisabled ? '完成 Step 2 并勾选文献后可用' : 'UTF-8 BOM + RFC 4180 防乱码'}</small>
            </button>
            <button class="dropdown-item" data-action="export-md" ${mdDisabled ? 'disabled' : ''}>
              <strong>导出 Markdown 开题备忘录</strong>
              <small>${mdDisabled ? '完成 Step 4 选题生成后可用' : '含 5 大章节与页码级原文引证附录'}</small>
            </button>
          </div>
        </div>
        <button class="btn btn-ghost" data-action="confirm-reset" ${state.isBusy ? 'disabled' : ''}>清空工作区</button>
      </div>
    </header>

    <nav class="stepper-wrap" aria-label="四步漏斗">
      <div class="stepper">
        ${steps
          .map((s) => {
            const isActive = state.step === s.num;
            const isDone = state.maxCompletedStep >= s.num && !isActive;
            const canClick = (s.num <= state.maxCompletedStep || s.num === 1) && !state.isBusy;
            const isStale = s.num >= 2 ? state.stale[s.num as 2 | 3 | 4] : false;
            return `
              <button class="step-item ${isActive ? 'active' : ''} ${isDone ? 'done' : ''} ${canClick ? 'clickable' : ''}"
                data-action="jump-step" data-val="${s.num}" ${canClick ? '' : 'disabled'}>
                <span class="step-num">${isDone ? '✓' : s.num}</span>
                <span class="step-meta">
                  <div class="step-title">${s.title} ${isStale ? '<span class="stale-dot">上游已变</span>' : ''}</div>
                  <div class="step-desc">${s.desc}</div>
                </span>
              </button>`;
          })
          .join('')}
      </div>
    </nav>

    <main class="container">${mainHtml}</main>

    <div class="bottom-bar"><div class="bottom-bar-inner">${renderBottomBar()}</div></div>

    <div class="drawer-backdrop ${state.drawerMode !== 'none' ? 'open' : ''}" data-action="close-drawers"></div>

    <aside class="drawer ${state.drawerMode === 'evidence' ? 'open' : ''}" aria-label="原文证据回溯抽屉">
      <div class="drawer-head">
        <div>
          <div style="font-weight:700;font-size:15px;">原文证据回溯抽屉</div>
          <div style="font-size:12px;color:var(--text-muted);">确定性三级防幻觉校验 · 物理页定位</div>
        </div>
        <button class="btn btn-sm" data-action="close-drawers">✕ 关闭</button>
      </div>
      <div class="drawer-body">${renderEvidenceDrawerContent()}</div>
      <div class="drawer-foot">
        <span style="font-size:12px;color:var(--text-muted);">中文≥8字 / 英文≥4词红线</span>
        <button class="btn btn-primary btn-sm" data-action="copy-quote">📋 复制标准引文</button>
      </div>
    </aside>

    <aside class="drawer ${state.drawerMode === 'settings' ? 'open' : ''}" aria-label="模型设置抽屉">
      <div class="drawer-head">
        <div>
          <div style="font-weight:700;font-size:15px;">模型设置（BYOK 兼容网关）</div>
          <div style="font-size:12px;color:var(--text-muted);">Key 仅存浏览器本地 localStorage，日志与报错严格脱敏</div>
        </div>
        <button class="btn btn-sm" data-action="close-drawers">✕ 关闭</button>
      </div>
      <div class="drawer-body">
        <div class="form-group">
          <label class="form-label">实测支持浏览器 CORS 预设端点</label>
          <div class="chip-group">
            <button class="filter-chip" data-action="preset-gw" data-val="deepseek">DeepSeek</button>
            <button class="filter-chip" data-action="preset-gw" data-val="openai">OpenAI</button>
            <button class="filter-chip" data-action="preset-gw" data-val="openrouter">OpenRouter</button>
            <button class="filter-chip" data-action="preset-gw" data-val="qwen">通义千问</button>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Base URL（OpenAI 兼容端点）</label>
          <input id="cfgBaseUrl" class="input" style="width:100%;" value="${escapeHtml(state.byok.baseUrl)}" />
        </div>
        <div class="form-group">
          <label class="form-label">API Key</label>
          <input id="cfgApiKey" type="password" class="input" style="width:100%;" placeholder="sk-..." value="${escapeHtml(state.byok.apiKey)}" />
        </div>
        <div class="form-group">
          <label class="form-label">模型名称（Model）</label>
          <input id="cfgModel" class="input" style="width:100%;" value="${escapeHtml(state.byok.model)}" />
        </div>
        <div class="form-group">
          <label class="form-label">批量抽取并发度（默认 3，连续 429 自动降为 1）：<span id="cfgConcVal">${state.byok.concurrency}</span></label>
          <input id="cfgConc" type="range" min="1" max="5" value="${state.byok.concurrency}" style="width:100%;" />
        </div>
        ${
          PROXY_AVAILABLE
            ? `<div class="form-group">
                <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--text-secondary);">
                  <input id="cfgProxy" type="checkbox" ${state.byok.useProxy ? 'checked' : ''} />
                  遇到浏览器 CORS 跨域拦截时启用无状态同源代理 (/api/llm-proxy)
                </label>
              </div>`
            : `<div class="banner banner-blue" style="display:block;font-size:12px;">
                当前为纯静态托管（无 Serverless 运行时），请使用原生支持浏览器 CORS 的网关（DeepSeek / OpenAI / OpenRouter）或按 README 本地运行 npm run dev。
              </div>`
        }
      </div>
      <div class="drawer-foot">
        <button class="btn btn-sm" style="color:var(--rose);" data-action="clear-key">清除本地 Key</button>
        <button class="btn btn-primary btn-sm" data-action="save-settings">保存并切换 BYOK</button>
      </div>
    </aside>

    <div class="modal-wrap ${state.modal ? 'open' : ''}">
      ${
        state.modal
          ? `<div class="modal">
              <h3>${escapeHtml(state.modal.title)}</h3>
              <p style="white-space:pre-line;">${escapeHtml(state.modal.desc)}</p>
              <div class="modal-actions">
                ${state.modal.buttons
                  .map(
                    (b, idx) =>
                      `<button class="btn ${b.primary ? 'btn-primary' : ''}" data-action="modal-btn" data-idx="${idx}">${escapeHtml(b.label)}</button>`
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }
    </div>
  `;

  bindDynamicInputs();
}

function bindDynamicInputs(): void {
  const uploadZone = document.getElementById('uploadZone');
  if (uploadZone) {
    uploadZone.ondragover = (e) => {
      e.preventDefault();
      uploadZone.classList.add('dragover');
    };
    uploadZone.ondragleave = () => uploadZone.classList.remove('dragover');
    uploadZone.ondrop = (e) => {
      e.preventDefault();
      uploadZone.classList.remove('dragover');
      void handleLocalFiles(e.dataTransfer?.files || null);
    };
  }
  const pdfInput = document.getElementById('localPdfInput') as HTMLInputElement | null;
  if (pdfInput) {
    pdfInput.onchange = () => {
      void handleLocalFiles(pdfInput.files);
      pdfInput.value = '';
    };
  }
  const onlyDemo = document.getElementById('onlyDemoToggle') as HTMLInputElement | null;
  if (onlyDemo) {
    onlyDemo.onchange = () => {
      state.onlyShowDemo24 = onlyDemo.checked;
      persistState();
      render();
    };
  }
  const catSearch = document.getElementById('catSearchInput') as HTMLInputElement | null;
  if (catSearch) {
    catSearch.oninput = () => {
      state.catalogSearch = catSearch.value;
      render();
      const el = document.getElementById('catSearchInput') as HTMLInputElement | null;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    };
  }
  const interestInput = document.getElementById('interestInput') as HTMLInputElement | null;
  if (interestInput) {
    interestInput.oninput = () => {
      state.constraints.research_interest = interestInput.value;
      markConstraintsChanged();
    };
  }
  const mLang = document.getElementById('matrixLangSelect') as HTMLSelectElement | null;
  if (mLang) mLang.onchange = () => { state.matrixLang = mLang.value; render(); };
  const mMethod = document.getElementById('matrixMethodSelect') as HTMLSelectElement | null;
  if (mMethod) mMethod.onchange = () => { state.matrixMethod = mMethod.value; render(); };
  const mSearch = document.getElementById('matrixSearchInput') as HTMLInputElement | null;
  if (mSearch) {
    mSearch.oninput = () => {
      state.matrixSearch = mSearch.value;
      render();
      const el = document.getElementById('matrixSearchInput') as HTMLInputElement | null;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    };
  }
  const starExport = document.getElementById('exportOnlyStarredToggle') as HTMLInputElement | null;
  if (starExport) {
    starExport.onchange = () => {
      state.exportOnlyStarred = starExport.checked;
      persistState();
    };
  }
  const cfgConc = document.getElementById('cfgConc') as HTMLInputElement | null;
  if (cfgConc) {
    cfgConc.oninput = () => {
      const span = document.getElementById('cfgConcVal');
      if (span) span.textContent = cfgConc.value;
    };
  }
}

// Delegated event listener
document.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]');
  if (!target) {
    if (state.quickExportOpen && !(e.target as HTMLElement | null)?.closest('.dropdown')) {
      state.quickExportOpen = false;
      render();
    }
    return;
  }
  const action = target.dataset.action;
  const id = target.dataset.id || '';
  const val = target.dataset.val || '';

  switch (action) {
    case 'dismiss-narrow':
      state.narrowDismissed = true;
      render();
      break;
    case 'switch-mode':
      switchMode(val as RunMode);
      break;
    case 'open-settings':
      state.drawerMode = 'settings';
      state.quickExportOpen = false;
      render();
      break;
    case 'close-drawers':
      state.drawerMode = 'none';
      render();
      break;
    case 'toggle-quick-export':
      state.quickExportOpen = !state.quickExportOpen;
      render();
      break;
    case 'confirm-reset':
      openModal('清空并新建工作区？', '将清空当前已选文献、矩阵、缺口备注、收藏记录并同步清理 IndexedDB 本地 PDF 缓存。', [
        { label: '取消' },
        { label: '确认清空', primary: true, onClick: () => void resetWorkspace() },
      ]);
      break;
    case 'jump-step': {
      const n = Number(val) as 1 | 2 | 3 | 4;
      if (n === 1 || n <= state.maxCompletedStep) {
        state.step = n;
        persistState();
        render();
      }
      break;
    }
    case 'select-pack':
      selectPresetPack(id);
      break;
    case 'remove-local':
      void removeLocalFile(id);
      break;
    case 'cat-series':
      state.catalogSeries = val;
      render();
      break;
    case 'toggle-constraints':
      state.constraintsOpen = !state.constraintsOpen;
      render();
      break;
    case 'toggle-constraint': {
      const field = target.dataset.field as 'preferred_data' | 'preferred_methods';
      const arr = state.constraints[field];
      const idx = arr.indexOf(val);
      if (idx >= 0) arr.splice(idx, 1);
      else arr.push(val);
      markConstraintsChanged();
      render();
      break;
    }
    case 'go-step2':
      void goToStep2(false);
      break;
    case 'recompute-step2':
      void goToStep2(true);
      break;
    case 'retry-failed-docs': {
      const failedSet = new Set(state.progress.items.filter((x) => x.status === 'failed').map((x) => x.doc_id));
      void goToStep2(true, failedSet);
      break;
    }
    case 'force-reextract':
      void goToStep2(true, new Set([id]));
      break;
    case 'cancel-busy':
      state.activeController?.abort();
      break;
    case 'matrix-view':
      state.matrixView = val === 'full' ? 'full' : 'compact';
      persistState();
      render();
      break;
    case 'toggle-expand':
      if (state.expandedRows.has(id)) state.expandedRows.delete(id);
      else state.expandedRows.add(id);
      render();
      break;
    case 'cycle-review': {
      const order: ManualReviewStatus[] = ['unreviewed', 'confirmed', 'flagged'];
      const cur = state.manualReview[id] || 'unreviewed';
      state.manualReview[id] = order[(order.indexOf(cur) + 1) % order.length];
      persistState();
      render();
      break;
    }
    case 'go-step3':
      void goToStep3(false);
      break;
    case 'recompute-step3':
      void goToStep3(true);
      break;
    case 'dismiss-constraint-banner':
      state.constraintUpdatedBanner = false;
      persistState();
      render();
      break;
    case 'gap-filter':
      state.gapFilter = val;
      render();
      break;
    case 'go-step4':
      void goToStep4(false, false);
      break;
    case 'recompute-step4':
      void goToStep4(true, false);
      break;
    case 'regenerate-topics':
      void goToStep4(true, true);
      break;
    case 'toggle-star':
      if (state.starredTopicIds.has(id)) state.starredTopicIds.delete(id);
      else state.starredTopicIds.add(id);
      persistState();
      render();
      break;
    case 'copy-topic': {
      const t = getCurrentDisplayedTopics().find((x) => x.topic_id === id);
      if (t) copyText(buildSingleTopicMarkdown(t, state.starredTopicIds.has(id), buildQuoteIndex()), '已复制该选题卡片 Markdown');
      break;
    }
    case 'open-quote':
      void openEvidenceDrawer(id);
      break;
    case 'copy-quote':
      if (state.currentQuote) {
        const q = state.currentQuote;
        const p = state.evidenceVerifyDetail?.matchedPage ?? q.page_num;
        copyText(`[${q.doc_id} · PDF 第 ${p} 页] “${q.verbatim_quote}”`, '已复制带物理页码的标准引文');
      }
      break;
    case 'export-csv':
      state.quickExportOpen = false;
      handleExportCSV();
      render();
      break;
    case 'export-md':
      state.quickExportOpen = false;
      handleExportMarkdown();
      render();
      break;
    case 'preset-gw': {
      const presets: Record<string, { baseUrl: string; model: string }> = {
        deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
        openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
        openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat' },
        qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
      };
      const p = presets[val];
      if (p) {
        const bu = document.getElementById('cfgBaseUrl') as HTMLInputElement | null;
        const md = document.getElementById('cfgModel') as HTMLInputElement | null;
        if (bu) bu.value = p.baseUrl;
        if (md) md.value = p.model;
        toast(`已填充 ${val.toUpperCase()} 兼容端点预设`);
      }
      break;
    }
    case 'clear-key':
      state.byok = clearByokApiKey();
      toast('已彻底清除浏览器 localStorage 中的 API Key', 'ok');
      render();
      break;
    case 'save-settings': {
      const bu = (document.getElementById('cfgBaseUrl') as HTMLInputElement | null)?.value.trim() || state.byok.baseUrl;
      const ak = (document.getElementById('cfgApiKey') as HTMLInputElement | null)?.value.trim() || '';
      const md = (document.getElementById('cfgModel') as HTMLInputElement | null)?.value.trim() || state.byok.model;
      const cc = Number((document.getElementById('cfgConc') as HTMLInputElement | null)?.value || 3);
      const px = Boolean((document.getElementById('cfgProxy') as HTMLInputElement | null)?.checked);
      state.byok = { baseUrl: bu, apiKey: ak, model: md, concurrency: Math.max(1, Math.min(5, cc)), useProxy: PROXY_AVAILABLE && px };
      saveByokSettings(state.byok);
      state.drawerMode = 'none';
      switchMode('byok');
      toast('模型设置已保存至本地 localStorage', 'ok');
      break;
    }
    case 'modal-btn': {
      const idx = Number(target.dataset.idx);
      const btn = state.modal?.buttons[idx];
      closeModal();
      btn?.onClick?.();
      break;
    }
  }
});

document.addEventListener('change', (e) => {
  const target = e.target as HTMLInputElement | null;
  if (!target) return;
  const action = target.dataset.action;
  const id = target.dataset.id || '';
  if (action === 'toggle-sample') {
    toggleSampleDoc(id);
  } else if (action === 'toggle-matrix-check') {
    if (state.matrixCheckedIds.has(id)) state.matrixCheckedIds.delete(id);
    else state.matrixCheckedIds.add(id);
    if (state.maxCompletedStep >= 3) {
      state.stale[3] = true;
      state.stale[4] = true;
    }
    persistState();
    render();
  } else if (action === 'toggle-gap') {
    if (state.selectedGapIds.has(id)) {
      state.selectedGapIds.delete(id);
    } else {
      if (state.selectedGapIds.size >= 3) {
        target.checked = false;
        toast('单次最多勾选 3 个缺口以保证选题聚焦', 'warn');
        return;
      }
      state.selectedGapIds.add(id);
    }
    if (state.maxCompletedStep >= 4) state.stale[4] = true;
    persistState();
    render();
  }
});

document.addEventListener('input', (e) => {
  const target = e.target as HTMLInputElement | null;
  if (target?.dataset.action === 'gap-note') {
    const id = target.dataset.id || '';
    state.gapNotes[id] = target.value;
    if (state.maxCompletedStep >= 4) state.stale[4] = true;
    persistState();
  }
});

window.addEventListener('beforeunload', (e) => {
  if (state.isBusy) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// Boot: strictly load catalog.json ONLY on first paint (AC-01)
async function boot(): Promise<void> {
  restorePersistedState();
  render();
  try {
    await loadCatalog();
    // If user refreshed on Step >= 2 in demo mode, lazily hydrate preset-evidence.json
    if (state.mode === 'demo' && state.step >= 2) {
      await ensurePresetEvidenceLoaded();
    }
    render();
  } catch (err) {
    toast(`初始化目录失败：${(err as Error).message}`, 'warn');
  }
}

void boot();
