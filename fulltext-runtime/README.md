# Literature Fulltext MCP

This independent runtime tries legal open-access sources first. It checks Europe
PMC, Unpaywall when configured, arXiv, bioRxiv/medRxiv, and caller-supplied OA
URLs. The optional institutional route uses a resolver template supplied by your
institution and the current workstation’s network entitlement. Both paths
verify the main article against the exact Zotero parent DOI and title before
creating a private hashed handoff. A PMID is a resolver hint.

Every outbound HTTP hop uses a checked public address and counts against the
actual host’s limit and the shared request budget. A host that returns HTTP
403 or 429 enters cooldown. Job state, receipts and handoffs contain compact
outcomes and source metadata. The runtime stages verified PDFs for the Zotero
apply tool.

## Institutional configuration

Set these optional environment variables for the **Fulltext** process, or fill
the matching fields in the standalone Fulltext Desktop extension settings.
See the [installation guide](../INSTALL.md#configure-institutional-fulltext).

| Environment variable | Purpose |
| --- | --- |
| `LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_URL_TEMPLATE` | Institution-provided HTTP(S) resolver template with a fixed origin. |
| `LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_NAME` | Short label shown in capabilities. Defaults to `institutional`. |
| `LITERATURE_FULLTEXT_INSTITUTIONAL_LOGIN_URL` | Gateway page opened in the system browser. Defaults to the template’s origin when a template is configured. |

Placeholder names are case sensitive. Use `{doi}` or `{pmid}` for the raw
identifier, and `{doi_encoded}` or `{pmid_encoded}` for a query value.
`{url}` is the DOI URL (or PubMed URL when only a PMID is provided).
Use `{url_encoded}` when the URL is a parameter of another URL.
`{openurl_query}` builds an OpenURL query with encoded values and repeatable
`rft_id` parameters for DOI and optional PMID. A record missing a placeholder’s
required identifier skips the template. The server requires HTTP(S) URLs
without embedded credentials. HTTP retrieval checks every hop and rejects
private network addresses.

An OpenURL template can use `https://example.edu/openurl?{openurl_query}`.
A gateway that accepts a nested article URL can use
`https://example.edu/login?url={url_encoded}`.

Start with `oa_only`. Both `oa_then_institutional` and
`oa_then_current_entitlement` try the institutional resolver after OA is
exhausted. If you need to visit the gateway, call `fulltext_session_open`.
The system browser handles sign-in independently, and its cookies stay in the
browser. For cookie-only access, download there or use Zotero’s **Find Available
PDF (Workbench)**. If campus network or VPN access may have changed, submit
only the unverified records with a new 64-hex `request_id`. Reusing an ID
returns its existing job.

Use `npm ci && npm run build` to build from source. MCP hosts supply the
environment when they launch the server. Job state and files live in private
application-data directories.
