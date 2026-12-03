# 可溯源综述数据契约 · Traceable Review schema

项目目录为 `<dataDir>/reviews/<libType>-<libId>/<slug>/`。下列记录均须包含 `schema_version: "1.0"`，并遵循 `runtime/src/features/review/schemas.ts` 中的严格校验。SHA-256 使用 64 位十六进制字符串，时间戳使用带时区的 ISO 8601 日期时间。

## 证据卡 · `evidence.jsonl`

每行是一张 JSON 对象。文本字段使用 Unicode。引语和论断不得为空白。

| 字段 | 定义 |
| --- | --- |
| `card_id` | `EC-<ITEMKEY>-<NNNN>`，条目内序号从 `0001` 开始，最多四位。键由大写英文字母和数字组成，须与 `item_key` 相同。分配后保持稳定，同一张卡重复提交应复用原 ID。 |
| `item_key`、`attachment_key` | Zotero 条目键，以及来源附件键。只有摘要、没有 PDF 时，`attachment_key` 为 `null`。 |
| `content_sha256` | 来源内容的 SHA-256。PDF 页缓存使用原始 PDF 文件字节的哈希。 |
| `quote` | 来源中的逐字引语，保留原文语言。 |
| `quote_norm_sha256` | 将 `normalizeForMatch(quote)` 编码为 UTF-8 后计算的 SHA-256。 |
| `char_start`、`char_end` | 以 UTF-16 代码单元计的半开区间 `[start, end)`。起点大于等于 0，终点大于等于起点。 |
| `page`、`page_label` | 从 1 开始的 PDF 物理页码，以及供引用的页码标签。PDF 未提供标签时，取物理页码的字符串。无页码定位时两者均为 `null`。 |
| `page_source` | `exact`（根据 PDF 页文本定位）、`approximate`（云端全文或本地全文缓存等无页结构来源）或 `none`（无页码）。`exact` 必须同时有附件键、物理页和标签；`none` 不得带页码或标签。正式引用优先使用精确定位。 |
| `paragraph` | 引语起点所在的页内段落序号，从 1 开始。 |
| `ambiguous_location` | 可选。规范化后的引语在来源中出现不止一处时为 `true`，此时取第一处命中。 |
| `section` | 原文章节名，未知时用空字符串。 |
| `claim` | 用自己的话陈述的论断。 |
| `claim_type` | `finding`、`mechanism`、`method`、`clinical`、`contradiction` 或 `limitation`。 |
| `support_tier` | `full_text` 或 `abstract`。 |
| `lang` | `en`、`zh` 或 `mixed`。 |
| `created_at`、`created_by` | 创建时间，以及 `agent` 或 `user`。 |
| `schema_version` | 固定为 `"1.0"`。 |

引语校验要求 `normalizeForMatch(quote)` 与来源文本中一段连续内容的规范化结果完全一致。规范化包括 Unicode NFKC、连接连字符断行的拉丁单词、统一引号和破折号、折叠并修剪空白，以及去除中日韩文字之间和文字与相邻标点之间的空白。大小写和数字仍参与匹配。校验失败时拒收，可返回接近的候选段落供复核。结构校验可通过 `parseEvidenceCard` 执行，来源哈希和引语仍须结合实际文本校验。

PDF 全文偏移基于物理页顺序拼接的字符串，页与页之间为两个换行符（`"\n\n"`），包括空页，无尾部分隔符。页内偏移从该页开头计算。定位在单页内匹配，跨栏引语的段落取起始段。云端文本偏移先用规范化文本对齐，再换算成 PDF 全文偏移。对齐允许额外的空白差异，来源相异时使用唯一的页或段落文本作为锚点。

## 项目 · `project.json`

```json
{
  "schema_version": "1.0",
  "slug": "hf-sglt2-energy",
  "question": "哪些证据支持这一机制？",
  "language": "zh",
  "library": { "type": "user", "id": 123 },
  "scope": { "collection_key": "ABCD1234", "include_subcollections": true, "item_keys": [] },
  "citation": { "style": "china-national-standard-gb-t-7714-2015-numeric", "locale": "zh-CN" },
  "created_at": "2026-11-18T00:00:00Z"
}
```

