import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CSV_HEADERS, generateEvidenceCSV, generateMemoMarkdown } from '../src/lib/exporter';
import {
  matchOfflineGaps,
  rankOfflineTopics,
  rotateTopicsPreservingStarred,
  scoreTopicConstraints,
} from '../src/lib/gapMatcher';
import {
  callChatCompletion,
  extractSinglePaperEvidence,
  LlmClientError,
  runConcurrentQueue,
  sanitizeAndValidateGaps,
  sanitizeAndValidateTopics,
  sanitizeErrorMessage,
} from '../src/lib/llmClient';
import {
  buildPromptTextWithBudget,
  extractPdfFromBuffer,
  ZH_CHAR_BUDGET,
} from '../src/lib/pdfExtractor';
import { MAX_PROXY_BODY_BYTES, validateProxyRequest } from '../src/lib/proxyGuard';
import {
  BYOK_STORAGE_KEY,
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
} from '../src/lib/storage';
import type {
  ByokSettings,
  CatalogData,
  DocumentPages,
  GapType,
  PaperEvidence,
  PersistedWorkspace,
  PresetEvidenceData,
  ResearchGap,
  TopicProposal,
  UserConstraints,
  VerifiedQuote,
} from '../src/lib/types';
import { normalizeEn, normalizeZh, verifyQuoteAgainstPages } from '../src/lib/verifier';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MVP_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(MVP_ROOT, 'public');
const DIST_DIR = path.join(MVP_ROOT, 'dist');
const SRC_DIR = path.join(MVP_ROOT, 'src');
const API_DIR = path.join(MVP_ROOT, 'api');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');
const PAGES_DIR = path.join(DATA_DIR, 'pages');

const VALID_GAP_TYPES = new Set<GapType>([
  'conflict',
  'sample_blank',
  'method_limit',
  'mechanism_blackbox',
  'timeliness_shift',
]);

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

/**
 * Strict RFC 4180 CSV parser for verifying exported CSV structure & escaping.
 */
