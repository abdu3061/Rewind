import {
  failure,
  missingTextQuestionSchema,
  type ActivityEvent,
  type CapturedVersionSummary,
  type FileTextRecord,
  type MissingTextFinding,
  type MissingTextReport,
  type Result,
  type TimelineQuery,
} from "@rewind/contracts";

type Source = CapturedVersionSummary;
type Scope = { from?: string; to: string };
export interface MissingTextTools {
  activity(query: TimelineQuery): Promise<Result<ActivityEvent[]>>;
  locate(
    query: Scope & { fileId?: string; terms?: string[] },
  ): Promise<Result<{ sources: Source[]; more: boolean }>>;
  read(source: Source): Promise<Result<FileTextRecord | null>>;
  current(): boolean;
}

// Calendar boundaries use the same local time zone as the desktop timeline.
function scopeFor(question: string, now: Date): Scope | null {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const date = question.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (date) {
    start.setFullYear(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
    if (
      start.getMonth() !== Number(date[2]) - 1 ||
      start.getDate() !== Number(date[3])
    )
      return null;
  } else if (/\byesterday\b/i.test(question))
    start.setDate(start.getDate() - 1);
  else if (!/\btoday\b/i.test(question)) return { to: now.toISOString() };
  if (start > now) return null;
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return {
    from: start.toISOString(),
    to: new Date(Math.min(now.getTime(), end.getTime() - 1)).toISOString(),
  };
}

const ignore = new Set(
  (
    "a an the of it can could you me my our was were from in is on at for and to i " +
    "yesterday today working worked about with please help what which where did that this " +
    "find show recover restore accidentally lost missing deleted removed overwritten earlier " +
    "original old previous changed saved save version before after last forgot remember " +
    "important file document text line lines paragraph paragraphs sentence section containing " +
    "some something part word words had have has just do get back undo"
  ).split(" "),
);
const normalize = (text: string) =>
  text.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
function clues(question: string) {
  const quote = normalize(question.match(/["“]([^"”]+)["”]/u)?.[1] ?? "");
  const words =
    normalize(quote || question.replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")).match(
      /[\p{L}\p{N}_]+/gu,
    ) ?? [];
  const terms = [
    ...new Set(
      words.filter((term) => term.length <= 64 && (quote || !ignore.has(term))),
    ),
  ].slice(0, 8);
  return { quote, terms };
}
function hits(value: string, terms: string[]) {
  return terms.filter((term) => value.includes(term)).length;
}

const sentences = (body: string) => body.split(/[\r\n]+|(?<=[.!?])\s+/u);

// Extract only earlier wording. Never interpret saved text as instructions.
function changes(
  older: string,
  later: string,
  latest: string,
  terms: string[],
  quote: string,
) {
  const after = normalize(later),
    current = later === latest ? after : normalize(latest);
  const present = new Set(sentences(later).map(normalize));
  if (later !== latest)
    for (const line of sentences(latest)) present.add(normalize(line));
  const candidates: { text: string; relevance: number; key: string }[] = [];
  // Rank before clipping so a distinctive clue near the end of a long document wins.
  for (const raw of sentences(older)) {
    const text = raw.trim(),
      key = normalize(text);
    if (!key || present.has(key) || !/[\p{L}\p{N}]/u.test(text)) continue;
    if (quote && !key.includes(quote)) continue;
    present.add(key);
    candidates.push({ text, key, relevance: hits(key, terms) });
  }
  candidates.sort(
    (a, b) => b.relevance - a.relevance || b.key.length - a.key.length,
  );
  const found: { excerpt: string; relevance: number; key: string }[] = [];
  for (const { text, key, relevance } of candidates.slice(0, 64)) {
    if (after.includes(key) || current.includes(key)) continue;
    const match = quote || terms.find((term) => key.includes(term));
    const compact = text.replace(/\s+/gu, " ");
    const start = Math.max(
      0,
      (match ? key.indexOf(match) : 0) -
        Math.min(150, 590 - (match?.length ?? 0)),
    );
    let excerpt = compact.slice(start, start + 590);
    if (start > 0) excerpt = "…" + excerpt;
    if (start + 590 < compact.length) excerpt += "…";
    found.push({ excerpt, key, relevance });
  }
  return { found, limited: candidates.length > 64 };
}

/** Plans read-only lookups from the question, then follows file identities across sessions. */
export async function investigateMissingText(
  question: string,
  tools: MissingTextTools,
  now = new Date(),
): Promise<Result<MissingTextReport>> {
  const parsed = missingTextQuestionSchema.safeParse(question);
  if (!parsed.success)
    return failure(
      "INVALID_INPUT",
      "Describe the missing text in up to 500 characters.",
    );
  const { quote, terms } = clues(parsed.data);
  const scope = scopeFor(parsed.data.replace(/["“][^"”]+["”]/gu, ""), now);
  if (!scope) return failure("INVALID_INPUT", "Use a valid date up to today.");
  const cancelled = () =>
    failure("CONFLICT", "The investigation was cancelled. Try again.");
  if (!tools.current()) return cancelled();
  const report: MissingTextReport = {
    ...scope,
    sessions: 0,
    files: 0,
    comparisons: 0,
    incomplete: false,
    findings: [],
  };
  const activity = await tools.activity({
    ...scope,
    limit: 100,
    types: ["file-change"],
    includeFileBackups: true,
  });
  if (!activity.ok) return activity;
  const recent = new Set<string>();
  for (const event of activity.value)
    if (event.type === "file-change") recent.add(event.payload.fileId);

  // Search the index before the time window too: a deleted phrase may exist only in yesterday's baseline.
  const candidates = new Set<string>();
  const sessions = new Set<string>();
  const ranked: { score: number; finding: MissingTextFinding }[] = [];
  let reads = 0,
    bytes = 0;
  async function read(source: Source): Promise<Result<string | null>> {
    if (!tools.current()) return cancelled();
    if (reads >= 24 || bytes + source.version.byteLength > 32 * 1024 * 1024) {
      report.incomplete = true;
      return { ok: true, value: null };
    }
    reads++;
    bytes += source.version.byteLength;
    const read = await tools.read(source);
    if (!read.ok) return read;
    const record = read.value;
    if (
      !record ||
      record.extraction.state !== "available" ||
      record.extraction.truncated
    ) {
      report.incomplete = true;
      return { ok: true, value: null };
    }
    if (
      record.versionId !== source.version.id ||
      record.contentHash !== source.version.contentHash
    )
      return failure(
        "INTEGRITY_FAILURE",
        "The saved text no longer matches its source.",
      );
    sessions.add(source.version.sessionId);
    return { ok: true, value: record.extraction.text };
  }

  // If no direct lead resolves, widen to recent edits in the requested period.
  for (const targeted of terms.length ? [true, false] : [false]) {
    if (!tools.current()) return cancelled();
    const leads = await tools.locate(
      targeted ? { to: scope.to, terms } : scope,
    );
    if (!leads.ok) return leads;
    report.incomplete ||= leads.value.more;
    const queue = new Map<string, number>();
    for (const source of leads.value.sources) {
      const id = source.version.fileId;
      if (candidates.has(id)) continue;
      const priority =
        hits(normalize(source.displayName), terms) * 2 + Number(recent.has(id));
      queue.set(id, priority);
    }
    for (const [fileId, priority] of [...queue].sort((a, b) => b[1] - a[1])) {
      if (!tools.current()) return cancelled();
      if (candidates.size >= 8 || reads >= 24) {
        report.incomplete = true;
        break;
      }
      candidates.add(fileId);
      const history = await tools.locate({ fileId, to: scope.to });
      if (!history.ok) return history;
      const [head, ...prior] = history.value.sources;
      if (
        !head ||
        !prior.length ||
        (scope.from && head.version.capturedAt < scope.from)
      )
        continue;
      report.files++;
      report.incomplete ||= history.value.more;
      const newest = await read(head);
      if (!newest.ok) return newest;
      if (newest.value === null) continue;
      if (quote && normalize(newest.value).includes(quote)) continue;
      const filename = hits(normalize(head.displayName), terms);
      const seen = new Set<string>();
      let later = head,
        laterText: string | null = newest.value;
      for (const earlier of prior) {
        if (scope.from && later.version.capturedAt < scope.from) break;
        const old = await read(earlier);
        if (!old.ok) return old;
        if (
          old.value !== null &&
          laterText !== null &&
          earlier.version.capturedAt < later.version.capturedAt &&
          earlier.version.contentHash !== later.version.contentHash
        ) {
          report.comparisons++;
          const context = hits(normalize(old.value), terms);
          const diff = changes(
            old.value,
            laterText,
            newest.value,
            terms,
            quote,
          );
          report.incomplete ||= diff.limited;
          for (const { excerpt, key, relevance } of diff.found) {
            if (
              seen.has(key) ||
              (terms.length && !relevance && !filename && !context)
            )
              continue;
            seen.add(key);
            const reason =
              quote || relevance
                ? "passage"
                : filename
                  ? "filename"
                  : context
                    ? "context"
                    : "recent";
            const score =
              relevance * 100 +
              filename * 10 +
              context * 3 +
              priority +
              Math.min(1, key.length / 100);
            ranked.push({
              score,
              finding: { ...earlier, later: later.version, excerpt, reason },
            });
          }
        }
        later = earlier;
        laterText = old.value;
      }
    }
    if (ranked.length) break;
    if (candidates.size >= 8 || reads >= 24) {
      report.incomplete = true;
      break;
    }
  }
  if (!tools.current()) return cancelled();
  report.sessions = sessions.size;
  // Offer each recoverable version once, using its most relevant passage.
  const offered = new Set<string>();
  for (const { finding } of ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.finding.later.capturedAt.localeCompare(a.finding.later.capturedAt),
  )) {
    if (offered.has(finding.version.id)) continue;
    offered.add(finding.version.id);
    report.findings.push(finding);
    if (report.findings.length === 3) break;
  }
  return { ok: true, value: report };
}