`slug` 使用以单个连字符分隔的小写字母或数字段，最长 100 个字符。`language` 为 `en`、`zh` 或 `mixed`。`library.type` 为 `user` 或 `group`；`id` 为正整数，个人桌面库可用 `user` + `0`。未指定时，引用样式默认为 `vancouver`，locale 在中文项目为 `zh-CN`，否则为 `en-US`。通过 `item_keys` 指定条目时，`collection_key` 可以为 `null`。

## 语料记录 · `corpus.json`

文件本身是一个对象：`schema_version`、可选的 `project_sha256`（与当前 `project.json` 绑定，设置变更后需重建），以及 `entries` 数组。每个条目使用下列记录格式。

```json
{
  "schema_version": "1.0",
  "item_key": "ABCD1234",
  "item_version": 123,
  "title": "Synthetic methods note",
  "doi": null,
  "attachment_key": "XYZW4567",
  "text_status": "full_text",
  "text_source": "pdf_bytes",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "pages": 2,
  "page_labels": ["1187", "1188"],
  "lang": "en",
  "notes": []
}
```

`text_status` 为 `full_text`、`abstract_only` 或 `no_text`。`text_source` 为 `zotero_cloud_fulltext`、`pdf_bytes` 或 `local_ft_cache`。`doi`、`attachment_key`、`text_source` 和 `content_sha256` 缺失时用 `null`。未知页数用 0，未知标签用空数组。提供标签时，每个物理页对应一个标签。`lang` 为 `en`、`zh` 或 `mixed`，`notes` 是字符串数组。

可选字段：`page_mapping`（`exact`、`approximate` 或 `none`；有 PDF 字节并用 pdfjs 抽取时为 `exact`）；`abstract_text`（仅摘要时保存，供摘要级引语校验）；`other_attachment_keys`（未选中的额外 PDF 附件）；`annotations_count`（只读统计所选 PDF 上的 Zotero 子批注/高亮数量，不写回 Zotero）；`indexed_pages`（云端全文索引页数）。

## PDF 页缓存 · `pages/<attachment_key>.<content_sha256>.json`

由调用方指定缓存根目录。哈希变化时生成独立文件。

```json
{
  "schema_version": "1.0",
  "attachment_key": "XYZW4567",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "text_status": "full_text",
  "page_labels": ["1187"],
  "pages": [
    {
      "page": 1,
      "page_label": "1187",
      "text": "Synthetic page.",
      "paragraphs": [{ "index": 1, "char_start": 0, "char_end": 15 }]
    }
  ]
}
```

`pages` 按物理页顺序排列，`page_labels` 与逐页标签一致。`paragraphs` 是有序、互不重叠的页内半开区间，未分段或空页用空数组。提取时以列边界、行距和缩进划分段落。少于 8 个非空白、非替换字符时，`text_status` 为 `no_text`。图像扫描件保留物理页和标签，页文本为空。

## 提纲、校验与 Zotero 笔记

`outline.json` 的 `sections[].claims[]` 中，每条论断包含 `claim_id`、`text` 和
`card_ids`。Markdown 提纲使用标题和项目符号，卡片引用沿用 `[@EC-…]`。直接引用
`[@item:KEY]` 计入语料覆盖率，论断支撑来自证据卡。

`review_passages` 的 `source: "annotations"` 返回高亮候选的条目键、附件键、批注键、
引语、页码和页面标签。用 `review_evidence_add` 在当前语料文本中逐字定位后，才能生成卡片。

`verification.json` 的 `semantic_skeleton` 每条包含 `id`、`sentence`、`quotes`、
`sentence_sha256` 和 `quotes_sha256`。通过 `apply_semantic` 提交 ID、两个哈希、
判定和理由。已处理和待处理的数量记录在 `summary.semantic`。

Zotero 子笔记以 `[AI4S-Evidence-Note:v1:<slug>:<item_key>]` 标记归属，每张卡对应
`[AI4S-Evidence-Card:v1:<card_id>]`。本地 `evidence.jsonl` 保存卡片完整记录。

具体步骤见 [提纲、校验与导出](draft-markers-and-export.md)。