function parseRfc4180Csv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else if (ch === '"') {
      inQuotes = true;
      i++;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      i++;
    } else if (ch === '\r' && input[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 2;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else {
      field += ch;
      i++;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function buildQuoteIndex(preset: PresetEvidenceData): Record<string, VerifiedQuote> {
  const idx: Record<string, VerifiedQuote> = {};
  for (const ev of Object.values(preset.evidenceByDoc)) {
    for (const q of ev.verified_quotes || []) {
      idx[q.quote_id] = q;
    }
  }
  return idx;
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

// ============================================================================
// 1. AC-01 / AC-02 数据层与三层拆分合规
// ============================================================================
describe('AC-01 / AC-02: 三层数据拆分、58 篇目录分层与首屏加载合规', () => {
  const catalogPath = path.join(DATA_DIR, 'catalog.json');
  const presetPath = path.join(DATA_DIR, 'preset-evidence.json');

  it('public/data/catalog.json < 50KB，含 58 篇文献、24 篇绿标可演示与不可读篇目', () => {
    expect(fs.existsSync(catalogPath)).toBe(true);
    const stat = fs.statSync(catalogPath);
    expect(stat.size).toBeLessThan(50 * 1024);

    const catalog = readJson<CatalogData>(catalogPath);
    expect(catalog.total_docs).toBe(58);
    expect(catalog.catalog).toHaveLength(58);

    const greenDocs = catalog.catalog.filter((d) => d.has_preparsed_evidence);
    const unreadableDocs = catalog.catalog.filter((d) => d.text_quality === 'unreadable');
    const readableGrayDocs = catalog.catalog.filter(
      (d) => d.text_quality === 'ok' && !d.has_preparsed_evidence
    );

    expect(greenDocs).toHaveLength(24);
    expect(unreadableDocs.length).toBeGreaterThan(0);
    expect(readableGrayDocs.length).toBeGreaterThan(0);

    // 不可读篇目不得标为绿标可演示，也不得进入任何预设包
    const unreadableIdSet = new Set(unreadableDocs.map((d) => d.doc_id));
    for (const u of unreadableDocs) {
      expect(u.has_preparsed_evidence).toBe(false);
    }

    const greenIdSet = new Set(greenDocs.map((d) => d.doc_id));
    expect(catalog.presetPacks.length).toBe(3);
    for (const pack of catalog.presetPacks) {
      expect(pack.count).toBe(pack.docIds.length);
      for (const id of pack.docIds) {
        expect(greenIdSet.has(id)).toBe(true);
        expect(unreadableIdSet.has(id)).toBe(false);
      }
    }
  });

  it('public/data/preset-evidence.json < 300KB，且含全部 24 篇绿标文献预解析证据', () => {
    expect(fs.existsSync(presetPath)).toBe(true);
    const stat = fs.statSync(presetPath);
    expect(stat.size).toBeLessThan(300 * 1024);

    const catalog = readJson<CatalogData>(catalogPath);
    const preset = readJson<PresetEvidenceData>(presetPath);
    const greenIds = catalog.catalog.filter((d) => d.has_preparsed_evidence).map((d) => d.doc_id);

    expect(Object.keys(preset.evidenceByDoc)).toHaveLength(24);
    for (const id of greenIds) {
      expect(preset.evidenceByDoc[id]).toBeDefined();
    }
  });

  it('public/data/pages/*.json 总未压缩体积 <= 15MB，且覆盖全部 24 篇绿标演示文献', () => {
    expect(fs.existsSync(PAGES_DIR)).toBe(true);
    const pageFiles = fs.readdirSync(PAGES_DIR).filter((f) => f.endsWith('.json'));
    expect(pageFiles.length).toBeGreaterThanOrEqual(24);

    let totalBytes = 0;
    for (const f of pageFiles) {
      totalBytes += fs.statSync(path.join(PAGES_DIR, f)).size;
    }
    expect(totalBytes).toBeLessThanOrEqual(15 * 1024 * 1024);

    const catalog = readJson<CatalogData>(catalogPath);
    const greenIds = catalog.catalog.filter((d) => d.has_preparsed_evidence).map((d) => d.doc_id);
    for (const id of greenIds) {
      expect(fs.existsSync(path.join(PAGES_DIR, `${id}.json`))).toBe(true);
    }
  });

  it('public/ 与 dist/ 中包含 0 个原始 PDF 二进制文件', () => {
    const publicPdfs = walkFiles(PUBLIC_DIR).filter((f) => f.toLowerCase().endsWith('.pdf'));
    const distPdfs = walkFiles(DIST_DIR).filter((f) => f.toLowerCase().endsWith('.pdf'));
    expect(publicPdfs).toEqual([]);
    expect(distPdfs).toEqual([]);
  });

  it('src/main.ts 首屏 boot() 仅无条件调用 loadCatalog()，不预拉取 preset-evidence.json 或 pages/*.json', () => {
    const mainSource = fs.readFileSync(path.join(SRC_DIR, 'main.ts'), 'utf8');
    const bootMatch = mainSource.match(/async\s+function\s+boot\s*\(\)\s*:\s*Promise<void>\s*\{([\s\S]*?)\n\}/);
    expect(bootMatch).not.toBeNull();
    const bootBody = bootMatch![1];

    // 首屏必须调用 loadCatalog()
    expect(bootBody).toMatch(/await\s+loadCatalog\(\s*\)/);

    // boot() 绝不能加载任何 pages/*.json
    expect(bootBody).not.toMatch(/loadDocumentPages|\/pages\//);

    // 若存在 ensurePresetEvidenceLoaded()，必须严格受限于刷新恢复至 Step >= 2 的条件分支
    if (bootBody.includes('ensurePresetEvidenceLoaded')) {
      expect(bootBody).toMatch(
        /if\s*\(\s*state\.mode\s*===\s*['"]demo['"]\s*&&\s*state\.step\s*>=\s*2\s*\)\s*\{\s*await\s+ensurePresetEvidenceLoaded\(\s*\)/
      );
    }
  });
});

// ============================================================================
// 2. AC-03 / AC-04 / AC-05 / AC-10 业务引擎
// ============================================================================
describe('AC-03 / AC-04 / AC-05 / AC-10: 缺口子集裁剪、约束计分、收藏轮换与 25 张选题卡质量', () => {
  const catalog = readJson<CatalogData>(path.join(DATA_DIR, 'catalog.json'));
  const preset = readJson<PresetEvidenceData>(path.join(DATA_DIR, 'preset-evidence.json'));
  const quoteIndex = buildQuoteIndex(preset);

  it('AC-03: 全部 24 篇绿标文献完整包含经管 9 字段且无空值', () => {
    const requiredTextFields: Array<keyof PaperEvidence> = [
      'citation_label',
      'research_question',
      'x_variable_and_measure',
      'y_variable',
      'data_and_sample',
      'identification_strategy',
      'core_findings',
      'mechanism_and_heterogeneity',
      'author_limitations',
    ];
    for (const [docId, ev] of Object.entries(preset.evidenceByDoc)) {
      expect(ev.doc_id).toBe(docId);
      for (const field of requiredTextFields) {
        const val = ev[field];
        expect(typeof val, `${docId}.${String(field)}`).toBe('string');
        expect((val as string).trim().length, `${docId}.${String(field)} empty`).toBeGreaterThan(0);
      }
      expect(ev.method_tags.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('AC-04 / AC-10: matchOfflineGaps 满足 5 类枚举、>=2 篇绑定、冲突双边 >=1 篇及动态取消勾选裁剪', () => {
    // 三个预设包各自验证
    for (const pack of catalog.presetPacks) {
      const selected = new Set(pack.docIds);
      const gaps = matchOfflineGaps(preset.gapPool, selected, quoteIndex);
      expect(gaps.length).toBeGreaterThanOrEqual(2);

      for (const g of gaps) {
        expect(VALID_GAP_TYPES.has(g.gap_type)).toBe(true);
        expect(g.related_doc_ids.length).toBeGreaterThanOrEqual(2);
        for (const d of g.related_doc_ids) {
          expect(selected.has(d)).toBe(true);
        }
        for (const qid of g.quote_ids) {
          expect(selected.has(quoteIndex[qid].doc_id)).toBe(true);
        }
        if (g.gap_type === 'conflict') {
          expect(g.contrast_sides).not.toBeNull();
          expect(g.contrast_sides!.side_a_docs.length).toBeGreaterThanOrEqual(1);
          expect(g.contrast_sides!.side_b_docs.length).toBeGreaterThanOrEqual(1);
        }
      }
    }

    // 取消勾选包 1 的 W03（GAP_02 立场 B 唯一文献）：GAP_02 必须被整体剔除，不能出现残缺冲突双边
    const pack1 = catalog.presetPacks[0];
    const withoutW03 = new Set(pack1.docIds.filter((id) => id !== 'W03'));
    const gapsWithoutW03 = matchOfflineGaps(preset.gapPool, withoutW03, quoteIndex);
    expect(gapsWithoutW03.some((g) => g.gap_id === 'GAP_02')).toBe(false);
    for (const g of gapsWithoutW03) {
      expect(g.related_doc_ids).not.toContain('W03');
      expect(g.quote_ids.every((qid) => quoteIndex[qid].doc_id !== 'W03')).toBe(true);
    }

    // 取消勾选包 1 的 N09（GAP_01 立场 A 有 A1, N09）：GAP_01 保留但彻底剥离 N09 与 N09_Q1
    const withoutN09 = new Set(pack1.docIds.filter((id) => id !== 'N09'));
    const gapsWithoutN09 = matchOfflineGaps(preset.gapPool, withoutN09, quoteIndex);
    const gap01 = gapsWithoutN09.find((g) => g.gap_id === 'GAP_01');
    expect(gap01).toBeDefined();
    expect(gap01!.related_doc_ids).not.toContain('N09');
    expect(gap01!.contrast_sides!.side_a_docs).not.toContain('N09');
    expect(gap01!.contrast_sides!.side_a_docs.length).toBeGreaterThanOrEqual(1);
    expect(gap01!.contrast_sides!.side_b_docs.length).toBeGreaterThanOrEqual(1);
    expect(gap01!.quote_ids).not.toContain('N09_Q1');

    // < 2 篇文献时无法匹配任何缺口
    expect(matchOfflineGaps(preset.gapPool, new Set(['A1']), quoteIndex)).toHaveLength(0);
  });

  it('AC-10: scoreTopicConstraints 准确计分高亮，rankOfflineTopics 依命中数降序且严格遵循已选缺口', () => {
    const constraints: UserConstraints = {
      research_interest: '技能溢价',
      preferred_data: ['上市公司年报'],
      preferred_methods: ['DID', 'IV'],
    };

    const t03 = preset.topicPool.find((t) => t.topic_id === 'T03')!;
    const t04 = preset.topicPool.find((t) => t.topic_id === 'T04')!;
    const hitsT03 = scoreTopicConstraints(t03, constraints);
    const hitsT04 = scoreTopicConstraints(t04, constraints);

    expect(hitsT03).toContain('DID');
    expect(hitsT03).toContain('IV');
    expect(hitsT03).toContain('上市公司年报');
    expect(hitsT03).toContain('方向:技能溢价');
    expect(hitsT03.length).toBeGreaterThan(hitsT04.length);

    const selectedGaps = new Set(['GAP_01']);
    const ranked = rankOfflineTopics(
      preset.topicPool,
      selectedGaps,
      constraints,
      quoteIndex,
      new Set(['A1', 'B2', 'N09', 'N26'])
    );
    expect(ranked.length).toBeGreaterThanOrEqual(3);
    for (const t of ranked) {
      expect(t.linked_gap_ids.every((gid) => selectedGaps.has(gid))).toBe(true);
    }
    for (let i = 1; i < ranked.length; i++) {
      expect(ranked[i - 1].matched_constraint_tags.length).toBeGreaterThanOrEqual(
        ranked[i].matched_constraint_tags.length
      );
    }
  });

  it('AC-10: rotateTopicsPreservingStarred 收藏卡保持置顶、未收藏卡真实轮换并在池耗尽时提示 exhausted', () => {
    const candidates = preset.topicPool.slice(0, 6); // T01..T06
    const starred = new Set(['T01', 'T02']);

    // 首次展示 ['T01', 'T02', 'T03', 'T04']，未收藏池为 ['T03', 'T04', 'T05', 'T06']，当前 offset=2
    const round1 = rotateTopicsPreservingStarred(
      candidates,
      ['T01', 'T02', 'T03', 'T04'],
      starred,
      2,
      4
    );
    expect(round1.exhausted).toBe(false);
    expect(round1.rotatedCount).toBe(2);
    expect(round1.nextDisplayedIds.slice(0, 2)).toEqual(['T01', 'T02']);
    expect(round1.nextDisplayedIds.slice(2)).toEqual(['T05', 'T06']);

    // 仅剩 3 张候选且 2 张已收藏、1 张未收藏且已全部展示 -> 触发耗尽提示
    const smallPool = preset.topicPool.slice(0, 3); // T01, T02 (starred), T03 (unstarred)
    const exhaustedRes = rotateTopicsPreservingStarred(
      smallPool,
      ['T01', 'T02', 'T03'],
      starred,
      0,
      4
    );
    expect(exhaustedRes.exhausted).toBe(true);
    expect(exhaustedRes.rotatedCount).toBe(0);
    expect(exhaustedRes.nextDisplayedIds).toEqual(['T01', 'T02', 'T03']);
  });

  it('AC-05: 全部 44 张选题卡均完整包含 4 大模块与至少 1 个具名公开数据源', () => {
    expect(preset.topicPool).toHaveLength(44);
    const validGapIds = new Set(preset.gapPool.map((g) => g.gap_id));

    for (const t of preset.topicPool) {
      // 模块 1: 标题与研究问题
      expect(t.title_zh.trim().length).toBeGreaterThan(5);
      expect(t.title_en.trim().length).toBeGreaterThan(10);
      expect(t.research_question.trim().length).toBeGreaterThan(10);

      // 模块 2: 实证设计雏形（5 子字段无空）
      expect(t.empirical_design.y_var.trim().length).toBeGreaterThan(0);
      expect(t.empirical_design.x_measure.trim().length).toBeGreaterThan(0);
      expect(t.empirical_design.identification_strategy.trim().length).toBeGreaterThan(5);
      expect(t.empirical_design.mechanisms.trim().length).toBeGreaterThan(0);
      expect(t.empirical_design.heterogeneity.trim().length).toBeGreaterThan(0);

      // 模块 3: 可行性与风险评估（含具名公开数据源）
      expect(['高', '中', '低']).toContain(t.feasibility_assessment.rating);
      expect(t.feasibility_assessment.suggested_public_data.length).toBeGreaterThanOrEqual(1);
      for (const ds of t.feasibility_assessment.suggested_public_data) {
        expect(ds.trim().length).toBeGreaterThan(2);
      }
      expect(t.feasibility_assessment.endogeneity_and_review_risks.trim().length).toBeGreaterThan(0);
      expect(t.feasibility_assessment.mitigation_plan.trim().length).toBeGreaterThan(0);

      // 模块 4: 缺口绑定与页码级引证
      expect(t.linked_gap_ids.length).toBeGreaterThanOrEqual(1);
      for (const gid of t.linked_gap_ids) {
        expect(validGapIds.has(gid)).toBe(true);
      }
      expect(t.quote_ids.length).toBeGreaterThanOrEqual(1);
      for (const qid of t.quote_ids) {
        expect(quoteIndex[qid]).toBeDefined();
      }
    }
  });

  it('AC-05 / v1.1 回归：GAP_01~GAP_11 均含 >=4 张合规选题卡（总计 44 张、<300KB），单选任意缺口输出 3–4 张并支持未收藏轮换，且 src/main.ts 绑定 mvp-pill 与 compact-matrix', () => {
    const presetStat = fs.statSync(path.join(DATA_DIR, 'preset-evidence.json'));
    expect(presetStat.size).toBeLessThan(300 * 1024);
    expect(preset.topicPool).toHaveLength(44);

    const expectedGapIds = Array.from({ length: 11 }, (_, i) => `GAP_${String(i + 1).padStart(2, '0')}`);
    const emptyConstraints: UserConstraints = {
      research_interest: '',
      preferred_data: [],
      preferred_methods: [],
    };

    for (const gapId of expectedGapIds) {
      const ranked = rankOfflineTopics(preset.topicPool, new Set([gapId]), emptyConstraints, quoteIndex);
      expect(ranked.length, `${gapId} must have >= 4 candidate topics`).toBeGreaterThanOrEqual(4);

      // 默认 4 槽输出满足 3–4 张（符合 AC-05 的 3–5 张要求）
      const init4 = rotateTopicsPreservingStarred(ranked, [], new Set(), 0, 4);
      expect(init4.nextDisplayedIds.length).toBeGreaterThanOrEqual(3);
      expect(init4.nextDisplayedIds.length).toBeLessThanOrEqual(4);

      // 3 槽展示 + 收藏第 1 张后触发轮换：收藏置顶且未收藏槽真实轮换引入新候选
      const init3 = rotateTopicsPreservingStarred(ranked, [], new Set(), 0, 3);
      expect(init3.nextDisplayedIds).toHaveLength(3);
      const starredId = init3.nextDisplayedIds[0];
      const rotated = rotateTopicsPreservingStarred(
        ranked,
        init3.nextDisplayedIds,
        new Set([starredId]),
        2,
        3
      );
      expect(rotated.exhausted).toBe(false);
      expect(rotated.rotatedCount).toBeGreaterThan(0);
      expect(rotated.nextDisplayedIds).toHaveLength(3);
      expect(rotated.nextDisplayedIds[0]).toBe(starredId);
      expect(rotated.nextDisplayedIds).toContain(ranked[3].topic_id);
    }

    // 包 3（性别与健康）默认全缺口路径在 4 槽下支持收藏置顶与真实轮换
    const pack3 = catalog.presetPacks.find((p) => p.id === 'pack_gender_health')!;
    const pack3Gaps = matchOfflineGaps(preset.gapPool, new Set(pack3.docIds), quoteIndex);
    const pack3Ranked = rankOfflineTopics(
      preset.topicPool,
      new Set(pack3Gaps.map((g) => g.gap_id)),
      emptyConstraints,
      quoteIndex,
      new Set(pack3.docIds)
    );
    expect(pack3Ranked.length).toBeGreaterThanOrEqual(8);
    const pack3Init = rotateTopicsPreservingStarred(pack3Ranked, [], new Set(), 0, 4);
    expect(pack3Init.nextDisplayedIds).toHaveLength(4);
    const pack3Star = pack3Init.nextDisplayedIds[0];
    const pack3Rot = rotateTopicsPreservingStarred(
      pack3Ranked,
      pack3Init.nextDisplayedIds,
      new Set([pack3Star]),
      pack3Init.nextOffset,
      4
    );
    expect(pack3Rot.exhausted).toBe(false);
    expect(pack3Rot.nextDisplayedIds[0]).toBe(pack3Star);
    expect(pack3Rot.nextDisplayedIds.slice(1)).not.toEqual(pack3Init.nextDisplayedIds.slice(1));

    // 样式类绑定回归：src/main.ts 已绑定 mvp-pill 与 compact-matrix
    const mainSource = fs.readFileSync(path.join(SRC_DIR, 'main.ts'), 'utf8');
    expect(mainSource).toContain('mvp-pill');
    expect(mainSource).toContain('compact-matrix');
  });
});

// ============================================================================
// 3. AC-06（红线）原文回溯与防幻觉正/负向校验
// ============================================================================
describe('AC-06（核心红线）: 真实物理分页三级校验正/负向红线与双语释义规范', () => {
  const preset = readJson<PresetEvidenceData>(path.join(DATA_DIR, 'preset-evidence.json'));
  const quoteIndex = buildQuoteIndex(preset);

  const loadRealPages = (docId: string): DocumentPages =>
    readJson<DocumentPages>(path.join(PAGES_DIR, `${docId}.json`));

  it('正向校验：演示包 >=6 条（含中英文）+ 额外 >=4 条及全量演示引文 100% 绿标且 highlightRange 准确覆盖原文', () => {
    const coreSix = ['A1_Q1', 'A1_Q2', 'B2_Q1', 'N08_Q1', 'W01_Q1', 'W03_Q1'];
    const extraFour = ['N05_Q1', 'N26_Q2', 'W06_Q1', 'W09_Q1', 'W10_Q1'];
    const sampledIds = [...coreSix, ...extraFour];
    expect(sampledIds.length).toBeGreaterThanOrEqual(10);

    // 校验重点抽样 >= 10 条 + 全量 24 篇演示引文
    const allQuotes = Object.values(preset.evidenceByDoc).flatMap((ev) =>
      ev.verified_quotes.map((q) => ({ ev, q }))
    );
    expect(allQuotes.length).toBeGreaterThanOrEqual(24);

    for (const qid of sampledIds) {
      expect(quoteIndex[qid]).toBeDefined();
    }

    for (const { ev, q } of allQuotes) {
      const docPages = loadRealPages(q.doc_id);
      const res = verifyQuoteAgainstPages(q.verbatim_quote, q.page_num, docPages);

      expect(res.verified_status, `${q.quote_id} should verify`).toBe('verified');
      expect(['L1', 'L2']).toContain(res.match_tier);
      expect(res.matched_page_num).not.toBeNull();
      expect(res.highlightRange).not.toBeNull();

      const pageObj = docPages.pages.find((p) => p.page_num === res.matched_page_num);
      expect(pageObj).toBeDefined();

      const { start, end } = res.highlightRange!;
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      expect(end).toBeLessThanOrEqual(pageObj!.text.length);

      const highlightedSlice = pageObj!.text.slice(start, end);
      if (ev.language === 'zh') {
        const normHighlight = normalizeZh(highlightedSlice).text;
        const normQuote = normalizeZh(q.verbatim_quote).text;
        expect(normHighlight.length).toBeGreaterThanOrEqual(8);
        // L1 应完全一致；L2 至少覆盖显著连续/重合片段
        if (res.match_tier === 'L1') {
          expect(normHighlight).toBe(normQuote);
        }
        // AC-06: 中文引文 zh_gloss 必须为 null
        expect(q.zh_gloss, `Chinese quote ${q.quote_id} must have zh_gloss === null`).toBeNull();
      } else {
        const normHighlight = normalizeEn(highlightedSlice).text;
        const normQuote = normalizeEn(q.verbatim_quote).text;
        expect(normHighlight.split(' ').filter(Boolean).length).toBeGreaterThanOrEqual(4);
        if (res.match_tier === 'L1') {
          expect(normHighlight).toBe(normQuote);
        }
        // AC-06: 英文引文必须含非空中文要点释义 zh_gloss
        expect(typeof q.zh_gloss, `English quote ${q.quote_id} must have zh_gloss`).toBe('string');
        expect(q.zh_gloss!.trim().length).toBeGreaterThan(5);
      }
    }
  });

  it('负向红线 1：页码越界（>=2 条）100% 判 unverified', () => {
    const a1Pages = loadRealPages('A1');
    const w01Pages = loadRealPages('W01');
    const a1Quote = quoteIndex['A1_Q1'].verbatim_quote;
    const w01Quote = quoteIndex['W01_Q1'].verbatim_quote;

    const cases = [
      verifyQuoteAgainstPages(a1Quote, 0, a1Pages),
      verifyQuoteAgainstPages(a1Quote, -3, a1Pages),
      verifyQuoteAgainstPages(a1Quote, a1Pages.page_count + 1, a1Pages),
      verifyQuoteAgainstPages(w01Quote, w01Pages.page_count + 100, w01Pages),
    ];

    for (const r of cases) {
      expect(r.verified_status).toBe('unverified');
      expect(r.match_tier).toBe('L3');
      expect(r.matched_page_num).toBeNull();
      expect(r.highlightRange).toBeNull();
    }
  });

  it('负向红线 2：虚假/捏造原句（中英文各 >=2 条）100% 判 unverified', () => {
    const a1Pages = loadRealPages('A1');
    const w01Pages = loadRealPages('W01');

    const fabricatedCases = [
      verifyQuoteAgainstPages(
        '本文利用火星殖民地工业机器人面板数据发现量子计算令全国农业就业率暴涨百分之八十。',
        1,
        a1Pages
      ),
      verifyQuoteAgainstPages(
        '实证结果表明区块链加密货币交易显著替代了所有传统制造业工人的夜间加班补贴。',
        42,
        a1Pages
      ),
      verifyQuoteAgainstPages(
        'Our instrumental variable estimates prove that submarine fiber cables eliminated ninety percent of agricultural employment in Antarctica.',
        3,
        w01Pages
      ),
      verifyQuoteAgainstPages(
        'Using proprietary lunar mining payroll records, we establish a causal doubling of median executive salaries across all European fisheries.',
        2,
        w01Pages
      ),
    ];

    for (const r of fabricatedCases) {
      expect(r.verified_status).toBe('unverified');
      expect(r.match_tier).toBe('L3');
      expect(r.matched_page_num).toBeNull();
      expect(r.highlightRange).toBeNull();
    }
  });

  it('负向红线 3：过短通用词（中文 <8 字 >=2 条、英文 <4 词 >=2 条，即使原文包含）100% 判 unverified', () => {
    const a1Pages = loadRealPages('A1');
    const w01Pages = loadRealPages('W01');

    const shortZhCases = [
      verifyQuoteAgainstPages('生成式人工智能', 1, a1Pages), // 7 字
      verifyQuoteAgainstPages('研究发现，薪资', 1, a1Pages), // 去掉标点 6 字
      verifyQuoteAgainstPages('人工智能', 1, a1Pages), // 4 字
    ];
    for (const r of shortZhCases) {
      expect(r.verified_status).toBe('unverified');
      expect(r.match_tier).toBe('L3');
      expect(r.matched_page_num).toBeNull();
      expect(r.highlightRange).toBeNull();
    }

    const shortEnCases = [
      verifyQuoteAgainstPages('employment of', 3, w01Pages), // 2 词
      verifyQuoteAgainstPages('most exposed quintiles', 3, w01Pages), // 3 词
      verifyQuoteAgainstPages('In levels, employment', 3, w01Pages), // 3 词
    ];
    for (const r of shortEnCases) {
      expect(r.verified_status).toBe('unverified');
      expect(r.match_tier).toBe('L3');
      expect(r.matched_page_num).toBeNull();
      expect(r.highlightRange).toBeNull();
    }
  });
});

// ============================================================================
// 4. AC-07 导出规范与防乱码
// ============================================================================
describe('AC-07: CSV（BOM + 11 列 + RFC 4180）与 Markdown（5 大章节 + 收藏筛选 + 存疑标注）', () => {
  const sampleDocs: PaperEvidence[] = [
    {
      doc_id: 'TEST_01',
      citation_label: '张三, 李四 (2025)',
      language: 'zh',
      year: 2025,
      research_question: '生成式 AI 是否影响"高技能, 低年限"岗位薪资？',
      x_variable_and_measure: '任务暴露度\n（含换行测试）',
      y_variable: '岗位对数薪资, 招聘数量',
      data_and_sample: '2020–2025 在线招聘数据',
      identification_strategy: '连续 DID + "Bartik IV"',
      method_tags: ['DID', 'IV'],
      core_findings: '对初级岗显著为负，对资深岗为正',
      finding_direction: 'heterogeneous',
      mechanism_and_heterogeneity: '替代效应 vs 增强效应',
      author_limitations: '仅覆盖线上挂牌薪资',
      manual_review_status: 'flagged',
      truncated_info: null,
      verified_quotes: [
        {
          quote_id: 'TEST_01_Q1',
          field: 'core_findings',
          doc_id: 'TEST_01',
          page_num: 1,
          verbatim_quote: '生成式人工智能对初级岗位薪资产生显著负向冲击。',
          zh_gloss: null,
          verified_status: 'verified',
          matched_page_num: 1,
        },
      ],
    },
    {
      doc_id: 'TEST_02',
      citation_label: 'Smith & Doe (2026)',
      language: 'en',
      year: 2026,
      research_question: 'Does AI adoption reshape clerical hiring?',
      x_variable_and_measure: 'Firm AI exposure index',
      y_variable: 'Clerical wage share',
      data_and_sample: 'Administrative panel 2019–2025',
      identification_strategy: 'Event study & TWFE',
      method_tags: ['面板FE'],
      core_findings: 'Moderate clerical reduction without aggregate collapse',
      finding_direction: 'negative',
      mechanism_and_heterogeneity: 'Stronger in large urban firms',
      author_limitations: 'Short post-adoption window',
      manual_review_status: 'confirmed',
      truncated_info: null,
      verified_quotes: [
        {
          quote_id: 'TEST_02_Q1',
          field: 'core_findings',
          doc_id: 'TEST_02',
          page_num: 4,
          verbatim_quote: 'Clerical employment declined moderately across exposed enterprises.',
          zh_gloss: '暴露企业行政就业温和下滑',
          verified_status: 'verified',
          matched_page_num: 4,
        },
      ],
    },
    {
      doc_id: 'TEST_03',
      citation_label: '王五 (2024)',
      language: 'zh',
      year: 2024,
      research_question: '工业机器人如何影响劳动收入份额？',
      x_variable_and_measure: 'IFR 工业机器人密度',
      y_variable: '企业劳动收入份额',
      data_and_sample: 'CSMAR 上市公司 2012–2022',
      identification_strategy: '面板 FE',
      method_tags: ['面板FE'],
      core_findings: '显著拉低劳动收入份额',
      finding_direction: 'negative',
      mechanism_and_heterogeneity: '头部企业降幅更大',
      author_limitations: '原文未报告',
      manual_review_status: 'unreviewed',
      truncated_info: null,
      verified_quotes: [],
    },
  ];

  it('generateEvidenceCSV: 验证 UTF-8 BOM、固定 11 列、1+M 行数及 RFC 4180 特殊字符不串列', () => {
    const csv = generateEvidenceCSV(sampleDocs);
    expect(csv.charCodeAt(0)).toBe(0xfeff);

    const parsed = parseRfc4180Csv(csv.slice(1));
    expect(parsed).toHaveLength(1 + sampleDocs.length);
    expect(parsed[0]).toEqual([...CSV_HEADERS]);
    expect(parsed[0]).toHaveLength(11);

    for (const row of parsed) {
      expect(row).toHaveLength(11);
    }

    // 校验含逗号、双引号、换行的单元格精准还原
    expect(parsed[1][1]).toBe('张三, 李四 (2025)');
    expect(parsed[1][2]).toBe('生成式 AI 是否影响"高技能, 低年限"岗位薪资？');
    expect(parsed[1][3]).toBe('任务暴露度\n（含换行测试）');
    expect(parsed[1][6]).toBe('连续 DID + "Bartik IV"');
    expect(parsed[1][10]).toBe('TEST_01 P.1');
    expect(parsed[3][10]).toBe('原文未报告');
  });

  it('generateMemoMarkdown: 验证固定 5 大章节、exportOnlyStarred、★ 优先备选、备注与人工标「存疑」附录标注', () => {
    const gaps: ResearchGap[] = [
      {
        gap_id: 'GAP_T1',
        gap_type: 'conflict',
        title: '初级与资深岗位薪资方向冲突',
        description: 'TEST_01 与 TEST_02 呈现异质性分化。',
        related_doc_ids: ['TEST_01', 'TEST_02'],
        contrast_sides: {
          side_a_label: '初级受损',
          side_a_docs: ['TEST_01'],
          side_b_label: '总体温和',
          side_b_docs: ['TEST_02'],
        },
        quote_ids: ['TEST_01_Q1', 'TEST_02_Q1'],
      },
    ];

    const topics: TopicProposal[] = [
      {
        topic_id: 'TOPIC_STAR',
        title_zh: '收藏优先选题：生成式 AI 与岗位分层',
        title_en: 'Starred Topic: GenAI and Job Stratification',
        research_question: '生成式 AI 如何重塑企业内部分层薪资？',
        empirical_design: {
          y_var: '岗位对数薪资',
          x_measure: '职业任务暴露度',
          identification_strategy: '连续 DID',
          mechanisms: '技能剥离',
          heterogeneity: '国企 vs 民企',
        },
        feasibility_assessment: {
          rating: '高',
          suggested_public_data: ['CSMAR 数据库'],
          endogeneity_and_review_risks: '自选择偏误',
          mitigation_plan: '外生模型发布冲击',
        },
        linked_gap_ids: ['GAP_T1'],
        quote_ids: ['TEST_01_Q1'],
        matched_constraint_tags: ['DID'],
        is_starred: true,
      },
      {
        topic_id: 'TOPIC_NORMAL',
        title_zh: '未收藏备选选题：行政文书缩编',
        title_en: 'Unstarred Topic: Clerical Contraction',
        research_question: '企业 AI 是否削减行政岗位？',
        empirical_design: {
          y_var: '行政员工占比',
          x_measure: '年报 AI 词频',
          identification_strategy: '面板 FE',
          mechanisms: '流程自动化',
          heterogeneity: '企业规模',
        },
        feasibility_assessment: {
          rating: '中',
          suggested_public_data: ['A 股年报'],
          endogeneity_and_review_risks: '口径噪声',
          mitigation_plan: '企业固定效应',
        },
        linked_gap_ids: ['GAP_T1'],
        quote_ids: ['TEST_02_Q1'],
        matched_constraint_tags: [],
        is_starred: false,
      },
    ];

    const quoteIdx: Record<string, VerifiedQuote> = {
      TEST_01_Q1: sampleDocs[0].verified_quotes[0],
      TEST_02_Q1: sampleDocs[1].verified_quotes[0],
    };

    const mdOnlyStarred = generateMemoMarkdown({
      mode: 'demo',
      constraints: {
        research_interest: '薪资分化',
        preferred_data: ['上市公司年报'],
        preferred_methods: ['DID'],
      },
      docs: sampleDocs,
      gaps,
      gapNotes: { GAP_T1: '重点关注样本口径差异' },
      topics,
      starredTopicIds: new Set(['TOPIC_STAR']),
      exportOnlyStarred: true,
      manualReview: { TEST_01: 'flagged', TEST_02: 'confirmed' },
      quoteIndex: quoteIdx,
      generatedAt: '2026-11-29 15:00:00',
    });

    // 固定 5 大章节
    expect(mdOnlyStarred).toContain('## 一、筛选文献清单与个人约束摘要');
    expect(mdOnlyStarred).toContain('## 二、选定核心研究缺口清单');
    expect(mdOnlyStarred).toContain('## 三、可落地实证选题建议卡片');
    expect(mdOnlyStarred).toContain('## 四、文献证据矩阵摘要表');
    expect(mdOnlyStarred).toContain('## 五、页码级原文引证附录');

    // 备注传递
    expect(mdOnlyStarred).toContain('重点关注样本口径差异');

    // exportOnlyStarred = true 仅保留收藏卡且含 ★ 优先备选
    expect(mdOnlyStarred).toContain('### ★ 优先备选 · 收藏优先选题：生成式 AI 与岗位分层');
    expect(mdOnlyStarred).not.toContain('未收藏备选选题：行政文书缩编');

    // 人工标「存疑」在摘要表与引证附录均有标注
    expect(mdOnlyStarred).toContain('| 存疑 |');
    expect(mdOnlyStarred).toContain('**[人工标记：存疑]**');

    // exportOnlyStarred = false 时两张卡均导出
    const mdAll = generateMemoMarkdown({
      mode: 'byok',
      constraints: { research_interest: '', preferred_data: [], preferred_methods: [] },
      docs: sampleDocs,
      gaps,
      gapNotes: {},
      topics,
      starredTopicIds: new Set(['TOPIC_STAR']),
      exportOnlyStarred: false,
      manualReview: { TEST_01: 'flagged' },
      quoteIndex: quoteIdx,
    });
    expect(mdAll).toContain('### ★ 优先备选 · 收藏优先选题：生成式 AI 与岗位分层');
    expect(mdAll).toContain('### 未收藏备选选题：行政文书缩编');
  });
});

// ============================================================================
// 5. AC-08 / AC-11 BYOK 引擎、异常处理、并发降级与白名单防线
// ============================================================================
describe('AC-08 / AC-11: BYOK 抽取闭环、异常处理、并发降级、白名单拦截与长文/损坏 PDF 隔离', () => {
  const baseSettings: ByokSettings = {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-byok-secret-99999999',
    model: 'deepseek-chat',
    concurrency: 3,
    useProxy: false,
  };

  const mockJsonResponse = (obj: unknown, status = 200): Response =>
    new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  it('extractSinglePaperEvidence: 正常闭环提取并执行三级防幻觉校验（真实引文标绿、捏造引文标红）', async () => {
    const realA1 = readJson<DocumentPages>(path.join(PAGES_DIR, 'A1.json'));
    const realQuote =
      '研究发现，生成式人工智能应用显著降低了岗位平均薪资。机制研究表明，现阶段其岗位替代效应大于生产率提升效应，是构成薪资下行的主要渠道。';

    const llmPayload = {
      citation_label: '郑世林等 (2026)',
      year: 2026,
      research_question: '生成式 AI 如何影响中国劳动力薪资？',
      x_variable_and_measure: '岗位级生成式 AI 暴露度',
      y_variable: '岗位平均薪资',
      data_and_sample: '中国在线招聘平台大数据',
      identification_strategy: '双重差分（DID）',
      method_tags: ['DID'],
      core_findings: '生成式 AI 显著降低岗位平均薪资',
      finding_direction: 'negative',
      mechanism_and_heterogeneity: '替代效应大于生产率提升效应',
      author_limitations: '仅覆盖招聘平台挂牌薪资',
      verified_quotes: [
        {
          field: 'core_findings',
          page_num: 1,
          verbatim_quote: realQuote,
          zh_gloss: null,
        },
        {
          field: 'author_limitations',
          page_num: 1,
          verbatim_quote: '这段引文完全由模型编造，原文物理第一页根本不存在任何对应句子。',
          zh_gloss: null,
        },
      ],
    };

    const fetchMock = vi.fn(async () =>
      mockJsonResponse({ choices: [{ message: { content: JSON.stringify(llmPayload) } }] })
    );

    const ev = await extractSinglePaperEvidence(
      { doc_id: 'A1', file_name: 'A1.pdf', language: 'zh' },
      realA1,
      baseSettings,
      { fetchImpl: fetchMock as unknown as typeof fetch, retryDelaysMs: [1, 1] }
    );

    expect(ev.doc_id).toBe('A1');
    expect(ev.core_findings).toContain('显著降低岗位平均薪资');
    expect(ev.verified_quotes).toHaveLength(2);
    expect(ev.verified_quotes[0].verified_status).toBe('verified');
    expect(ev.verified_quotes[0].matched_page_num).toBe(1);
    expect(ev.verified_quotes[0].highlight_range).not.toBeNull();
    expect(ev.verified_quotes[1].verified_status).toBe('unverified');
    expect(ev.verified_quotes[1].matched_page_num).toBeNull();
  });

  it('异常处理：确定性分类 401 / 402 / CORS 及 400 上下文超限 60% 预算自动重试', async () => {
    const miniPages: DocumentPages = {
      doc_id: 'DOC_ERR',
      page_count: 1,
      pages: [{ page_num: 1, text: '本文研究人工智能对制造业就业与工资结构的因果效应。' }],
    };

    // 401 AUTH_ERROR
    const fetch401 = vi.fn(async () => new Response('Invalid API key', { status: 401 }));
    await expect(
      extractSinglePaperEvidence({ doc_id: 'DOC_ERR', file_name: 'err.pdf', language: 'zh' }, miniPages, baseSettings, {
        fetchImpl: fetch401 as unknown as typeof fetch,
        retryDelaysMs: [1, 1],
      })
    ).rejects.toMatchObject({ code: 'AUTH_ERROR', status: 401 });

    // 402 BILLING_ERROR
    const fetch402 = vi.fn(async () => new Response('Insufficient balance', { status: 402 }));
    await expect(
      extractSinglePaperEvidence({ doc_id: 'DOC_ERR', file_name: 'err.pdf', language: 'zh' }, miniPages, baseSettings, {
        fetchImpl: fetch402 as unknown as typeof fetch,
        retryDelaysMs: [1, 1],
      })
    ).rejects.toMatchObject({ code: 'BILLING_ERROR', status: 402 });

    // CORS_ERROR (TypeError: Failed to fetch when useProxy === false)
    const fetchCors = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(
      extractSinglePaperEvidence({ doc_id: 'DOC_ERR', file_name: 'err.pdf', language: 'zh' }, miniPages, baseSettings, {
        fetchImpl: fetchCors as unknown as typeof fetch,
        retryDelaysMs: [1, 1],
      })
    ).rejects.toMatchObject({ code: 'CORS_ERROR' });

    // 400 CONTEXT_LENGTH -> 自动以 60% 预算重试 1 次并成功
    const longPages: DocumentPages = {
      doc_id: 'DOC_LONG',
      page_count: 16,
      pages: Array.from({ length: 16 }, (_, idx) => ({
        page_num: idx + 1,
        text: `第${idx + 1}页 实证数据与变量识别稳健性检验。` + '经管实证样本分析结论。'.repeat(220),
      })),
    };
    const seenBodyLengths: number[] = [];
    let callCount = 0;
    const fetchCtxRetry = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      callCount++;
      seenBodyLengths.push(String(init?.body || '').length);
      if (callCount === 1) {
        return new Response('maximum context length exceeded: too many tokens', { status: 400 });
      }
      return mockJsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                citation_label: '测试长文 (2025)',
                year: 2025,
                research_question: '长文重试测试',
                x_variable_and_measure: 'AI 暴露度',
                y_variable: '工资',
                data_and_sample: '长面板',
                identification_strategy: 'DID',
                method_tags: ['DID'],
                core_findings: '60% 预算重试成功',
                finding_direction: 'positive',
                mechanism_and_heterogeneity: '原文未报告',
                author_limitations: '原文未报告',
                verified_quotes: [],
              }),
            },
          },
        ],
      });
    });

    const retried = await extractSinglePaperEvidence(
      { doc_id: 'DOC_LONG', file_name: 'long.pdf', language: 'zh' },
      longPages,
      baseSettings,
      { fetchImpl: fetchCtxRetry as unknown as typeof fetch, retryDelaysMs: [1, 1] }
    );
    expect(callCount).toBe(2);
    expect(seenBodyLengths[1]).toBeLessThan(seenBodyLengths[0]);
    expect(retried.core_findings).toBe('60% 预算重试成功');
    expect(retried.truncated_info).not.toBeNull();
  });

  it('AC-11 / AC-12: runConcurrentQueue 连续 2 次 429 自动降并发至 1、输出 ETA，并支持 AbortController 取消', async () => {
    const items = ['P1', 'P2', 'P3', 'P4'];
    const downgradedTo: number[] = [];
    const progressEvents: Array<{ effectiveConcurrency: number; etaSeconds: number | null; downgradedTo1: boolean }> = [];

    const results = await runConcurrentQueue(
      items,
      (x) => x,
      async (item, { notify429 }) => {
        if (item === 'P1' || item === 'P2') {
          notify429();
        }
        await new Promise((r) => setTimeout(r, 15));
        return `DONE_${item}`;
      },
      {
        concurrency: 3,
        onConcurrencyDowngrade: (c) => downgradedTo.push(c),
        onProgress: (p) =>
          progressEvents.push({
            effectiveConcurrency: p.effectiveConcurrency,
            etaSeconds: p.etaSeconds,
            downgradedTo1: p.downgradedTo1,
          }),
      }
    );

    expect(results).toEqual(['DONE_P1', 'DONE_P2', 'DONE_P3', 'DONE_P4']);
    expect(downgradedTo).toEqual([1]);
    expect(progressEvents.some((e) => e.downgradedTo1 && e.effectiveConcurrency === 1)).toBe(true);
    expect(progressEvents.some((e) => typeof e.etaSeconds === 'number' && e.etaSeconds >= 1)).toBe(true);

    // AbortController 取消队列
    const controller = new AbortController();
    const queuePromise = runConcurrentQueue(
      ['A', 'B', 'C', 'D'],
      (x) => x,
      async (item) => {
        if (item === 'A') controller.abort();
        await new Promise((r) => setTimeout(r, 10));
        return item;
      },
      { concurrency: 1, signal: controller.signal }
    );
    await expect(queuePromise).rejects.toThrow(LlmClientError);
    await expect(queuePromise).rejects.toMatchObject({ code: 'ABORTED' });

    // AbortController 取消单次 LLM 请求
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      callChatCompletion(baseSettings, [{ role: 'user', content: 'hi' }], {
        signal: preAborted.signal,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('封闭 quote_id 白名单防线：sanitizeAndValidateGaps 与 sanitizeAndValidateTopics 拦截幽灵/越权 ID 与结构残缺项', () => {
    const allowedDocs = new Set(['D1', 'D2']);
    const whitelist = new Map<string, VerifiedQuote>([
      [
        'D1_Q1',
        {
          quote_id: 'D1_Q1',
          field: 'core_findings',
          doc_id: 'D1',
          page_num: 1,
          verbatim_quote: 'D1 正向结论原文引证',
          zh_gloss: null,
          verified_status: 'verified',
          matched_page_num: 1,
        },
      ],
      [
        'D2_Q1',
        {
          quote_id: 'D2_Q1',
          field: 'core_findings',
          doc_id: 'D2',
          page_num: 2,
          verbatim_quote: 'D2 负向结论原文引证',
          zh_gloss: null,
          verified_status: 'verified',
          matched_page_num: 2,
        },
      ],
      [
        'D3_Q1', // 越权文献（D3 不在 allowedDocs）
        {
          quote_id: 'D3_Q1',
          field: 'core_findings',
          doc_id: 'D3',
          page_num: 3,
          verbatim_quote: '未勾选文献 D3 引文',
          zh_gloss: null,
          verified_status: 'verified',
          matched_page_num: 3,
        },
      ],
    ]);

    const gapRes = sanitizeAndValidateGaps(
      [
        {
          gap_id: 'G_OK',
          gap_type: 'conflict',
          title: '合法冲突缺口',
          description: 'D1 与 D2 冲突',
          related_doc_ids: ['D1', 'D2', 'D3'], // D3 应被反向校准剔除
          contrast_sides: {
            side_a_label: 'A',
            side_a_docs: ['D1'],
            side_b_label: 'B',
            side_b_docs: ['D2', 'D3'],
          },
          quote_ids: ['D1_Q1', 'D2_Q1', 'GHOST_Q99', 'D3_Q1'],
        },
        {
          gap_id: 'G_GHOST',
          gap_type: 'method_limit',
          title: '纯幽灵引文缺口',
          description: '非法',
          related_doc_ids: ['D1', 'D2'],
          quote_ids: ['FAKE_ID_1', 'D3_Q1'],
        },
        {
          gap_id: 'G_ONE_SIDE_CONFLICT',
          gap_type: 'conflict',
          title: '残缺单边冲突',
          description: '缺立场 B',
          related_doc_ids: ['D1', 'D2'],
          contrast_sides: {
            side_a_label: 'A',
            side_a_docs: ['D1', 'D2'],
            side_b_label: 'B',
            side_b_docs: ['D3'], // D3 越权被剔后为空
          },
          quote_ids: ['D1_Q1', 'D2_Q1'],
        },
      ],
      allowedDocs,
      whitelist
    );

    expect(gapRes.validGaps).toHaveLength(1);
    expect(gapRes.validGaps[0].gap_id).toBe('G_OK');
    expect(gapRes.validGaps[0].related_doc_ids).toEqual(['D1', 'D2']);
    expect(gapRes.validGaps[0].quote_ids).toEqual(['D1_Q1', 'D2_Q1']);
    expect(gapRes.validGaps[0].contrast_sides!.side_b_docs).toEqual(['D2']);
    expect(gapRes.droppedCount).toBe(2);
    expect(gapRes.violations.length).toBe(2);

    const topicRes = sanitizeAndValidateTopics(
      [
        {
          topic_id: 'T_OK',
          title_zh: '合法选题',
          title_en: 'Valid Topic',
          research_question: '合法研究问题',
          empirical_design: {
            y_var: 'Y',
            x_measure: 'X',
            identification_strategy: '连续 DID',
            mechanisms: '机制',
            heterogeneity: '异质性',
          },
          feasibility_assessment: {
            rating: '高',
            suggested_public_data: ['CSMAR'],
            endogeneity_and_review_risks: '风险',
            mitigation_plan: '应对',
          },
          linked_gap_ids: ['G_OK', 'UNSELECTED_GAP'],
          quote_ids: ['D1_Q1', 'GHOST_Q88'],
        },
        {
          topic_id: 'T_GHOST',
          title_zh: '幽灵引文选题',
          title_en: 'Ghost Topic',
          research_question: '问题',
          empirical_design: {
            y_var: 'Y',
            x_measure: 'X',
            identification_strategy: 'DID',
            mechanisms: 'M',
            heterogeneity: 'H',
          },
          feasibility_assessment: {
            rating: '中',
            suggested_public_data: ['CFPS'],
            endogeneity_and_review_risks: 'R',
            mitigation_plan: 'P',
          },
          linked_gap_ids: ['G_OK'],
          quote_ids: ['NO_SUCH_QUOTE', 'D3_Q1'],
        },
        {
          topic_id: 'T_NO_DATA',
          title_zh: '缺数据源选题',
          title_en: 'Missing Data',
          research_question: '问题',
          empirical_design: {
            y_var: 'Y',
            x_measure: 'X',
            identification_strategy: 'IV',
            mechanisms: 'M',
            heterogeneity: 'H',
          },
          feasibility_assessment: {
            rating: '低',
            suggested_public_data: [],
            endogeneity_and_review_risks: 'R',
            mitigation_plan: 'P',
          },
          linked_gap_ids: ['G_OK'],
          quote_ids: ['D1_Q1'],
        },
      ],
      new Set(['G_OK']),
      allowedDocs,
      whitelist
    );

    expect(topicRes.validTopics).toHaveLength(1);
    expect(topicRes.validTopics[0].topic_id).toBe('T_OK');
    expect(topicRes.validTopics[0].quote_ids).toEqual(['D1_Q1']);
    expect(topicRes.validTopics[0].linked_gap_ids).toEqual(['G_OK']);
    expect(topicRes.droppedCount).toBe(2);
  });

  it('buildPromptTextWithBudget: 超长中文论文按优先级裁剪、保留 [PDF_PAGE_k] 锚点并剔除参考文献/证明附录', () => {
    const pages = Array.from({ length: 20 }, (_, i) => {
      const p = i + 1;
      if (p <= 3) {
        return { page_num: p, text: `摘要与引言第${p}页：` + '人工智能就业影响概述。'.repeat(180) };
      }
      if (p === 15) {
        return { page_num: p, text: `\n五、结论与政策建议\n` + '核心研究结论与局限说明。'.repeat(180) };
      }
      if (p >= 16 && p <= 18) {
        return {
          page_num: p,
          text: `\n参考文献\n` + '张某某 (2024). 论文标题. 经济研究.\n'.repeat(160),
        };
      }
      if (p >= 19) {
        return {
          page_num: p,
          text: `\n附录\n定理证明：` + '数学推导过程若干公式。'.repeat(200),
        };
      }
      return {
        page_num: p,
        text: `第${p}页实证数据与变量识别稳健性机制异质性检验。` + '常规实证分析段落。'.repeat(260),
      };
    });

    const docPages: DocumentPages = { doc_id: 'LONG_ZH', page_count: 20, pages };
    const totalChars = pages.reduce((s, p) => s + p.text.replace(/\s+/g, '').length, 0);
    expect(totalChars).toBeGreaterThan(ZH_CHAR_BUDGET);

    const res = buildPromptTextWithBudget(docPages, 'zh', 1.0);
    expect(res.truncated_info).not.toBeNull();
    expect(res.truncated_info!.covered_pages).toBeLessThan(20);
    expect(res.truncated_info!.total_pages).toBe(20);
    expect(res.truncated_info!.label).toContain('长文已裁剪');

    // 保留前 3 页 + 结论页，带物理页锚点
    expect(res.includedPages).toContain(1);
    expect(res.includedPages).toContain(2);
    expect(res.includedPages).toContain(3);
    expect(res.includedPages).toContain(15);
    expect(res.promptText).toContain('[PDF_PAGE_1]');
    expect(res.promptText).toContain('[PDF_PAGE_15]');

    // 剔除参考文献与证明附录
    expect(res.includedPages).not.toContain(16);
    expect(res.includedPages).not.toContain(17);
    expect(res.includedPages).not.toContain(19);
    expect(res.includedPages).not.toContain(20);
  });

  it('extractPdfFromBuffer: 极短/损坏 PDF 单篇隔离返回 ok: false 且不抛出未捕获异常', async () => {
    const tinyBuf = new Uint8Array([0x25, 0x50, 0x44]).buffer;
    const tinyRes = await extractPdfFromBuffer(tinyBuf, 'LOCAL_TINY');
    expect(tinyRes.ok).toBe(false);
    expect(tinyRes.errorCode).toBe('CORRUPTED_PDF');
    expect(tinyRes.errorMessage).toContain('单篇隔离');

    const corruptBytes = new TextEncoder().encode(
      'NOT_A_VALID_PDF_BINARY_HEADER_CORRUPTED_PAYLOAD_0123456789ABCDEF'
    );
    const corruptRes = await extractPdfFromBuffer(corruptBytes.buffer, 'LOCAL_CORRUPT');
    expect(corruptRes.ok).toBe(false);
    expect(['CORRUPTED_PDF', 'UNKNOWN_ERROR']).toContain(corruptRes.errorCode);
    expect(corruptRes.errorMessage).toContain('单篇隔离');
  });
});

// ============================================================================
// 6. AC-09 安全与代理护栏
// ============================================================================
describe('AC-09: 同源代理安全护栏、Key 脱敏与 0 硬编码密钥扫描', () => {
  const validPayload = {
    targetUrl: 'https://api.deepseek.com/v1/chat/completions',
    apiKey: 'sk-user-runtime-key-123456',
    payload: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hello' }] },
  };

  it('validateProxyRequest: 仅放行 POST + HTTPS + /chat/completions，严格拦截 SSRF 私网/元数据与 >2MB 请求体', () => {
    // 合法请求
    const okRes = validateProxyRequest('POST', JSON.stringify(validPayload));
    expect(okRes.ok).toBe(true);
    expect(okRes.parsed?.targetUrl).toBe('https://api.deepseek.com/v1/chat/completions');

    // 非 POST 拦截
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const r = validateProxyRequest(method, JSON.stringify(validPayload));
      expect(r.ok).toBe(false);
      expect(r.status).toBe(405);
    }

    // 非 HTTPS 拦截
    const httpRes = validateProxyRequest(
      'POST',
      JSON.stringify({ ...validPayload, targetUrl: 'http://api.deepseek.com/v1/chat/completions' })
    );
    expect(httpRes.ok).toBe(false);
    expect(httpRes.status).toBe(400);

    // 非 /chat/completions 路径拦截
    const wrongPathRes = validateProxyRequest(
      'POST',
      JSON.stringify({ ...validPayload, targetUrl: 'https://api.openai.com/v1/models' })
    );
    expect(wrongPathRes.ok).toBe(false);
    expect(wrongPathRes.status).toBe(400);

    // SSRF 拦截：回环、RFC1918 私网、云元数据、localhost、IPv6 ::1
    const ssrfHosts = [
      '127.0.0.1',
      '10.0.0.1',
      '192.168.1.1',
      '169.254.169.254',
      'localhost',
      '172.16.0.1',
      '[::1]',
    ];
    for (const host of ssrfHosts) {
      const r = validateProxyRequest(
        'POST',
        JSON.stringify({
          ...validPayload,
          targetUrl: `https://${host}/v1/chat/completions`,
        })
      );
      expect(r.ok, `SSRF host ${host} must be blocked`).toBe(false);
      expect(r.status).toBe(400);
    }

    // > 2MB 请求体拦截（实际字节 & Content-Length 头）
    const oversizedBody = 'a'.repeat(MAX_PROXY_BODY_BYTES + 10);
    const overActual = validateProxyRequest('POST', oversizedBody);
    expect(overActual.ok).toBe(false);
    expect(overActual.status).toBe(413);

    const overHeader = validateProxyRequest(
      'POST',
      JSON.stringify(validPayload),
      MAX_PROXY_BODY_BYTES + 1
    );
    expect(overHeader.ok).toBe(false);
    expect(overHeader.status).toBe(413);
  });

  it('sanitizeErrorMessage: 彻底脱敏明文 API Key 与 Bearer Token', () => {
    const secret = 'sk-live-secret9876543210abcdef';
    const raw = `Upstream error with key ${secret} and header Authorization: Bearer ${secret}`;
    const masked = sanitizeErrorMessage(raw, secret);

    expect(masked).not.toContain(secret);
    expect(masked).not.toContain('9876543210abcdef');
    expect(masked).toContain('REDACTED');

    // 无显式 apiKey 参数时也能自动脱敏 sk- 与 Bearer 模式
    const autoMasked = sanitizeErrorMessage('Failed: Bearer tok_abcdef1234567890 / sk-proj1234567890xyz');
    expect(autoMasked).not.toContain('tok_abcdef1234567890');
    expect(autoMasked).not.toContain('sk-proj1234567890xyz');
  });

  it('静态安全扫描：src/、api/ 与 dist/ 中 0 硬编码 sk- 真实 API Key', () => {
    const scanDirs = [SRC_DIR, API_DIR, DIST_DIR];
    const keyRegex = /\bsk-[A-Za-z0-9]{16,}\b/g;
    const findings: string[] = [];

    for (const dir of scanDirs) {
      for (const file of walkFiles(dir)) {
        if (!/\.(ts|tsx|js|mjs|cjs|html|css|json)$/i.test(file)) continue;
        const content = fs.readFileSync(file, 'utf8');
        const matches = content.match(keyRegex);
        if (matches && matches.length > 0) {
          findings.push(`${path.relative(MVP_ROOT, file)}: ${matches.join(', ')}`);
        }
      }
    }
    expect(findings).toEqual([]);
  });
});

// ============================================================================
// 7. AC-12 / AC-13 状态持久化与回退
// ============================================================================
describe('AC-12 / AC-13: 工作区持久化、active_mode 恢复、一键清除 Key 与本地 PDF 缓存清理', () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(async () => {
    await clearAllLocalPdfPages();
    clearWorkspaceStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  it('AC-12 / AC-13: loadWorkspace / saveWorkspace 完整保存并恢复 active_mode、stale 精细化回退标记与用户干预数据', () => {
    const ws: PersistedWorkspace = {
      active_mode: 'byok',
      step: 3,
      maxCompletedStep: 4,
      stale: { 2: false, 3: false, 4: true },
      constraintUpdatedBanner: true,
      activePackId: null,
      selectedSampleIds: ['A1', 'B2'],
      localFiles: [],
      onlyShowDemo24: false,
      constraints: {
        research_interest: '数字鸿沟',
        preferred_data: ['上市公司年报'],
        preferred_methods: ['DID'],
      },
      matrixView: 'full',
      matrixCheckedIds: ['A1', 'B2'],
      manualReview: { A1: 'confirmed', B2: 'flagged' },
      byokEvidenceByDoc: {},
      byokGaps: [],
      selectedGapIds: ['GAP_01'],
      gapNotes: { GAP_01: '保留该备注用于开题报告' },
      byokTopics: [],
      displayedTopicIds: ['T01', 'T02'],
      topicRotationOffset: 2,
      starredTopicIds: ['T01'],
      exportOnlyStarred: true,
    };

    expect(saveWorkspace(ws)).toBe(true);
    const restored = loadWorkspace();
    expect(restored).not.toBeNull();
    expect(restored!.active_mode).toBe('byok');
    expect(restored!.step).toBe(3);
    expect(restored!.stale).toEqual({ 2: false, 3: false, 4: true });
    expect(restored!.constraintUpdatedBanner).toBe(true);
    expect(restored!.manualReview).toEqual({ A1: 'confirmed', B2: 'flagged' });
    expect(restored!.gapNotes).toEqual({ GAP_01: '保留该备注用于开题报告' });
    expect(restored!.starredTopicIds).toEqual(['T01']);
  });

  it('AC-09 / AC-12: clearByokApiKey 彻底删除本地 API Key 且不破坏已保存的工作区数据', () => {
    const ws: PersistedWorkspace = {
      active_mode: 'byok',
      step: 4,
      maxCompletedStep: 4,
      stale: { 2: false, 3: false, 4: false },
      constraintUpdatedBanner: false,
      activePackId: null,
      selectedSampleIds: ['A1', 'W01'],
      localFiles: [],
      onlyShowDemo24: true,
      constraints: { research_interest: '青年就业', preferred_data: [], preferred_methods: [] },
      matrixView: 'compact',
      matrixCheckedIds: ['A1', 'W01'],
      manualReview: { A1: 'confirmed' },
      byokEvidenceByDoc: {},
      byokGaps: [],
      selectedGapIds: ['GAP_02'],
      gapNotes: { GAP_02: '保留备注' },
      byokTopics: [],
      displayedTopicIds: ['T05'],
      topicRotationOffset: 0,
      starredTopicIds: ['T05'],
      exportOnlyStarred: false,
    };
    saveWorkspace(ws);

    const secretKey = 'sk-localstorage-wipe-test-999999';
    saveByokSettings({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: secretKey,
      model: 'deepseek-chat',
      concurrency: 3,
      useProxy: true,
    });
    expect(loadByokSettings().apiKey).toBe(secretKey);

    const cleared = clearByokApiKey();
    expect(cleared.apiKey).toBe('');
    expect(loadByokSettings().apiKey).toBe('');
    expect(loadByokSettings().baseUrl).toBe('https://api.deepseek.com/v1');
    expect(globalThis.localStorage.getItem(BYOK_STORAGE_KEY)).not.toContain(secretKey);

    // 工作区数据完整保留（支持清除 Key 后只读核验与导出）
    const wsAfterClear = loadWorkspace();
    expect(wsAfterClear).not.toBeNull();
    expect(wsAfterClear!.active_mode).toBe('byok');
    expect(wsAfterClear!.starredTopicIds).toEqual(['T05']);
    expect(wsAfterClear!.gapNotes).toEqual({ GAP_02: '保留备注' });
  });

  it('AC-12: deleteLocalPdfPages 与 clearAllLocalPdfPages 正常写入、单篇删除与全量清空', async () => {
    const doc1: DocumentPages = {
      doc_id: 'LOCAL_1',
      page_count: 1,
      pages: [{ page_num: 1, text: '本地上传文献一测试正文。' }],
    };
    const doc2: DocumentPages = {
      doc_id: 'LOCAL_2',
      page_count: 1,
      pages: [{ page_num: 1, text: '本地上传文献二测试正文。' }],
    };

    await saveLocalPdfPages(doc1);
    await saveLocalPdfPages(doc2);
    expect((await getLocalPdfPages('LOCAL_1'))?.doc_id).toBe('LOCAL_1');
    expect((await getLocalPdfPages('LOCAL_2'))?.doc_id).toBe('LOCAL_2');

    await deleteLocalPdfPages('LOCAL_1');
    expect(await getLocalPdfPages('LOCAL_1')).toBeNull();
    expect((await getLocalPdfPages('LOCAL_2'))?.doc_id).toBe('LOCAL_2');

    await clearAllLocalPdfPages();
    expect(await getLocalPdfPages('LOCAL_2')).toBeNull();
  });
});
