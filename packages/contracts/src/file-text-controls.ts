import { z } from "zod";
import { idSchema, resultSchema, timestampSchema } from "./common";
import { capturedVersionSummarySchema } from "./file-controls";
import { fileVersionSchema } from "./files";
import { documentAuthoritySchema } from "./document-preview";
import {
  fileTextCountsSchema,
  fileTextIndexStateSchema,
  fileTextQuerySchema,
  fileTextSearchPageSchema,
} from "./file-text";

export const fileTextIndexRequestSchema = z.strictObject({
  confirmed: z.literal(true),
  retryFailures: z.boolean(),
});
export type FileTextIndexRequest = z.infer<typeof fileTextIndexRequestSchema>;
export const fileTextControlStateSchema = z.strictObject({
  authority: documentAuthoritySchema,
  counts: fileTextCountsSchema,
  indexing: fileTextIndexStateSchema,
  automaticPaused: z.boolean(),
});
export type FileTextControlState = z.infer<typeof fileTextControlStateSchema>;
export const fileTextSearchReceiptSchema = fileTextSearchPageSchema
  .extend({
    authority: documentAuthoritySchema,
  })
  .refine((value) => value.hasMore === Boolean(value.nextBefore));
export type FileTextSearchReceipt = z.infer<typeof fileTextSearchReceiptSchema>;
export const fileTextControlResponseSchema = resultSchema(
  fileTextControlStateSchema,
);
export const fileTextSearchResponseSchema = resultSchema(
  fileTextSearchReceiptSchema,
);

export const missingTextQuestionSchema = z.string().trim().min(1).max(500);
export const missingTextFindingSchema = capturedVersionSummarySchema
  .extend({
    later: fileVersionSchema,
    excerpt: z.string().min(1).max(600),
    reason: z.enum(["passage", "filename", "context", "recent"]),
  })
  .refine(
    ({ version, later }) =>
      version.fileId === later.fileId &&
      version.id !== later.id &&
      version.capturedAt < later.capturedAt &&
      version.contentHash !== later.contentHash,
  );
export type MissingTextFinding = z.infer<typeof missingTextFindingSchema>;
export const missingTextReportSchema = z.strictObject({
  from: timestampSchema.optional(),
  to: timestampSchema,
  sessions: z.number().int().min(0).max(24),
  files: z.number().int().min(0).max(8),
  comparisons: z.number().int().min(0).max(24),
  incomplete: z.boolean(),
  findings: z.array(missingTextFindingSchema).max(3),
});
export type MissingTextReport = z.infer<typeof missingTextReportSchema>;
export const missingTextReceiptSchema = missingTextReportSchema
  .extend({
    authority: documentAuthoritySchema,
  })
  .refine(
    (report) =>
      (!report.from || report.from <= report.to) &&
      report.findings.length <= report.comparisons &&
      report.findings.every(
        ({ later }) =>
          later.capturedAt <= report.to &&
          (!report.from || later.capturedAt >= report.from),
      ),
  );
export type MissingTextReceipt = z.infer<typeof missingTextReceiptSchema>;
export const missingTextResponseSchema = resultSchema(missingTextReceiptSchema);
export const fileTextCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("content.investigate"),
    question: missingTextQuestionSchema,
    fileId: idSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("content.state") }),
  z.strictObject({
    kind: z.literal("content.index"),
    value: fileTextIndexRequestSchema,
  }),
  z.strictObject({ kind: z.literal("content.stop") }),
  z.strictObject({ kind: z.literal("content.clear-search") }),
  z.strictObject({
    kind: z.literal("content.search"),
    query: fileTextQuerySchema,
  }),
]);
export type FileTextCommand = z.infer<typeof fileTextCommandSchema>;
