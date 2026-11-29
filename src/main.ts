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

const PACK_COVERS: Record<string, { title: string; question: string; image: string; language: string }> = {
  pack_genai_skill: {
    title: '生成式 AI 与技能溢价',
    question: '同样是生成式 AI，为什么有的研究发现薪资下降，有的却发现技能溢价上升？',
    image: 'skills',
    language: '中英对读',
  },
  pack_robot_share: {
    title: '工业机器人与收入分配',
    question: '机器人改变了生产效率。企业规模和市场势力，又如何影响劳动者分到的收入？',
    image: 'robots',
    language: '中英对读',
  },
  pack_gender_health: {
    title: 'AI 就业与群体差异',
    question: '工资之外，技术变革如何影响不同群体的家庭分工、职业安全与健康？',
    image: 'workers',
    language: '中文',
  },
};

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
  insignificant: { name: '≈ 影响平缓', cls: 'badge-gray' },
  heterogeneous: { name: '⇅ 分组分化', cls: 'badge-amber' },
  descriptive: { name: '○ 测度/理论', cls: 'badge-blue' },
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
  step1Tab: 'packs' | 'library' | 'upload';
  maxCompletedStep: number;
  stale: { 2: boolean; 3: boolean; 4: boolean };
  constraintUpdatedBanner: boolean;
  workspaceToolsOpen: boolean;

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
  step1Tab: 'packs',
  maxCompletedStep: 0,
  stale: { 2: false, 3: false, 4: false },
  constraintUpdatedBanner: false,
  workspaceToolsOpen: false,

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
  setTimeout(() => el.remove(), 3600);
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
  if (!resp.ok) throw new Error(`加载文献目录失败（HTTP ${resp.status}）`);
  const data = (await resp.json()) as CatalogData;
  state.catalogData = data;
  return data;
}

async function ensurePresetEvidenceLoaded(): Promise<PresetEvidenceData> {
  if (state.presetData) return state.presetData;
  const resp = await fetch('./data/preset-evidence.json');
  if (!resp.ok) throw new Error(`加载演示数据失败（HTTP ${resp.status}）`);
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
// Helpers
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
  if (state.mode === 'byok' && state.byokEvidenceByDoc[docId]) return state.byokEvidenceByDoc[docId];
  if (state.presetData?.evidenceByDoc[docId]) return state.presetData.evidenceByDoc[docId];
  if (state.byokEvidenceByDoc[docId]) return state.byokEvidenceByDoc[docId];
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
  if (state.mode === 'byok' && state.byokGaps.length > 0) return state.byokGaps;
  if (state.presetData) return matchOfflineGaps(state.presetData.gapPool, state.matrixCheckedIds, buildQuoteIndex());
  return [];
}

function getCurrentDisplayedTopics(): TopicProposal[] {
  if (state.mode === 'byok' && state.byokTopics.length > 0) {
    return state.byokTopics.map((t) => ({ ...t, is_starred: state.starredTopicIds.has(t.topic_id) }));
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
        ? `已切回免配置体验，暂存了 ${removed} 篇需自备模型的文献`
        : '已切回免配置体验（24 篇内置文献可直接体验全流程）'
    );
  } else {
    state.onlyShowDemo24 = false;
    toast('已切换为自备模型（API）模式：可上传自己的 PDF 或勾选全部可读文献', 'ok');
  }
  persistState();
  render();
}

