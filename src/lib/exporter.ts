import type {
  GapType,
  ManualReviewStatus,
  PaperEvidence,
  ResearchGap,
  RunMode,
  TopicProposal,
  UserConstraints,
  VerifiedQuote,
} from './types';

export const GAP_TYPE_NAMES: Record<GapType, string> = {
  conflict: '结论冲突型',
  sample_blank: '样本与场景空白',
  method_limit: '测度与方法局限',
  mechanism_blackbox: '机制黑箱型',
  timeliness_shift: '时效与技术迭代',
};

export const REVIEW_STATUS_NAMES: Record<ManualReviewStatus, string> = {
  unreviewed: '未核对',
  confirmed: '已核对',
  flagged: '存疑',
};

export const CSV_HEADERS = [
  'doc_id',
  '文献标识',
  '研究问题',
  '核心解释变量X及测度',
  '被解释变量Y',
  '数据来源与样本区间',
  '识别策略与计量方法',
  '核心结论',
  '机制与异质性发现',
  '作者自述局限',
  '核心引证页码汇总',
] as const;

/**
 * RFC 4180 compliant CSV cell escaping.
 */
export function csvEscape(value: unknown): string {
  const s = value == null ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Generate full 11-column CSV string with UTF-8 BOM and CRLF line endings (PRD P0-07 / AC-07).
 */
export function generateEvidenceCSV(docs: PaperEvidence[]): string {
  const rows: string[] = [CSV_HEADERS.map(csvEscape).join(',')];
  for (const ev of docs) {
    const pagesSummary =
      (ev.verified_quotes || [])
        .map((q) => `${q.doc_id} P.${q.matched_page_num ?? q.page_num}`)
        .join('; ') || '原文未报告';
    rows.push(
      [
        ev.doc_id,
        ev.citation_label || '原文未报告',
        ev.research_question || '原文未报告',
        ev.x_variable_and_measure || '原文未报告',
        ev.y_variable || '原文未报告',
        ev.data_and_sample || '原文未报告',
        ev.identification_strategy || '原文未报告',
        ev.core_findings || '原文未报告',
        ev.mechanism_and_heterogeneity || '原文未报告',
        ev.author_limitations || '原文未报告',
        pagesSummary,
      ]
        .map(csvEscape)
        .join(',')
    );
  }
  return '\uFEFF' + rows.join('\r\n');
}

export function buildSingleTopicMarkdown(
  topic: TopicProposal,
  isStarred: boolean,
  quoteIndex: Record<string, VerifiedQuote>
): string {
  const quotes = (topic.quote_ids || []).map((qid) => quoteIndex[qid]).filter(Boolean);
  const dataList = topic.feasibility_assessment?.suggested_public_data || [];
  return [
    `### ${isStarred ? '★ 优先备选 · ' : ''}${topic.title_zh}`,
    `- **英文参考题目**：*${topic.title_en}*`,
    `- **一句话核心研究问题**：${topic.research_question}`,
    `- **实证设计雏形**：`,
    `  - 被解释变量（Y）：${topic.empirical_design.y_var}`,
    `  - 核心解释变量（X 测度）：${topic.empirical_design.x_measure}`,
    `  - 识别策略与计量方法：${topic.empirical_design.identification_strategy}`,
    `  - 机制检验：${topic.empirical_design.mechanisms}`,
    `  - 异质性检验：${topic.empirical_design.heterogeneity}`,
    `- **可行性与审稿风险评估（评级：${topic.feasibility_assessment.rating}）**：`,
    `  - 推荐公开数据源：${dataList.join('、') || '原文未报告'}`,
    `  - 潜在审稿风险：${topic.feasibility_assessment.endogeneity_and_review_risks}`,
    `  - 应对思路：${topic.feasibility_assessment.mitigation_plan}`,
    `- **关联缺口与页码引证**：${topic.linked_gap_ids.join(', ')} | ${
      quotes.map((q) => `${q.doc_id} P.${q.matched_page_num ?? q.page_num}`).join('；') || '无'
    }`,
  ].join('\n');
}

export interface MarkdownExportInput {
  mode: RunMode;
  constraints: UserConstraints;
  docs: PaperEvidence[];
  gaps: ResearchGap[];
  gapNotes: Record<string, string>;
  topics: TopicProposal[];
  starredTopicIds: Set<string>;
  exportOnlyStarred: boolean;
  manualReview: Record<string, ManualReviewStatus>;
  quoteIndex: Record<string, VerifiedQuote>;
  generatedAt?: string;
}

function escapeMdCell(s: string): string {
  return String(s || '原文未报告')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

/**
 * Generate fixed 5-chapter Markdown research memo (PRD P0-07 / AC-07).
 */
export function generateMemoMarkdown(input: MarkdownExportInput): string {
  const {
    mode,
    constraints,
    docs,
    gaps,
    gapNotes,
    starredTopicIds,
    exportOnlyStarred,
    manualReview,
    quoteIndex,
  } = input;

  const selectedTopics = exportOnlyStarred
    ? input.topics.filter((t) => starredTopicIds.has(t.topic_id))
    : input.topics;

  const quoteSet = new Map<string, VerifiedQuote>();
  for (const d of docs) {
    for (const q of d.verified_quotes || []) {
      quoteSet.set(q.quote_id, q);
    }
  }

  const ts = input.generatedAt || new Date().toLocaleString('zh-CN');

  const lines: string[] = [
    `# GapFunnel 开题研究备忘录`,
    `> 生成时间：${ts} | 运行模式：${mode === 'demo' ? '免Key演示模式' : 'BYOK实时模式'}`,
    ``,
    `## 一、筛选文献清单与个人约束摘要`,
    `- **研究兴趣方向**：${constraints.research_interest?.trim() || '未限定（文献自动发散）'}`,
    `- **偏好公开数据源**：${constraints.preferred_data.join('、') || '未限定'}`,
    `- **偏好计量方法**：${constraints.preferred_methods.join('、') || '未限定'}`,
    `- **纳入分析文献（共 ${docs.length} 篇）**：${docs.map((d) => `${d.doc_id} ${d.citation_label}`).join('；')}`,
    ``,
    `## 二、选定核心研究缺口清单`,
    ...gaps.map((g) => {
      const note = (gapNotes[g.gap_id] ?? g.user_note ?? '').trim();
      const contrastLine =
        g.gap_type === 'conflict' && g.contrast_sides
          ? `\n  - 正反对照：立场 A（${g.contrast_sides.side_a_label}） vs 立场 B（${g.contrast_sides.side_b_label}）`
          : '';
      return `- **[${GAP_TYPE_NAMES[g.gap_type]}] ${g.title}**\n  - 缺口阐述：${g.description}${contrastLine}\n  - 支撑文献：${g.related_doc_ids.join('、')}\n  - 个人备注：${note || '无'}`;
    }),
    ``,
    `## 三、可落地实证选题建议卡片`,
    ...(selectedTopics.length > 0
      ? selectedTopics.map((t) =>
          buildSingleTopicMarkdown(t, starredTopicIds.has(t.topic_id), quoteIndex)
        )
      : ['> 当前筛选条件下无已收藏选题卡片。']),
    ``,
    `## 四、文献证据矩阵摘要表`,
    `| 文献 | 核心解释变量 X | 被解释变量 Y | 识别策略 | 核心结论 | 人工核对 |`,
    `| --- | --- | --- | --- | --- | --- |`,
    ...docs.map((d) => {
      const rev = manualReview[d.doc_id] || d.manual_review_status || 'unreviewed';
      return `| ${escapeMdCell(`${d.doc_id} ${d.citation_label}`)} | ${escapeMdCell(
        d.x_variable_and_measure
      )} | ${escapeMdCell(d.y_variable)} | ${escapeMdCell(
        d.identification_strategy
      )} | ${escapeMdCell(d.core_findings)} | ${REVIEW_STATUS_NAMES[rev]} |`;
    }),
    ``,
    `## 五、页码级原文引证附录`,
    ...(quoteSet.size > 0
      ? Array.from(quoteSet.values()).map((q) => {
          const rev = manualReview[q.doc_id] === 'flagged' ? ' **[人工标记：存疑]**' : '';
          const vLabel =
            q.verified_status === 'verified'
              ? q.matched_page_num && q.matched_page_num !== q.page_num
                ? `命中相邻页 P.${q.matched_page_num}`
                : '已命中原文'
              : '待人工核验';
          return `- **${q.doc_id} · PDF 第 ${q.matched_page_num ?? q.page_num} 页**（校验：${vLabel}）${rev}：“${q.verbatim_quote}”`;
        })
      : ['- 暂无可导出原文引证条目。']),
  ];

  return lines.join('\n');
}
