import { z } from 'zod';
import { createPluginChannel, type PluginAckItem } from '../features/plugin-channel/index.js';
import type { ToolContext, ToolDefinition, ToolHandlerResult } from '../registry/registry.js';
import { ok } from '../registry/registry.js';

/** Find Available PDF is Zotero's own resolver stack (user-configured
 * `findPDFs.resolvers`, institutional proxy, subscriptions) running inside
 * Zotero Desktop through the plugin jobs channel; this tool never touches a
 * credential or a network itself. */
const FIND_PDF_ACK_TIMEOUT_MS = 600000;
const unavailableMessage = 'Desktop plugin unavailable: open Zotero with Literature Metrics enabled and the same dataDir.';

function err(text: string): ToolHandlerResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function summarize(items: Array<{ status: string }>): string {
  const count = (status: string) => items.filter((item) => item.status === status).length;
  return `${count('found')} found, ${count('not_found')} not found, ${count('skipped')} skipped (already has a file or not eligible), ${count('failed')} failed`;
}

/** PDFs land in Zotero storage. Expose the path when present; never omit silently. */
function normalizeFindPdfItem(item: PluginAckItem): PluginAckItem {
  if (item.status !== 'found') return item;
  if (typeof item.storage_path === 'string' && item.storage_path.length > 0) {
    return { ...item, path_applied: true };
  }
  return {
    ...item,
    path_applied: false,
    path_skipped_reason: item.path_skipped_reason ?? 'addon-path-unavailable',
  };
}

const findAvailablePdf: ToolDefinition = {
  name: 'zotero_find_available_pdf',
  title: 'Attach available PDFs through Zotero Desktop',
  description:
    'Runs Zotero Desktop\'s own Find Available PDF (Zotero.Attachments.addAvailableFile, the user\'s findPDFs.resolvers, institutional proxy, and subscriptions) on selected parent item keys through the plugin jobs channel. It never holds a credential and never fetches anything itself. Successful PDFs are stored in Zotero\'s storage directory (not a user output folder); when the add-on can resolve it, each found item includes storage_path, otherwise path_applied is false with path_skipped_reason. Zotero shows one confirmation dialog before any lookup. If the desktop add-on or Zotero is not running the tool returns status "skipped" instead of failing, so the caller can continue with the legal-OA fulltext_fetch_submit path. Per-item results report found (with the new attachment key), not_found, skipped (item already has a file attachment or is not eligible), or failed. This is the first choice for user-configured sources; legal open-access retrieval is the separate Fulltext MCP.',
  inputSchema: {
    item_keys: z.array(z.string().regex(/^[A-Z0-9]{8}$/)).min(1).max(50)
      .describe('Exact Zotero parent item keys, as returned by zotero_search_items or an import receipt.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args, ctx: ToolContext) => {
    const channel = createPluginChannel(ctx.config.dataDir);
    let job;
    try {
      // A pending job for exactly these keys is reused instead of stacked,
      // the same retry discipline as the dedupe native-merge apply.
      job = (await channel.findFindPdfJob({ item_keys: args.item_keys }))
        ?? (await channel.createFindPdfJob({ item_keys: args.item_keys }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes(unavailableMessage) || /directory missing/i.test(message)) {
        // A missing add-on is a clean skip, not a failure: the caller keeps
        // going with the legal-OA Fulltext MCP path.
        return ok(
          { status: 'skipped', reason: 'desktop-plugin-unavailable', item_keys: args.item_keys, found: 0 },
          'Zotero Desktop with the Literature Metrics add-on is not running, so Find Available PDF was skipped cleanly. Continue with fulltext_fetch_submit for legal open-access retrieval.',
        );
      }
      return err(message);
    }
    let ack;
    try {
      ack = await channel.waitForFindPdfAck(job, FIND_PDF_ACK_TIMEOUT_MS);
    } catch (error) {
      return err(
        `${error instanceof Error ? error.message : String(error)} The find-pdf job stays pending: answer the Zotero confirmation dialog, then re-run this tool with the same keys to pick up the receipt.`,
      );
    }
    const items = (ack.items ?? []).map(normalizeFindPdfItem);
    if (ack.status === 'rejected') {
      return ok(
        { status: 'rejected', error: ack.error, job_id: job.job_id, found: 0 },
        `Find Available PDF was declined in Zotero${ack.error ? `: ${ack.error}` : ''}. No items were changed; continue with the legal-OA Fulltext MCP path if you still need full texts.`,
      );
    }
    if (ack.status === 'failed') {
      return {
        content: [{ type: 'text', text: `Find Available PDF failed: ${ack.error ?? 'per-item failures'} — ${summarize(items)}. The per-item results are in the structured output.` }],
        structuredContent: { status: 'failed', error: ack.error, job_id: job.job_id, items },
        isError: true,
      };
    }
    return ok(
      { status: 'completed', job_id: job.job_id, items, ...countByStatus(items) },
      `Find Available PDF completed: ${summarize(items)}. Attached PDFs land in Zotero storage (see storage_path when path_applied is true). Items reported not_found, skipped, or failed can be submitted to the legal-OA Fulltext MCP (fulltext_fetch_submit) next.`,
    );
  },
};

function countByStatus(items: Array<{ status: string }>): Record<string, number> {
  const counts: Record<string, number> = { found: 0, not_found: 0, skipped: 0, failed: 0 };
  for (const item of items) {
    const current = counts[item.status];
    if (current !== undefined) counts[item.status] = current + 1;
  }
  return counts;
}

export default findAvailablePdf;
