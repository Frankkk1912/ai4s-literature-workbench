import type { ToolDefinition } from '../registry/registry.js';
import whoami from './whoami.js';
import searchItems from './search-items.js';
import lookupIdentifiers from './lookup-identifiers.js';
import getItem from './get-item.js';
import schemaTool from './schema.js';
import createItems from './create-items.js';
import updateItem from './update-item.js';
import trashItems from './trash-items.js';
import deleteItems from './delete-items.js';
import manageCollections from './manage-collections.js';
import manageTags from './manage-tags.js';
import savedSearches from './saved-searches.js';
import onboardingPairing from './onboarding-pairing.js';
import setupStatus from './setup-status.js';
import openSetup from './open-setup.js';
import installSearchHelper from './install-search-helper.js';
import groups from './groups.js';
import exportTool from './export.js';
import fulltext from './fulltext.js';
import getFulltext from './get-fulltext.js';
import fulltextContext from './fulltext-context.js';
import applyFulltextHandoff from './apply-fulltext-handoff.js';
import findAvailablePdf from './find-available-pdf.js';
import sync from './sync.js';
import attachment from './attachment.js';
import importTool from './import.js';
import styles from './styles.js';
import formatBibliography from './format-bibliography.js';
import bibliography from './bibliography.js';
import indexTool from './index-tool.js';
import semanticSearch from './semantic-search.js';
import scholar from './scholar.js';
import searchTools from './search-tools.js';
import listTags from './list-tags.js';
import listCollections from './list-collections.js';
import tagAudit from './tag-audit.js';
import findDuplicates from './find-duplicates.js';
import applyDedupePlan from './apply-dedupe-plan.js';
import applyImportPlan from './apply-import-plan.js';
import applyMetricsPlan from './apply-metrics-plan.js';
import backfillMetrics from './backfill-metrics.js';
import applyCitationPlan from './apply-citation-plan.js';
import semanticTagContext from './semantic-tag-context.js';
import applySemanticTags from './apply-semantic-tags.js';
import cleanupAutoTags from './cleanup-auto-tags.js';
import semanticTagVocabulary from './semantic-tag-vocabulary.js';
import tagManager from './tag-manager.js';
import syncLiteratureProject from './sync-literature-project.js';
import aiSummaryContext from './ai-summary-context.js';
import applyAiSummaries from './apply-ai-summaries.js';
import reviewProjectInit from './review-project-init.js';
import reviewCorpusBuild from './review-corpus-build.js';
import reviewPassages from './review-passages.js';
import {
  reviewEvidenceAdd, reviewEvidenceList, reviewEvidenceRemove, reviewEvidenceUpdate,
} from './review-evidence.js';
import { reviewExport, reviewVerifyDraft } from './review-draft.js';
import { reviewOutlineCheck } from './review-outline-check.js';
import { zoteroApplyReviewNotes } from './apply-review-notes.js';
import { zoteroApplyArtifactNote } from './apply-artifact-note.js';
import { closeReadingTools } from './close-reading.js';

export const tools: ToolDefinition[] = [
  // First-run setup
  setupStatus,
  openSetup,
  installSearchHelper,
  // Read
  whoami,
  searchItems,
  lookupIdentifiers,
  getItem,
  schemaTool,
  // Write (M3)
  createItems,
  updateItem,
  trashItems,
  deleteItems,
  manageCollections,
  manageTags,
  savedSearches,
  onboardingPairing,
  // Files / sync / groups / export (M4)
  groups,
  exportTool,
  fulltext,
  getFulltext,
  fulltextContext,
  findAvailablePdf,
  sync,
  attachment,
  // Citation pipeline (M5)
  importTool,
  styles,
  formatBibliography,
  bibliography,
  // Hybrid semantic search (M6)
  indexTool,
  semanticSearch,
  // Scholarly-context graph (M7)
  scholar,
  // Code-execution / discovery (M8)
  searchTools,
  // Read-only views split out of mutating tools (M12 W0)
  listTags,
  listCollections,
  tagAudit,
  findDuplicates,
  applyDedupePlan,
  applyImportPlan,
  applyMetricsPlan,
  backfillMetrics,
  applyFulltextHandoff,
  applyCitationPlan,
  semanticTagContext,
  applySemanticTags,
  cleanupAutoTags,
  semanticTagVocabulary,
  tagManager,
  syncLiteratureProject,
  aiSummaryContext,
  applyAiSummaries,
  reviewProjectInit,
  reviewCorpusBuild,
  reviewPassages,
  reviewEvidenceAdd,
  reviewEvidenceList,
  reviewEvidenceUpdate,
  reviewEvidenceRemove,
  reviewOutlineCheck,
  reviewVerifyDraft,
  reviewExport,
  zoteroApplyReviewNotes,
  zoteroApplyArtifactNote,
  ...closeReadingTools,
];
