---
hide: [navigation, toc]
---

# XPOLAR { .xs-hero-title }

<p class="xs-tagline">在文献里找准方向。</p>

<p class="xs-sub"><b>eXplainable Platform Of Literature Analysis &amp; Review</b>（可解释的文献分析与综述平台），原名 AI4S Literature Workbench。写综述时，每一条引文都能追溯到真实的论文。</p>

<p class="xs-sub">免费开源，直接接入你正在用的 AI Agent。用自然语言说出研究问题，它会在 PubMed 和 OpenAlex 联合检索并记录每条检索式，把文献连同期刊指标同步进 Zotero，再写出每句论述都附带证据标记的初稿。</p>

[安装 :material-download:](install.md){ .md-button .md-button--primary }
[入门](getting-started.md){ .md-button }
[GitHub :fontawesome-brands-github:](https://github.com/Frankkk1912/ai4s-literature-workbench){ .md-button }

![Zotero 里的 IF、JCR、CAS 列和 Priority 星标](assets/metrics-columns.gif){ .xs-shot width="720" }

## 三步闭环

<div class="grid cards" markdown>

-   :material-magnify:{ .lg } **检索与排序**

    ---

    联合检索 PubMed 和 OpenAlex，按 DOI 或 PMID 去重，生成完整检索记录，并标注 Priority 1–3 提示阅读顺序。

-   :material-bookshelf:{ .lg } **同步至 Zotero**

    ---

    复用文献库里已有的条目，把文献和检索记录放进同一个分类，并填好 IF、JCR、CAS 列。

-   :material-fountain-pen-tip:{ .lg } **可溯源写作**

    ---

    每句论述附 `[EV:n]` 证据标记；只有摘要、证据薄弱或无法解析的引文单独列出，方便你核对。

</div>

## 为什么不直接问聊天机器人？

| | XPOLAR | 手动流程 | 通用聊天机器人 |
| --- | --- | --- | --- |
| 文献来源 | 实时检索 PubMed 和 OpenAlex | 手动翻数据库网站 | 模型记忆，容易编造引文 |
| 检索记录 | `report.md`，含检索式和命中数 | 零散笔记 | 无 |
| Zotero | 本地免密钥读取，经你授权写入 | 逐条导入 | 无法访问 |
| 期刊指标 | 内置 2025 JCR/IF 表，CAS 分区经 EasyScholar | 逐个期刊查 | 未经核实，常常过时 |
| 写作 | 只基于已保存的证据，带 `[EV:n]` | 靠记忆 | 不了解你的文献库 |

## 支持的 Agent

Claude Desktop、Claude Code、Codex、ChatGPT desktop、WorkBuddy、CodeBuddy、Trae、Qoder。API 密钥都是可选的，保存在你电脑上的本地文件里，不会出现在对话中。

[安装指南](install.md){ .md-button }