function selectPresetPack(packId: string, autoStart = false): void {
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
    if (autoStart) {
      await goToStep2(true);
    } else {
      toast(`已选中「${pack.name}」（${pack.count} 篇文献）`, 'ok');
      render();
    }
  };

  if (state.localFiles.length > 0) {
    openModal(
      '保留已上传的本地 PDF 吗？',
      `你已上传 ${state.localFiles.length} 篇本地 PDF。选用「${pack.name}」时，希望清空本地文件还是合并分析？`,
      [
        { label: '取消' },
        { label: '保留本地并合并', onClick: () => void applyPack(false) },
        { label: '清空本地并选用此包', primary: true, onClick: () => void applyPack(true) },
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
      '这篇文献需要配置模型 API',
      `「${item.doc_id}」不在 24 篇免配置体验样本中。填入自己的大模型 API Key 后即可实时解析这篇论文。`,
      [
        { label: '继续用免配置样本' },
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

  if (state.selectedSampleIds.has(docId)) {
    state.selectedSampleIds.delete(docId);
  } else {
    if (totalSelectedCount() >= 30) {
      toast('单次最多选 30 篇文献，已达上限', 'warn');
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
      '上传自己的 PDF 需要填写模型 API Key',
      '当前处于「免配置体验」模式。请先填写你自己的大模型 API Key（如 DeepSeek / OpenAI / 通义千问），即可实时读取并分析本地 PDF。',
      [
        { label: '继续用内置文献体验' },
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

  let addedOk = 0;
  for (const f of files) {
    if (!f.name.toLowerCase().endsWith('.pdf')) {
      toast(`仅支持 PDF 文件，已跳过：${f.name}`, 'warn');
      continue;
    }
    const sizeMb = Number((f.size / (1024 * 1024)).toFixed(2));
    if (sizeMb > 25) {
      toast(`单文件不能超过 25MB，已跳过：${f.name}（${sizeMb} MB）`, 'warn');
      continue;
    }
    if (state.localFiles.some((x) => x.file_name === f.name)) {
      toast(`文件已存在，跳过重复上传：${f.name}`, 'warn');
      continue;
    }
    if (totalSelectedCount() >= 30) {
      toast('单次最多 30 篇文献，超出部分已跳过', 'warn');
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
        error_message: res.errorMessage || '该文件无法读取文本，已自动跳过',
      });
      toast(`${f.name}：${res.errorMessage || '无法读取，已自动跳过'}`, 'warn');
      continue;
    }

    const saved = await saveLocalPdfPages(res.docPages);
    state.pagesCache.set(docId, res.docPages);
    if (saved.quotaExceeded) {
      toast('浏览器缓存空间不足，分析结果仍会保留，刷新后如需看原文请重选该 PDF', 'warn');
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
    toast(`已成功读取 ${addedOk} 篇 PDF，点击右下角即可开始整理对比表`, 'ok');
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
  toast('已移除该 PDF 并清理本地缓存');
  render();
}

function handleLlmErrorWithGuidance(err: unknown, contextLabel: string): void {
  if (err instanceof LlmClientError && err.code === 'ABORTED') {
    toast('已停止当前任务');
    return;
  }
  const safeMsg = sanitizeErrorMessage((err as Error)?.message || String(err), state.byok.apiKey);
  if (err instanceof LlmClientError && err.code === 'CORS_ERROR') {
    if (PROXY_AVAILABLE) {
      openModal(
        '需要开启请求转发代理',
        `${safeMsg}\n\n当前环境支持同源转发代理（不保存密钥与论文内容），是否一键开启后重试？`,
        [
          { label: '先用免配置体验', onClick: () => switchMode('demo') },
          {
            label: '开启转发代理并保存',
            primary: true,
            onClick: () => {
              state.byok.useProxy = true;
              saveByokSettings(state.byok);
              toast('已开启转发代理，请再次点击重试', 'ok');
              render();
            },
          },
        ]
      );
    } else {
      openModal(
        '该接口不支持网页直接访问',
        '当前为纯静态网页部署，请切换支持浏览器直连的模型接口（如 DeepSeek、OpenAI、OpenRouter），或按说明在本地启动后使用代理。',
        [
          { label: '切回免配置体验', onClick: () => switchMode('demo') },
          {
            label: '修改模型设置',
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
// Step 1 -> Step 2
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
      toast(`加载数据失败：${(err as Error).message}`, 'warn');
    }
    return;
  }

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
    if (reusedIds.length > 0) toast(`已直接复用 ${reusedIds.length} 篇已整理文献（为您节省模型额度）`, 'ok');
    render();
    return;
  }

  if (!state.byok.apiKey.trim()) {
    openModal(
      '请先填写大模型 API Key',
      `有 ${toCallLlm.length} 篇新文献需要调用大模型实时整理。填写密钥后即可开始，此前已整理的结果仍可直接浏览或导出。`,
      [
        { label: '切回免配置体验', onClick: () => switchMode('demo') },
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
    current: '正在准备读取文献…',
    etaSeconds: null,
    effectiveConcurrency: state.byok.concurrency,
    downgradedTo1: false,
    items: toCallLlm.map((id) => {
      const c = state.catalogData?.catalog.find((x) => x.doc_id === id);
      const lf = state.localFiles.find((x) => x.doc_id === id);
      return { doc_id: id, label: c?.title || lf?.file_name || id, status: 'pending' };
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
        return c?.title || lf?.file_name || id;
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
            statusItem.message = '未找到文本，请重新上传';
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
          if (statusItem) {
            statusItem.status = 'failed';
            statusItem.message = sanitizeErrorMessage((err as Error)?.message || '单篇整理失败', state.byok.apiKey);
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
          toast('接口触发限流，已自动放慢速度以确保稳定完成', 'warn');
        },
      }
    );
  } catch (err) {
    if (myRunId !== state.runId) return;
    handleLlmErrorWithGuidance(fatalError || err, '文献对比表整理');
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
      toast(`对比表已生成，共整理 ${readyIds.length} 篇文献`, 'ok');
    }
    persistState();
    render();
  }
}

// ============================================================================
// Step 2 -> Step 3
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
    toast('请先填写 API Key 才能实时分析缺口', 'warn');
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
    else toast(`已找出 ${res.gaps.length} 个有原文支撑的研究缺口`, 'ok');
  } catch (err) {
    if (myRunId !== state.runId) return;
    handleLlmErrorWithGuidance(err, '研究缺口分析');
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
// Step 3 -> Step 4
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
        toast('该缺口的体验选题已全部展示；勾选 2–3 个缺口或配置 API 可生成更多方向', 'warn');
      } else {
        const pinnedCount = rot.nextDisplayedIds.filter((id) => state.starredTopicIds.has(id)).length;
        toast(`已保留 ${pinnedCount} 个收藏选题在顶部，换了 ${rot.rotatedCount} 个新选题`, 'ok');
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
    toast('请先填写 API Key 才能实时生成新选题', 'warn');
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
    else toast(`已生成 ${state.byokTopics.length} 个可直接开题的实证选题方案`, 'ok');
  } catch (err) {
    if (myRunId !== state.runId) return;
    handleLlmErrorWithGuidance(err, '开题选题生成');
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
// Evidence Drawer
// ============================================================================

async function openEvidenceDrawer(quoteId: string): Promise<void> {
  const quote = buildQuoteIndex()[quoteId];
  if (!quote) {
    toast('未找到这条引文的原文记录', 'warn');
    return;
  }
  state.drawerMode = 'evidence';
  state.currentQuote = quote;
  state.evidenceDrawerLoading = true;
  state.evidencePageText = null;
  state.evidenceVerifyDetail = null;
  render();

  const docPages = await loadDocumentPages(quote.doc_id);
  if (state.currentQuote?.quote_id !== quoteId) return;

  state.evidenceDrawerLoading = false;
  if (!docPages) {
    state.evidencePageText = null;
    state.evidenceVerifyDetail = {
      status: 'unverified',
      tier: 'L3',
      matchedPage: null,
      highlightRange: null,
      reason: '未找到本地原文缓存，如需核对请重新上传该 PDF',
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
// Exports & Reset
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
    toast('请先完成第 2 步并保留至少 1 篇文献后再导出表格', 'warn');
    return;
  }
  const docs = Array.from(state.matrixCheckedIds)
    .map((id) => getEvidenceByDocId(id))
    .filter((d): d is PaperEvidence => d !== null);
  const csv = generateEvidenceCSV(docs);
  triggerDownload(csv, 'text/csv;charset=utf-8;', 'GapFunnel_文献对比表.csv');
  toast(`已导出完整 11 列文献对比表（${docs.length} 篇，可直接用 Excel 打开）`, 'ok');
}

function handleExportMarkdown(): void {
  if (state.maxCompletedStep < 4) {
    toast('完成第 4 步生成选题后，即可导出完整开题备忘录', 'warn');
    return;
  }
  const docs = Array.from(state.matrixCheckedIds)
    .map((id) => getEvidenceByDocId(id))
    .filter((d): d is PaperEvidence => d !== null);
  const gaps = getCurrentGaps().filter((g) => state.selectedGapIds.has(g.gap_id));
  const topics = getCurrentDisplayedTopics();
  if (state.exportOnlyStarred && topics.filter((t) => state.starredTopicIds.has(t.topic_id)).length === 0) {
    toast('你勾选了「仅导出收藏的选题」，但还没有收藏任何题目', 'warn');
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
  toast('已导出开题研究备忘录（含选题、缺口与页码引证附录）', 'ok');
}

async function resetWorkspace(): Promise<void> {
  state.activeController?.abort();
  state.isBusy = false;
  state.busyStage = null;
  state.step = 1;
  state.step1Tab = 'packs';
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
  toast('已重置，可以重新挑选文献开始', 'ok');
  render();
}

// ============================================================================
// Rendering (Flat, Clarified, Progressive Disclosure)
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
    return `<div style="padding:48px 0;text-align:center;color:var(--text-muted);">正在加载文献目录…</div>`;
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

  const constraintCount =
    (state.constraints.research_interest.trim() ? 1 : 0) +
    state.constraints.preferred_data.length +
    state.constraints.preferred_methods.length;

  let tabBody = '';
  if (state.step1Tab === 'packs') {
    tabBody = `
      <div class="pack-grid">
        ${cat.presetPacks
          .map((p) => {
            const cover = PACK_COVERS[p.id];
            const isSel = state.activePackId === p.id;
            return `
              <article class="pack-card ${isSel ? 'selected' : ''}">
                ${cover ? `<img class="pack-cover" src="./covers/${cover.image}.webp" alt="" />` : ''}
                <div class="pack-body">
                  <h2 class="pack-name">${escapeHtml(cover?.title ?? p.name)}</h2>
                  <div class="pack-meta">${p.count} 篇文献<span aria-hidden="true">·</span>${cover?.language ?? '主题文献包'}</div>
                  <p class="pack-question">${escapeHtml(cover?.question ?? p.desc)}</p>
                  <div class="pack-actions">
                    <button class="btn btn-sm btn-ghost" data-action="select-pack" data-id="${p.id}" aria-pressed="${isSel}">${isSel ? '已选择' : '仅选择'}</button>
                    <button class="btn btn-sm btn-primary" data-action="select-pack-and-go" data-id="${p.id}">开始分析 <span aria-hidden="true">→</span></button>
                  </div>
                </div>
              </article>`;
          })
          .join('')}
      </div>
    `;
  } else if (state.step1Tab === 'library') {
    tabBody = `
      <div class="toolbar">
        <div class="toolbar-left">
          <div class="pill-tabs">
            ${['ALL', 'A', 'B', 'N', 'W']
              .map(
                (s) =>
                  `<button class="pill-tab ${state.catalogSeries === s ? 'active' : ''}" data-action="cat-series" data-val="${s}">${
                    s === 'ALL' ? '全部' : `${s} 系列`
                  }</button>`
              )
              .join('')}
          </div>
          <input id="catSearchInput" class="input" style="width:260px;" aria-label="搜索文献" placeholder="标题、作者、年份或编号" value="${escapeHtml(state.catalogSearch)}" />
        </div>
        <div class="toolbar-right">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--text-secondary);cursor:pointer;">
            <input id="onlyDemoToggle" type="checkbox" ${state.onlyShowDemo24 ? 'checked' : ''} />
            仅看免配置文献（24 篇）
          </label>
        </div>
      </div>
      <div class="table-wrap catalog-scroll">
        <table>
          <thead>
            <tr>
              <th style="width:44px;">选择</th>
              <th style="width:68px;">编号</th>
              <th>论文标题与作者</th>
              <th style="width:72px;">年份</th>
              <th style="width:66px;">语种</th>
              <th style="width:70px;">页数</th>
              <th style="width:130px;">可用状态</th>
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
                    <td><input type="checkbox" data-action="toggle-sample" data-id="${c.doc_id}" ${checked ? 'checked' : ''} ${unreadable ? 'disabled' : ''} /></td>
                    <td><strong>${c.doc_id}</strong></td>
                    <td>
                      <div style="font-weight:600;color:var(--text);">${escapeHtml(c.title)}</div>
                      <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(c.authors)}</div>
                    </td>
                    <td>${c.year}</td>
                    <td><span class="badge ${c.language === 'en' ? 'badge-blue' : 'badge-gray'}">${c.language === 'en' ? '英文' : '中文'}</span></td>
                    <td>${c.page_count} 页</td>
                    <td>
                      ${
                        unreadable
                          ? `<span class="badge badge-red">扫描件不可读</span>`
                          : c.has_preparsed_evidence
                          ? `<span class="badge badge-green">免配置可用</span>`
                          : `<span class="badge badge-gray">需填 API Key</span>`
                      }
                    </td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  } else {
    tabBody = `
      <div id="uploadZone" class="upload-zone">
        <div>
          <div style="font-weight:700;font-size:15px;margin-bottom:4px;">把你的论文 PDF 拖到这里，或点击右侧选择</div>
          <div style="font-size:13px;color:var(--text-muted);">
            支持 5–20 篇中英文 PDF（单篇 ≤25MB），纯浏览器本地读取不留存隐私；扫描件或加密文件会自动跳过不影响其它论文。
          </div>
        </div>
        <label class="btn btn-primary">
          ＋ 选择本地 PDF
          <input id="localPdfInput" type="file" multiple accept=".pdf" style="display:none;" />
        </label>
      </div>
      ${
        state.mode === 'demo'
          ? `<div class="banner banner-blue" style="margin-top:14px;">
              <span>解析自备 PDF 需要在模型设置中填写 API Key。</span>
              <button class="btn btn-sm btn-soft" data-action="open-settings">去填写 API Key</button>
            </div>`
          : ''
      }
      ${
        state.localFiles.length > 0
          ? `<div class="local-file-list">
              ${state.localFiles
                .map(
                  (f) => `
                <div class="local-file-row">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="badge ${f.status === 'ready' ? 'badge-green' : 'badge-red'}">${
                      f.status === 'ready' ? `已读取 · ${f.page_count} 页` : '已跳过'
                    }</span>
                    <strong>${escapeHtml(f.file_name)}</strong>
                    <span style="color:var(--text-muted);font-size:12.5px;">${f.size_mb} MB</span>
                    ${f.error_message ? `<span class="badge badge-red">${escapeHtml(f.error_message)}</span>` : ''}
                  </div>
                  <button class="btn btn-sm btn-ghost" style="color:var(--rose);" data-action="remove-local" data-id="${f.doc_id}">移除</button>
                </div>`
                )
                .join('')}
            </div>`
          : ''
      }
    `;
  }

  return `
    <div class="stage-intro">
      <div>
        <h1 class="stage-heading">选择研究文献</h1>
        <p class="stage-lead">选择一组文献，比较研究结论，寻找可以写进开题报告的问题。</p>
      </div>
    </div>

    ${
      totalSel > 20
        ? `<div class="banner banner-amber"><span>当前已选 <strong>${totalSel}</strong> 篇（超过建议的 20 篇），实时分析耗时与模型费用会上升，建议先精简到 20 篇以内。</span></div>`
        : ''
    }

    <div class="source-tabs" role="group" aria-label="文献来源">
      <button class="source-tab ${state.step1Tab === 'packs' ? 'active' : ''}" data-action="step1-tab" data-val="packs" aria-pressed="${state.step1Tab === 'packs'}">
        主题文献包 <span class="tab-count">${cat.presetPacks.length}</span>
      </button>
      <button class="source-tab ${state.step1Tab === 'library' ? 'active' : ''}" data-action="step1-tab" data-val="library" aria-pressed="${state.step1Tab === 'library'}">
        课程文献库 <span class="tab-count">${cat.catalog.length}</span>
      </button>
      <button class="source-tab ${state.step1Tab === 'upload' ? 'active' : ''}" data-action="step1-tab" data-val="upload" aria-pressed="${state.step1Tab === 'upload'}">
        导入 PDF ${state.localFiles.length ? `<span class="tab-count">${state.localFiles.length}</span>` : ''}
      </button>
    </div>

    ${tabBody}

    <div class="flat-section">
      <button class="collapse-bar" data-action="toggle-constraints" aria-expanded="${state.constraintsOpen}">
        <span><strong>研究偏好</strong><span class="constraint-summary">${constraintCount ? `已设定 ${constraintCount} 项` : '可选 · 限定研究方向、数据或方法'}</span></span>
        <span class="disclosure-arrow" aria-hidden="true"></span>
      </button>
      ${
        state.constraintsOpen
          ? `<div class="collapse-body">
              <div class="form-group">
                <label class="form-label">你最想研究的方向或关键词</label>
                <input id="interestInput" class="input" style="width:100%;" placeholder="例如：生成式AI对中国青年就业与技能溢价的影响" value="${escapeHtml(state.constraints.research_interest)}" />
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:18px;">
                <div>
                  <label class="form-label">手头能拿到的公开数据（可多选）</label>
                  <div class="chip-group">
                    ${DATA_OPTIONS.map(
                      (d) =>
                        `<button class="filter-chip ${state.constraints.preferred_data.includes(d) ? 'selected' : ''}" data-action="toggle-constraint" data-field="preferred_data" data-val="${d}">${d}</button>`
                    ).join('')}
                  </div>
                </div>
                <div>
                  <label class="form-label">偏好的实证计量方法（可多选）</label>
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
    </div>
  `;
}

function renderStep2(): string {
  if (state.isBusy && state.busyStage === 'extract') {
    const pct = state.progress.total > 0 ? Math.round((state.progress.done / state.progress.total) * 100) : 0;
    const etaLabel =
      state.progress.etaSeconds === null
        ? '正在估算剩余时间…'
        : `预计还需约 ${state.progress.etaSeconds} 秒`;
    return `
      <div class="progress-panel">
        <h2 style="margin:0 0 8px;font-size:18px;">正在为您逐篇整理文献对比表…</h2>
        <p style="color:var(--text-secondary);margin:0 0 12px;">
          已完成 <strong>${state.progress.done} / ${state.progress.total}</strong> 篇 · ${etaLabel}
          ${state.progress.downgradedTo1 ? '<span class="badge badge-amber" style="margin-left:6px;">限流降速保稳中</span>' : ''}
        </p>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        <div style="font-size:13px;color:var(--text-muted);margin:8px 0 16px;">正在处理：${escapeHtml(state.progress.current)}</div>
        <div style="max-height:200px;overflow-y:auto;border-top:1px solid var(--border);padding-top:8px;margin-bottom:16px;font-size:13px;">
          ${state.progress.items
            .map(
              (it) =>
                `<div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px dashed var(--border);">
                  <span>${escapeHtml(it.label)}</span>
                  <span class="badge ${
                    it.status === 'success'
                      ? 'badge-green'
                      : it.status === 'failed'
                      ? 'badge-red'
                      : it.status === 'running'
                      ? 'badge-blue'
                      : 'badge-gray'
                  }">${it.status === 'success' ? '已完成' : it.status === 'failed' ? `跳过：${escapeHtml(it.message || '')}` : it.status === 'running' ? '整理中…' : '等待中'}</span>
                </div>`
            )
            .join('')}
        </div>
        <div style="text-align:right;">
          <button class="btn" data-action="cancel-busy">停止整理</button>
        </div>
      </div>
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
    <div class="stage-intro">
      <div>
        <h1 class="stage-heading">文献对比表</h1>
        <p class="stage-lead">比较各篇论文的变量、方法与结论。点击页码核对原文，勾选要继续分析的文献。</p>
      </div>
      <div class="result-actions">
        <div class="pill-tabs" role="group" aria-label="表格视图">
          <button class="pill-tab ${!isFull ? 'active' : ''}" aria-pressed="${!isFull}" data-action="matrix-view" data-val="compact">精简视图</button>
          <button class="pill-tab ${isFull ? 'active' : ''}" aria-pressed="${isFull}" data-action="matrix-view" data-val="full">完整视图</button>
        </div>
        <button class="btn btn-soft" data-action="export-csv" ${state.matrixCheckedIds.size === 0 ? 'disabled' : ''}>导出 CSV</button>
      </div>
    </div>

    ${
      state.stale[2]
        ? `<div class="banner banner-amber">
            <span>你在第 1 步调整了文献清单，是否按最新清单刷新对比表？</span>
            <button class="btn btn-sm btn-primary" data-action="recompute-step2">刷新对比表</button>
          </div>`
        : ''
    }
    ${
      failedItems.length > 0
        ? `<div class="banner banner-rose">
            <span>${failedItems.length} 篇文献整理失败已跳过，其余 ${rows.length} 篇不受影响。</span>
            <button class="btn btn-sm" data-action="retry-failed-docs">重试失败篇目</button>
          </div>`
        : ''
    }

    <div class="toolbar matrix-filters">
      <div class="toolbar-left">
        <select id="matrixLangSelect" class="select" aria-label="文献语种">
          <option value="ALL" ${state.matrixLang === 'ALL' ? 'selected' : ''}>中英文全部</option>
          <option value="zh" ${state.matrixLang === 'zh' ? 'selected' : ''}>仅中文期刊</option>
          <option value="en" ${state.matrixLang === 'en' ? 'selected' : ''}>仅英文论文</option>
        </select>
        <select id="matrixMethodSelect" class="select" aria-label="计量方法">
          <option value="ALL" ${state.matrixMethod === 'ALL' ? 'selected' : ''}>全部计量方法</option>
          ${['DID', 'IV', '面板FE', 'OLS', 'RDD', '理论或综述', '其他']
            .map((m) => `<option value="${m}" ${state.matrixMethod === m ? 'selected' : ''}>${m}</option>`)
            .join('')}
        </select>
        <input id="matrixSearchInput" class="input" aria-label="搜索文献对比表" placeholder="搜索论文、变量或结论" value="${escapeHtml(state.matrixSearch)}" />
      </div>
      <span class="result-count">显示 ${rows.length} 篇 · 已勾选 ${state.matrixCheckedIds.size} 篇</span>
    </div>

    <div class="table-wrap result-table" tabindex="0" role="region" aria-label="文献对比表，可横向滚动">
      <table class="${isFull ? 'full-matrix' : 'compact-matrix'}">
        <thead>
          <tr>
            <th style="width:42px;">纳入</th>
            <th style="width:${isFull ? '160px' : '17%'};">论文</th>
            ${isFull ? '<th style="min-width:170px;">研究问题</th>' : ''}
            <th style="width:${isFull ? '185px' : '19%'};">核心解释变量 X</th>
            <th style="width:${isFull ? '155px' : '15%'};">被解释变量 Y</th>
            ${isFull ? '<th style="min-width:165px;">数据与样本</th>' : ''}
            <th style="width:${isFull ? '155px' : '15%'};">识别方法</th>
            <th style="width:${isFull ? '260px' : '24%'};">核心结论与原文页码</th>
            ${isFull ? '<th style="min-width:190px;">机制与异质性</th><th style="min-width:180px;">作者自述局限</th>' : ''}
            <th style="width:88px;">人工核对</th>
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
                  <td><input type="checkbox" aria-label="纳入 ${escapeHtml(r.doc_id)}" data-action="toggle-matrix-check" data-id="${r.doc_id}" ${checked ? 'checked' : ''} /></td>
                  <td>
                    <div style="font-weight:700;color:var(--primary);display:flex;align-items:center;gap:6px;">
                      ${escapeHtml(r.doc_id)}
                      ${
                        state.mode === 'byok'
                          ? `<button class="btn btn-sm btn-ghost" style="padding:1px 5px;font-size:11.5px;" title="重新调用模型抽取此篇" data-action="force-reextract" data-id="${r.doc_id}">重抽</button>`
                          : ''
                      }
                    </div>
                    <div style="font-size:13px;font-weight:600;margin-top:2px;">${escapeHtml(r.citation_label)}</div>
                    <div style="margin-top:6px;display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
                      <span class="badge ${r.language === 'en' ? 'badge-blue' : 'badge-gray'}">${r.language === 'en' ? '英文' : '中文'}</span>
                      ${r.truncated_info ? `<span class="badge badge-amber">${escapeHtml(r.truncated_info.label)}</span>` : ''}
                      ${
                        !isFull
                          ? `<button class="btn btn-sm btn-ghost" style="padding:2px 6px;font-size:12px;" data-action="toggle-expand" data-id="${r.doc_id}">${
                              exp ? '收起详情 ▲' : '看全部 9 项 ▼'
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
                    <div style="margin-top:5px;display:flex;gap:4px;flex-wrap:wrap;">
                      ${(r.method_tags || []).map((m) => `<span class="badge badge-gray">${escapeHtml(m)}</span>`).join('')}
                    </div>
                  </td>
                  <td>
                    <div style="margin-bottom:5px;"><span class="badge ${dir.cls}">${dir.name}</span></div>
                    <div>${escapeHtml(r.core_findings)}</div>
                    <div style="margin-top:7px;">
                      ${(r.verified_quotes || [])
                        .map(
                          (q) =>
                            `<button class="quote-chip" data-action="open-quote" data-id="${q.quote_id}" title="点击查看原论文标黄片段">
                              <span class="dot" style="${q.verified_status === 'unverified' ? 'background:var(--rose);' : ''}"></span>
                              查原文 ${escapeHtml(q.doc_id)} · P.${q.matched_page_num ?? q.page_num}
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
          ${rows.length === 0 ? `<tr><td colspan="${isFull ? 11 : 7}" class="matrix-empty">没有符合条件的文献。请调整筛选条件或搜索词。</td></tr>` : ''}
        </tbody>
      </table>
    </div>
  `;
}

function renderStep3(): string {
  if (state.isBusy && state.busyStage === 'gaps') {
    return `
      <div class="progress-panel" style="text-align:center;">
        <h2 style="margin:0 0 8px;font-size:18px;">正在交叉比对论文，为您定位研究缺口…</h2>
        <p style="color:var(--text-secondary);margin:0 0 18px;">每条研究缺口都必须关联至少 2 篇已选论文，并严格绑定真实原文页码。</p>
        <button class="btn" data-action="cancel-busy">停止分析</button>
      </div>
    `;
  }

  const allMatched = getCurrentGaps();
  const filtered = state.gapFilter === 'ALL' ? allMatched : allMatched.filter((g) => g.gap_type === state.gapFilter);
  const quoteIdx = buildQuoteIndex();

  return `
    <div class="stage-intro">
      <div>
        <h1 class="stage-heading">研究缺口</h1>
        <p class="stage-lead">选择 1–3 个值得继续研究的缺口，可添加自己的想法，一起带入开题方案。</p>
      </div>
      <span class="result-count">已选 ${state.selectedGapIds.size} / 3 个缺口</span>
    </div>

    ${
      state.stale[3]
        ? `<div class="banner banner-amber">
            <span>你在第 2 步调整了入选文献，建议刷新研究缺口确保与所选论文一致。</span>
            <button class="btn btn-sm btn-primary" data-action="recompute-step3">按最新 ${state.matrixCheckedIds.size} 篇刷新缺口</button>
          </div>`
        : ''
    }
    ${
      state.constraintUpdatedBanner
        ? `<div class="banner banner-blue">
            <span>你的研究偏好已更新，第 2 步对比表无需重跑；进入第 4 步时会按新偏好优先排序选题。</span>
            <button class="btn btn-sm" data-action="dismiss-constraint-banner">知道了</button>
          </div>`
        : ''
    }

    <div class="toolbar gap-filters">
      <div class="pill-tabs" role="group" aria-label="按缺口类型筛选">
        <button class="pill-tab ${state.gapFilter === 'ALL' ? 'active' : ''}" aria-pressed="${state.gapFilter === 'ALL'}" data-action="gap-filter" data-val="ALL">全部 (${allMatched.length})</button>
        ${(Object.keys(GAP_TYPE_NAMES) as GapType[])
          .map((k) => {
            const cnt = allMatched.filter((g) => g.gap_type === k).length;
            return `<button class="pill-tab ${state.gapFilter === k ? 'active' : ''}" aria-pressed="${state.gapFilter === k}" data-action="gap-filter" data-val="${k}">${GAP_TYPE_NAMES[k]} (${cnt})</button>`;
          })
          .join('')}
      </div>
    </div>

    ${
      filtered.length === 0 && allMatched.length > 0
        ? `<div class="results-empty">当前文献没有这一类型的缺口。<button class="btn btn-sm" data-action="gap-filter" data-val="ALL">查看全部缺口</button></div>`
        : filtered.length === 0
        ? `<div class="banner banner-rose" style="display:block;padding:20px;">
            <strong>当前这几篇自由组合的论文，在免配置演示库里没有直接成对的预置缺口</strong>
            <p style="margin:8px 0 12px;">建议回到第 1 步选一套推荐主题文献包（或回第 2 步多勾选几篇），也可以配置模型 API 对任意组合实时推理。</p>
            <button class="btn btn-sm btn-primary" data-action="jump-step" data-val="1">回到第 1 步选推荐包</button>
          </div>`
        : `<div class="gap-list">
            ${filtered
              .map((g) => {
                const checked = state.selectedGapIds.has(g.gap_id);
                const locked = !checked && state.selectedGapIds.size >= 3;
                return `
                  <article class="gap-card ${checked ? 'selected' : ''}">
                    <div class="gap-header">
                      <div style="flex:1;">
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                          <span class="badge ${GAP_BADGE_CLS[g.gap_type]}">${GAP_TYPE_NAMES[g.gap_type]}</span>
                          <span class="result-meta">${g.related_doc_ids.length} 篇文献 · ${g.related_doc_ids.map(escapeHtml).join('、')}</span>
                        </div>
                        <h2 class="gap-title">${escapeHtml(g.title)}</h2>
                      </div>
                      <label style="display:flex;align-items:center;gap:7px;font-weight:600;color:${checked ? 'var(--primary)' : 'var(--text-secondary)'};cursor:${locked ? 'not-allowed' : 'pointer'};white-space:nowrap;">
                        <input type="checkbox" data-action="toggle-gap" data-id="${g.gap_id}" ${checked ? 'checked' : ''} ${locked ? 'disabled' : ''} />
                        ${checked ? '已选定' : locked ? '最多选 3 个' : '选这个缺口'}
                      </label>
                    </div>
                    <p style="margin:6px 0 10px;color:var(--text-secondary);font-size:14px;">${escapeHtml(g.description)}</p>
                    ${
                      g.contrast_sides
                        ? `<div class="contrast-row">
                            <div class="contrast-item side-a"><strong>观点 A（${g.contrast_sides.side_a_docs.join('、')}）：</strong>${escapeHtml(g.contrast_sides.side_a_label)}</div>
                            <div class="contrast-item side-b"><strong>观点 B（${g.contrast_sides.side_b_docs.join('、')}）：</strong>${escapeHtml(g.contrast_sides.side_b_label)}</div>
                          </div>`
                        : ''
                    }
                    <div style="margin-top:8px;">
                      <span class="result-meta">原文依据</span>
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
                      aria-label="关于${escapeHtml(g.title)}的个人备注" placeholder="添加研究想法（可选，将随方案导出）"
                      value="${escapeHtml(state.gapNotes[g.gap_id] ?? g.user_note ?? '')}" />
                  </article>`;
              })
              .join('')}
          </div>`
    }
  `;
}

function renderStep4(): string {
  if (state.isBusy && state.busyStage === 'topics') {
    return `
      <div class="progress-panel" style="text-align:center;">
        <h2 style="margin:0 0 8px;font-size:18px;">正在为您生成可直接开题的实证选题方案…</h2>
        <p style="color:var(--text-secondary);margin:0 0 18px;">每个方案都会给出中英文题目、变量与识别策略、公开数据源及审稿内生性应对。</p>
        <button class="btn" data-action="cancel-busy">停止生成</button>
      </div>
    `;
  }

  const topics = getCurrentDisplayedTopics();
  const quoteIdx = buildQuoteIndex();

  return `
    <div class="stage-intro">
      <div>
        <h1 class="stage-heading">开题选题方案</h1>
        <p class="stage-lead">共 ${topics.length} 个方案。比较研究问题、识别策略与数据来源，收藏要和导师讨论的选题。</p>
      </div>
      <div class="result-actions">
        <button class="btn" data-action="regenerate-topics" ${state.isBusy ? 'disabled' : ''}>更换未收藏选题</button>
        <label style="display:flex;align-items:center;gap:5px;font-size:13px;color:var(--text-secondary);cursor:pointer;">
          <input id="exportOnlyStarredToggle" type="checkbox" ${state.exportOnlyStarred ? 'checked' : ''} />
          仅导出收藏的 (${state.starredTopicIds.size})
        </label>
        <button class="btn btn-primary" data-action="export-md">导出开题备忘录 (.md)</button>
      </div>
    </div>

    ${
      state.stale[4]
        ? `<div class="banner banner-amber">
            <span>你在前面修改了偏好、缺口或备注，建议点击重新生成最新的选题方案。</span>
            <button class="btn btn-sm btn-primary" data-action="recompute-step4">按最新设置刷新选题</button>
          </div>`
        : ''
    }

    <div class="topic-grid">
      ${topics
        .map((t, idx) => {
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
                  <div class="topic-meta">
                    <span class="result-meta">方案 ${idx + 1} · 缺口 ${t.linked_gap_ids.map(escapeHtml).join(', ')}</span>
                    <span class="badge ${ratingCls}">可行性 · ${escapeHtml(t.feasibility_assessment.rating)}</span>
                    ${(t.matched_constraint_tags || [])
                      .map((tag) => `<span class="badge badge-green">✓ 命中偏好：${escapeHtml(tag)}</span>`)
                      .join('')}
                  </div>
                  <h2 class="topic-title-zh">${escapeHtml(t.title_zh)}</h2>
                  <div class="topic-title-en">${escapeHtml(t.title_en)}</div>
                </div>
                <div style="display:flex;gap:6px;flex-shrink:0;">
                  <button class="btn btn-sm ${starred ? 'btn-soft' : ''}" aria-pressed="${starred}" data-action="toggle-star" data-id="${t.topic_id}">
                    ${starred ? '已收藏' : '收藏'}
                  </button>
                  <button class="btn btn-sm" data-action="copy-topic" data-id="${t.topic_id}">复制文本</button>
                </div>
              </div>

              <div class="topic-rq">
                <strong>研究问题</strong>${escapeHtml(t.research_question)}
              </div>

              <div class="topic-columns">
                <div>
                  <h3 class="topic-col-title">实证设计思路</h3>
                  <div class="kv-row"><strong>被解释变量（Y）：</strong>${escapeHtml(t.empirical_design.y_var)}</div>
                  <div class="kv-row"><strong>核心解释变量（X）：</strong>${escapeHtml(t.empirical_design.x_measure)}</div>
                  <div class="kv-row"><strong>识别策略：</strong>${escapeHtml(t.empirical_design.identification_strategy)}</div>
                  <div class="kv-row"><strong>机制检验：</strong>${escapeHtml(t.empirical_design.mechanisms)}</div>
                  <div class="kv-row"><strong>异质性分析：</strong>${escapeHtml(t.empirical_design.heterogeneity)}</div>
                </div>
                <div>
                  <h3 class="topic-col-title">数据来源与研究风险</h3>
                  <div class="kv-row">
                    <strong>推荐公开数据：</strong>
                    <div style="margin-top:5px;display:flex;flex-wrap:wrap;gap:5px;">
                      ${t.feasibility_assessment.suggested_public_data
                        .map((d) => `<span class="badge badge-blue">${escapeHtml(d)}</span>`)
                        .join('')}
                    </div>
                  </div>
                  <div class="kv-row" style="margin-top:10px;"><strong>容易被质疑的风险点：</strong>${escapeHtml(t.feasibility_assessment.endogeneity_and_review_risks)}</div>
                  <div class="kv-row"><strong>建议怎么回应：</strong>${escapeHtml(t.feasibility_assessment.mitigation_plan)}</div>
                </div>
              </div>

              <div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;">
                <span class="result-meta">原文依据</span>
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
  `;
}

function renderEvidenceDrawerContent(): string {
  const q = state.currentQuote;
  if (!q) return '';
  if (state.evidenceDrawerLoading) {
    return `<p style="color:var(--text-muted);">正在打开原论文第 ${q.page_num} 页并核对原文…</p>`;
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
          ? `<span class="badge badge-green">✓ ${isAdjacent ? `在相邻第 ${displayPage} 页核对命中` : '已核对原文无编造'}</span>`
          : `<span class="badge badge-red">⚠ 待人工核验${vd?.reason ? `（${escapeHtml(vd.reason)}）` : ''}</span>`
      }
    </div>
    <div style="font-size:13px;color:var(--text-secondary);margin-bottom:12px;">
      <strong>原论文：</strong>${escapeHtml(fileName)}
    </div>
    <div style="font-size:12.5px;font-weight:600;color:var(--text-secondary);margin:10px 0 6px;">原论文第 ${displayPage} 页原文（已标黄定位）</div>
    <div class="evidence-context">
      ${state.evidencePageText ? renderHighlightedPage(state.evidencePageText, vd?.highlightRange || null) : '（未加载到该页原文）'}
    </div>
    ${
      lang === 'en' && q.zh_gloss
        ? `<div class="gloss-box"><strong>英文原文中文大意：</strong><br/>${escapeHtml(q.zh_gloss)}</div>`
        : ''
    }
  `;
}

function renderBottomBar(): string {
  if (state.step === 1) {
    const n = totalSelectedCount();
    let hint = '选择文献后即可生成对比表。';
    let warn = false;
    if (n === 1) {
      hint = '已选 1 篇：可先生成单篇对比表；但要找出跨论文研究缺口，至少需要 2 篇。';
      warn = true;
    } else if (n >= 2) {
      hint = `已选 ${n} 篇文献`;
    }
    return `
      <div class="gate-hint ${warn ? 'warn' : ''}">${hint}</div>
      <button class="btn btn-primary" data-action="go-step2" ${n === 0 || state.isBusy ? 'disabled' : ''}>
        生成文献对比表 →
      </button>
    `;
  }
  if (state.step === 2) {
    const m = state.matrixCheckedIds.size;
    const blocked = m < 2;
    return `
      <div style="display:flex;align-items:center;gap:12px;">
        <button class="btn" data-action="jump-step" data-val="1" ${state.isBusy ? 'disabled' : ''}>← 上一步：重选文献</button>
        <span class="gate-hint ${blocked ? 'warn' : ''}">
          ${blocked ? `找研究缺口至少需要勾选 2 篇文献（当前 ${m} 篇）` : `已勾选 ${m} 篇文献参与对比分析`}
        </span>
      </div>
      <button class="btn btn-primary" data-action="go-step3" ${blocked || state.isBusy ? 'disabled' : ''}>
        下一步：找出研究缺口（${m} 篇）→
      </button>
    `;
  }
  if (state.step === 3) {
    const k = state.selectedGapIds.size;
    const blocked = k === 0;
    return `
      <div style="display:flex;align-items:center;gap:12px;">
        <button class="btn" data-action="jump-step" data-val="2" ${state.isBusy ? 'disabled' : ''}>← 上一步：看对比表</button>
        <span class="gate-hint ${blocked ? 'warn' : ''}">
          ${blocked ? '请先勾选 1–3 个你感兴趣的研究缺口' : `已选定 ${k} 个研究缺口`}
        </span>
      </div>
      <button class="btn btn-primary" data-action="go-step4" ${blocked || state.isBusy ? 'disabled' : ''}>
        下一步：生成开题选题（${k} 个缺口）→
      </button>
    `;
  }
  return `
    <div style="display:flex;align-items:center;gap:12px;">
      <button class="btn" data-action="jump-step" data-val="3" ${state.isBusy ? 'disabled' : ''}>← 上一步：重选缺口</button>
      <span class="gate-hint">全部 4 步已完成！可导出开题备忘录和 Excel 表格直接用于开题汇报。</span>
    </div>
    <div style="display:flex;gap:8px;">
      <button class="btn btn-soft" data-action="export-csv">导出 Excel 表格 (.csv)</button>
      <button class="btn btn-primary" data-action="export-md">导出开题备忘录 (.md)</button>
    </div>
  `;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const activeDocs = getActiveDocIds();
  const steps = [
    {
      num: 1 as const,
      title: '选择文献',
      desc: activeDocs.length > 0 ? `已选 ${activeDocs.length} 篇文献` : '选主题包或上传 PDF',
    },
    {
      num: 2 as const,
      title: '文献对比',
      desc: state.maxCompletedStep >= 2 ? `已纳入 ${state.matrixCheckedIds.size} 篇对比` : '变量、方法与核心结论',
    },
    {
      num: 3 as const,
      title: '研究缺口',
      desc: state.maxCompletedStep >= 3 ? `已勾选 ${state.selectedGapIds.size} 个缺口` : '挑 1–3 个创新切口',
    },
    {
      num: 4 as const,
      title: '选题方案',
      desc:
        state.maxCompletedStep >= 4
          ? `${state.displayedTopicIds.length} 个方案 · 收藏 ${state.starredTopicIds.size}`
          : '实证设计与一键导出',
    },
  ];

  const previousStep = root.querySelector('main')?.dataset.step;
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
  const previewIds = activeDocs.slice(0, 12);
  const moreCount = Math.max(0, activeDocs.length - previewIds.length);

  root.innerHTML = `
    <div class="app-shell ${state.workspaceToolsOpen ? 'tools-open' : ''}">
      <aside class="sidebar" aria-label="研究工作台导航">
        <div class="sidebar-top">
          <div class="brand">
            <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
            <div>
              <div class="brand-row">
                <span class="brand-title">GapFunnel</span>
              </div>
              <span class="brand-sub">经管文献研究台 <span class="mvp-pill">v1.3</span></span>
            </div>
            <button class="mobile-tools" data-action="toggle-tools" aria-expanded="${state.workspaceToolsOpen}">${state.workspaceToolsOpen ? '收起工具' : '工作区工具'}</button>
          </div>

          <nav aria-label="四步研究流程">
            <div class="side-label">研究流程</div>
            <div class="side-steps">
              ${steps
                .map((s) => {
                  const isActive = state.step === s.num;
                  const isDone = state.maxCompletedStep >= s.num && !isActive;
                  const canClick = (s.num <= state.maxCompletedStep || s.num === 1) && !state.isBusy;
                  const isStale = s.num >= 2 ? state.stale[s.num as 2 | 3 | 4] : false;
                  return `
                    <button class="step-item ${isActive ? 'active' : ''} ${isDone ? 'done' : ''} ${canClick ? 'clickable' : ''}"
                      aria-current="${isActive ? 'step' : 'false'}" data-action="jump-step" data-val="${s.num}" ${canClick ? '' : 'disabled'}>
                      <span class="step-num">${isDone ? '✓' : s.num}</span>
                      <div>
                        <div class="step-title">${s.title} ${isStale ? '<span class="stale-dot">需刷新</span>' : ''}</div>
                        <div class="step-desc">${s.desc}</div>
                      </div>
                    </button>`;
                })
                .join('')}
            </div>
          </nav>

          <div class="side-section">
            <div class="side-label">已选文献 <span class="side-count">${activeDocs.length}</span></div>
            ${
              activeDocs.length === 0
                ? `<p class="side-empty">选中的文献会显示在这里。</p>`
                : `<div class="side-corpus-chips">
                    ${previewIds.map((id) => `<span class="doc-mini">${escapeHtml(id)}</span>`).join('')}
                    ${moreCount > 0 ? `<span class="doc-mini">+${moreCount}</span>` : ''}
                  </div>`
            }
          </div>

          <div class="side-section" ${csvDisabled && mdDisabled ? 'hidden' : ''}>
            <div class="side-label">导出研究成果</div>
            <div class="side-export-list">
              <button class="btn btn-sm btn-block" data-action="export-csv" ${csvDisabled ? 'disabled' : ''}>
                导出 Excel 对比表 (.csv)
              </button>
              <button class="btn btn-sm btn-block" data-action="export-md" ${mdDisabled ? 'disabled' : ''}>
                导出开题备忘录 (.md)
              </button>
            </div>
          </div>
        </div>

        <div class="sidebar-bottom">
          <div class="side-label" style="margin-bottom:2px;">运行模式</div>
          <div class="mode-switch" role="group" aria-label="使用模式">
            <button class="mode-btn ${state.mode === 'demo' ? 'active' : ''}" data-action="switch-mode" data-val="demo" ${state.isBusy ? 'disabled' : ''}>免配置体验</button>
            <button class="mode-btn ${state.mode === 'byok' ? 'active' : ''}" data-action="switch-mode" data-val="byok" ${state.isBusy ? 'disabled' : ''}>自备 API</button>
          </div>
          <div class="side-bottom-row">
            <button class="btn btn-sm btn-ghost" data-action="confirm-reset" ${state.isBusy ? 'disabled' : ''}>重置工作区</button>
          </div>
        </div>
      </aside>

      <div class="workspace-main">
        <header class="workspace-bar">
          <div class="workspace-path">研究工作台<span aria-hidden="true">/</span><strong>${steps[state.step - 1].title}</strong></div>
          <button class="settings-link" data-action="open-settings">模型设置${state.byok.apiKey ? ' · 已配置' : ''}</button>
        </header>
        <main class="container" data-step="${state.step}">${mainHtml}</main>
        ${state.step === 1 && state.step1Tab === 'packs' && totalSelectedCount() === 0 ? '' : `<div class="bottom-bar"><div class="bottom-bar-inner">${renderBottomBar()}</div></div>`}
      </div>
    </div>

    <div class="drawer-backdrop ${state.drawerMode !== 'none' ? 'open' : ''}" data-action="close-drawers"></div>

    <aside class="drawer ${state.drawerMode === 'evidence' ? 'open' : ''}" ${state.drawerMode === 'evidence' ? '' : 'inert'} aria-label="原文核对抽屉">
      <div class="drawer-head">
        <div>
          <div style="font-weight:700;font-size:15.5px;">原文核对</div>
          <div style="font-size:12.5px;color:var(--text-muted);">直接对照原 PDF 物理页，杜绝编造</div>
        </div>
        <button class="btn btn-sm" data-action="close-drawers">关闭</button>
      </div>
      <div class="drawer-body">${renderEvidenceDrawerContent()}</div>
      <div class="drawer-foot">
        <span style="font-size:12px;color:var(--text-muted);">所有结论均可点回原文</span>
        <button class="btn btn-primary btn-sm" data-action="copy-quote">复制标准引文</button>
      </div>
    </aside>

    <aside class="drawer ${state.drawerMode === 'settings' ? 'open' : ''}" ${state.drawerMode === 'settings' ? '' : 'inert'} aria-label="模型设置">
      <div class="drawer-head">
        <div>
          <div style="font-weight:700;font-size:15.5px;">模型 API 设置</div>
          <div style="font-size:12.5px;color:var(--text-muted);">密钥仅存在你的本机浏览器里，可随时清除</div>
        </div>
        <button class="btn btn-sm" data-action="close-drawers">关闭</button>
      </div>
      <div class="drawer-body">
        <div class="form-group">
          <label class="form-label">一键填入常用大模型接口</label>
          <div class="chip-group">
            <button class="filter-chip" data-action="preset-gw" data-val="deepseek">DeepSeek</button>
            <button class="filter-chip" data-action="preset-gw" data-val="openai">OpenAI</button>
            <button class="filter-chip" data-action="preset-gw" data-val="openrouter">OpenRouter</button>
            <button class="filter-chip" data-action="preset-gw" data-val="qwen">通义千问</button>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">接口地址（Base URL）</label>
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
          <label class="form-label">同时解析篇数（默认 3，遇限流自动放慢）：<span id="cfgConcVal">${state.byok.concurrency}</span></label>
          <input id="cfgConc" type="range" min="1" max="5" value="${state.byok.concurrency}" style="width:100%;" />
        </div>
        ${
          PROXY_AVAILABLE
            ? `<div class="form-group">
                <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-secondary);">
                  <input id="cfgProxy" type="checkbox" ${state.byok.useProxy ? 'checked' : ''} />
                  遇到跨域拦截时启用同源转发代理 (/api/llm-proxy)
                </label>
              </div>`
            : `<div class="banner banner-blue" style="display:block;font-size:12.5px;">
                当前为纯静态网页版，推荐使用支持浏览器直连的 DeepSeek / OpenAI / OpenRouter 接口。
              </div>`
        }
      </div>
      <div class="drawer-foot">
        <button class="btn btn-sm" style="color:var(--rose);" data-action="clear-key">清除本地密钥</button>
        <button class="btn btn-primary btn-sm" data-action="save-settings">保存并启用</button>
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
  if (previousStep && Number(previousStep) !== state.step) window.scrollTo(0, 0);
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
    case 'toggle-tools':
      state.workspaceToolsOpen = !state.workspaceToolsOpen;
      render();
      document.querySelector<HTMLButtonElement>('.mobile-tools')?.focus();
      break;
    case 'switch-mode':
      switchMode(val as RunMode);
      break;
    case 'step1-tab':
      state.step1Tab = val as 'packs' | 'library' | 'upload';
      render();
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
      openModal('重置当前工作区？', '将清空已选文献、核对记录、研究备注和收藏，并清理本地 PDF 缓存，回到第 1 步重新开始。', [
        { label: '取消' },
        { label: '确认重置', primary: true, onClick: () => void resetWorkspace() },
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
      selectPresetPack(id, false);
      break;
    case 'select-pack-and-go':
      selectPresetPack(id, true);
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
      if (t) copyText(buildSingleTopicMarkdown(t, state.starredTopicIds.has(id), buildQuoteIndex()), '已复制该选题方案文本');
      break;
    }
    case 'open-quote':
      void openEvidenceDrawer(id);
      break;
    case 'copy-quote':
      if (state.currentQuote) {
        const q = state.currentQuote;
        const p = state.evidenceVerifyDetail?.matchedPage ?? q.page_num;
        copyText(`[${q.doc_id} · PDF 第 ${p} 页] “${q.verbatim_quote}”`, '已复制带页码的标准引文');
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
        toast(`已填入 ${val.toUpperCase()} 接口预设`);
      }
      break;
    }
    case 'clear-key':
      state.byok = clearByokApiKey();
      toast('已彻底清除本机保存的 API Key', 'ok');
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
      toast('模型配置已保存至本机浏览器', 'ok');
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
        toast('一次最多勾选 3 个缺口，聚焦度更高', 'warn');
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
    if (state.mode === 'demo' && state.step >= 2) {
      await ensurePresetEvidenceLoaded();
    }
    render();
  } catch (err) {
    toast(`初始化目录失败：${(err as Error).message}`, 'warn');
  }
}

void boot();
