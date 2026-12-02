# Literature Fulltext MCP

An independent, OA-first MCP runtime for the AI4S Literature Workbench. It uses
only public HTTP/HTTPS open-access routes — Europe PMC (DOI to PMCID to PMC
PDF), Unpaywall `oa_locations` (when a contact email is configured), arXiv,
bioRxiv/medRxiv, and explicit candidate URLs — validates an actual
main-article PDF before creating a compact hashed handoff, and never handles
Zotero credentials or institutional login state.

All outbound requests are rate limited: requests to one host are serialized
and spaced, per-host and workbench-wide hourly/daily caps protect this
workstation's network address, and any host that answers HTTP 403/429 is
paused for a cooldown window while the other hosts keep working. A separate
Desktop add-on job can additionally run Zotero's own Find Available PDF
(user-configured resolvers, institutional proxy, subscriptions) before this
runtime is consulted; user resolvers are the user's own configuration, never
something this workbench ships or describes.

It does not use shadow libraries, proxies, VPN automation, hidden browsers,
credential imports, or access-control workarounds. Institutional-browser
fallback is intentionally separate. A separate controlled Zotero MCP tool
consumes only the resulting private handoff; this runtime never holds a Zotero
credential or uploads bytes itself.

Use `npm ci && npm run build`. Runtime state and artifacts live in private
application-data directories; no PDFs or receipts are stored in this source
repository.
