import { z } from 'zod';

export const writingModeSchema = z.enum(['proposal_background', 'manuscript_introduction']);
export type WritingMode = z.infer<typeof writingModeSchema>;

const commonMoves = ['field_context', 'mechanism', 'knowledge_gap'] as const;
export const requiredMoves = {
  proposal_background: [...commonMoves, 'rationale_hypothesis'],
  manuscript_introduction: [...commonMoves, 'study_aim'],
} as const;

export const ABSTRACT_ONLY_LABEL = '仅有摘要';
