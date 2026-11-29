# GapFunnel · 经管实证文献缺口与选题挖掘助手（MVP v1.1）

- **在线公网演示（免 Key 开箱体验）**：[https://austinxue.github.io/gapfunnel-mvp/](https://austinxue.github.io/gapfunnel-mvp/)
- **GitHub 仓库**：[https://github.com/austinxue/gapfunnel-mvp](https://github.com/austinxue/gapfunnel-mvp)

面向经管/社科领域研究生的桌面端网页版四步可控研究漏斗工具，严格依据 `04-PRD.md`（`v1.0`）实现：

1. **Step 1 文献导入与意图设定**：内置课程 58 篇「AI 与就业」样本库（构建期文本质检分层：24 篇绿标免 Key 可演示 / 25 篇灰标 BYOK 实时解析 / 9 篇无可用文本层自动禁用）与 3 套一键演示包；支持 BYOK 模式下上传本地 PDF（`pdfjs-dist` 本地 worker 物理页提取、扫描件/加密/损坏单篇隔离）及可选研究约束。
2. **Step 2 经管 9 字段证据矩阵**：默认「核心 5 列紧凑视图」，一键切换「完整 9 列」，支持语种/识别方法/关键词筛选、人工核对三态切换与 UTF-8 BOM + RFC 4180 完整 11 列 CSV 导出。
3. **Step 3 5 类研究缺口挖掘**：基于跨篇交叉比对识别 5 类结构化缺口（冲突型强制双边非空对照），采用 `quote_id` 封闭引证白名单防止下游二次编造。
4. **Step 4 可落地实证选题建议与导出**：每张卡片必含中英文题目+RQ、实证设计雏形（Y/X/识别策略/机制/异质性）、具名公开数据源与审稿风险应对、页码级原文引证链；支持收藏置顶轮换与 5 章节 Markdown 开题备忘录导出。
5. **全局 `420px` 原文回溯抽屉**：三层物理拆分按需加载（首屏仅加载 `catalog.json` `< 50 KB`），执行分语种确定性三级防幻觉校验（中文 `≥ 8` 字 / 英文 `≥ 4` 词红线），精准 `<mark>` 高亮物理页上下文并自动滚动居中。

---

## 本地运行与构建

### 1. 环境要求
- Node.js `>= 20`
- Python 3（仅需重新提取 58 篇样本库 PDF 时使用，依赖 `PyMuPDF` / `fitz`）

### 2. 安装依赖与本地启动（含 `/api/llm-proxy` 同源代理）

```bash
cd 06-MVP
npm install
npm run dev
```

启动后在桌面浏览器（推荐宽度 `≥ 1280px`）访问终端输出的地址（默认 `http://localhost:5173`）：
- **零配置体验**：默认处于「免 Key 演示模式」，点击 Step 1 任一预设包即可在 `< 1.5s` 内跑通 4 步并点击任意来源徽章核验真实 PDF 物理页原文。
- **BYOK 实时解析**：点击右上角「模型设置」，填写任意 OpenAI 兼容网关（DeepSeek / OpenAI / OpenRouter / 通义千问）API Key（仅存本地 `localStorage`，支持一键清除），即可上传自备 PDF 或勾选样本库其余可读文献实时抽取。

### 3. 生产构建与预览

```bash
npm run build
npm run preview
```

### 4. 重建样本库静态三层数据（可选）

```bash
npm run extract:corpus
```

该脚本读取上级目录 `AI就业文献PDF.zip`，生成 `public/data/catalog.json`、`public/data/preset-evidence.json`、`public/data/pages/{doc_id}.json` 及构建质检报告 `public/data/data-quality-report.json`（不向前端产物写入任何原始 PDF 二进制）。

---

## 公网部署指南

### 推荐方案：Vercel / Cloudflare Pages（原生支持无状态 `/api/llm-proxy`）
1. 将 `06-MVP/` 推送至 GitHub 仓库并在 Vercel 导入（已内置 `vercel.json` 与 `api/llm-proxy.ts`，代理内置 HTTPS/POST/SSRF 私网拦截/2MB/60s 安全护栏，零日志零落盘）。
2. Build Command：`npm run build`，Output Directory：`dist`，环境变量 `VITE_PROXY_AVAILABLE=true`。

### 备用方案：GitHub Pages 纯静态托管
1. 构建时指定 `VITE_PROXY_AVAILABLE=false npm run build`，将 `dist/` 发布至 GitHub Pages。
2. 免 Key 演示模式 100% 完整可用；BYOK 模式自动隐藏内置代理开关，用户直接连接支持浏览器 CORS 的网关（DeepSeek / OpenAI / OpenRouter）即可实时运行。
