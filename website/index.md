---
hide: [navigation, toc]
---

# XPOLAR { .xs-hero-title }

<p class="xs-tagline">Find your bearing in the literature.</p>

<p class="xs-sub"><b>eXplainable Platform Of Literature Analysis &amp; Review</b>, formerly AI4S Literature Workbench. Reviews where every citation traces back to a real paper.</p>

<p class="xs-sub">A free, open-source workbench for the AI agent you already use. Ask a research question in plain language: it searches PubMed and OpenAlex, logs every query, syncs the papers into Zotero with journal metrics, and drafts text in which each claim links to saved evidence.</p>

[Install :material-download:](install.md){ .md-button .md-button--primary }
[Getting started](getting-started.md){ .md-button }
[GitHub :fontawesome-brands-github:](https://github.com/Frankkk1912/ai4s-literature-workbench){ .md-button }

![IF, JCR and CAS columns with Priority stars in Zotero](assets/metrics-columns.gif){ .xs-shot width="720" }

## A three-step closed loop

<div class="grid cards" markdown>

-   :material-magnify:{ .lg } **Search and rank**

    ---

    Queries PubMed and OpenAlex, merges duplicates by DOI or PMID, writes a full search record, and marks papers Priority 1–3 to guide your reading order.

-   :material-bookshelf:{ .lg } **Sync to Zotero**

    ---

    Reuses items already in your library, files papers and the search record in one collection, and fills IF, JCR and CAS columns.

-   :material-fountain-pen-tip:{ .lg } **Traceable drafting**

    ---

    Tags each claim with `[EV:n]` pointing to saved evidence, and lists abstract-only, weak or unresolved citations for you to check.

</div>

## Why not just ask a chatbot?

| | XPOLAR | Manual workflow | General chatbots |
| --- | --- | --- | --- |
| Where papers come from | Live PubMed and OpenAlex queries | Browsing database sites by hand | Model memory, prone to invented citations |
| Search record | `report.md` with exact queries and counts | Personal notes, if any | None |
| Zotero | Reads locally without a key; writes with your permission | Item-by-item import | No access |
| Journal metrics | Bundled 2025 JCR/IF table; CAS via EasyScholar | Looked up one journal at a time | Unverified, often outdated |
| Drafting | Only from saved evidence, with `[EV:n]` links | From memory | Unaware of your library |

## Works with your agent

Claude Desktop, Claude Code, Codex, ChatGPT desktop, WorkBuddy, CodeBuddy, Trae and Qoder. API keys are optional and stay in a local file on your computer, never in the chat.

[Install guide](install.md){ .md-button }
