export type RunMode = 'demo' | 'byok';
export type LanguageCode = 'zh' | 'en';
export type TextQuality = 'ok' | 'unreadable';
export type FindingDirection = 'positive' | 'negative' | 'insignificant' | 'heterogeneous' | 'descriptive';
export type ManualReviewStatus = 'unreviewed' | 'confirmed' | 'flagged';
export type VerifiedStatus = 'verified' | 'unverified';
export type GapType = 'conflict' | 'sample_blank' | 'method_limit' | 'mechanism_blackbox' | 'timeliness_shift';
export type FeasibilityRating = '高' | '中' | '低';

export interface PresetPack {
  id: string;
  name: string;
  badge: string;
  count: number;
  docIds: string[];
  desc: string;
}

export interface CatalogItem {
  doc_id: string;
  series: string;
  file_name: string;
  title: string;
  authors: string;
  year: number;
  language: LanguageCode;
  page_count: number;
  valid_char_count: number;
  text_quality: TextQuality;
  has_preparsed_evidence: boolean;
}

export interface CatalogData {
  version: string;
  total_docs: number;
  presetPacks: PresetPack[];
  catalog: CatalogItem[];
}

export interface PageSlice {
  page_num: number;
  text: string;
}

export interface DocumentPages {
  doc_id: string;
  page_count: number;
  pages: PageSlice[];
}

export interface UserConstraints {
  research_interest: string;
  preferred_data: string[];
  preferred_methods: string[];
}

export interface HighlightRange {
  start: number;
  end: number;
}

export interface VerifiedQuote {
  quote_id: string;
  field: string;
  doc_id: string;
  page_num: number;
  verbatim_quote: string;
  zh_gloss: string | null;
  verified_status: VerifiedStatus;
  matched_page_num: number | null;
  match_tier?: 'L1' | 'L2' | 'L3';
  highlight_range?: HighlightRange | null;
}

export interface TruncatedInfo {
  covered_pages: number;
  total_pages: number;
  label: string;
}

export interface PaperEvidence {
  doc_id: string;
  citation_label: string;
  language: LanguageCode;
  year: number;
  research_question: string;
  x_variable_and_measure: string;
  y_variable: string;
  data_and_sample: string;
  identification_strategy: string;
  method_tags: string[];
  core_findings: string;
  finding_direction: FindingDirection;
  mechanism_and_heterogeneity: string;
  author_limitations: string;
  manual_review_status: ManualReviewStatus;
  truncated_info: TruncatedInfo | null;
  verified_quotes: VerifiedQuote[];
  is_local?: boolean;
  file_name?: string;
}

export interface ContrastSides {
  side_a_label: string;
  side_a_docs: string[];
  side_b_label: string;
  side_b_docs: string[];
}

export interface ResearchGap {
  gap_id: string;
  gap_type: GapType;
  title: string;
  description: string;
  related_doc_ids: string[];
  contrast_sides?: ContrastSides | null;
  quote_ids: string[];
  user_note?: string;
}

export interface EmpiricalDesign {
  y_var: string;
  x_measure: string;
  identification_strategy: string;
  mechanisms: string;
  heterogeneity: string;
}

export interface FeasibilityAssessment {
  rating: FeasibilityRating;
  suggested_public_data: string[];
  endogeneity_and_review_risks: string;
  mitigation_plan: string;
}

export interface TopicProposal {
  topic_id: string;
  title_zh: string;
  title_en: string;
  research_question: string;
  empirical_design: EmpiricalDesign;
  feasibility_assessment: FeasibilityAssessment;
  linked_gap_ids: string[];
  quote_ids: string[];
  tags?: string[];
  matched_constraint_tags: string[];
  is_starred: boolean;
}

export interface PresetEvidenceData {
  version: string;
  evidenceByDoc: Record<string, PaperEvidence>;
  gapPool: ResearchGap[];
  topicPool: TopicProposal[];
}

export interface LocalPdfMeta {
  doc_id: string;
  file_name: string;
  size_mb: number;
  page_count: number;
  valid_char_count: number;
  language: LanguageCode;
  status: 'ready' | 'scanned' | 'encrypted' | 'corrupted' | 'error';
  error_message?: string;
}

export interface ByokSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  concurrency: number;
  useProxy: boolean;
}

export interface ExtractionDocStatus {
  doc_id: string;
  label: string;
  status: 'pending' | 'running' | 'success' | 'skipped' | 'failed';
  message?: string;
  reusedPreset?: boolean;
}

export interface PersistedWorkspace {
  active_mode: RunMode;
  step: 1 | 2 | 3 | 4;
  maxCompletedStep: number;
  stale: { 2: boolean; 3: boolean; 4: boolean };
  constraintUpdatedBanner: boolean;
  activePackId: string | null;
  selectedSampleIds: string[];
  localFiles: LocalPdfMeta[];
  onlyShowDemo24: boolean;
  constraints: UserConstraints;
  matrixView: 'compact' | 'full';
  matrixCheckedIds: string[];
  manualReview: Record<string, ManualReviewStatus>;
  byokEvidenceByDoc: Record<string, PaperEvidence>;
  byokGaps: ResearchGap[];
  selectedGapIds: string[];
  gapNotes: Record<string, string>;
  byokTopics: TopicProposal[];
  displayedTopicIds: string[];
  topicRotationOffset: number;
  starredTopicIds: string[];
  exportOnlyStarred: boolean;
}
