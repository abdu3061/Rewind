import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  failure,
  missingTextReceiptSchema,
  type CapturedVersionSummary,
  type FileTextRecord,
} from "@rewind/contracts";
import { investigateMissingText, type MissingTextTools } from "./missing-text";

const now = new Date(2026, 11, 17, 12);
const at = (day: number, hour: number) =>
  new Date(2026, 11, day, hour).toISOString();
function fixture() {
  const entries: CapturedVersionSummary[] = [];
  const records = new Map<string, FileTextRecord>();
  const add = (
    text: string,
    at: string,
    fileId = randomUUID(),
    truncated = false,
  ) => {
    const hash = createHash("sha256").update(text).digest("hex");
    const version = {
      fileId,
      sessionId: randomUUID(),
      id: randomUUID(),
      contentHash: hash,
      byteLength: Buffer.byteLength(text),
      mediaType: "text/plain",
      capturedAt: at,
    };
    entries.unshift({
      version,
      displayName: "Plan.txt",
      sourceLabel: "C:\\Synthetic\\Plan.txt",
    });
    records.set(version.id, {
      versionId: version.id,
      revision: 1,
      contentHash: hash,
      textHash: hash,
      indexedAt: at,
      extraction: {
        state: "available",
        format: "utf8",
        truncated,
        pagesRead: null,
        totalPages: null,
        text,
      },
    });
    return version;
  };
  const tools: MissingTextTools = {
    current: () => true,
    activity: async () => ({ ok: true, value: [] }),
    locate: async (query) => ({
      ok: true,
      value: {
        more: false,
        sources: entries.filter(
          ({ version }) =>
            version.capturedAt <= query.to &&
            (!query.from || version.capturedAt >= query.from) &&
            (!query.fileId || version.fileId === query.fileId),
        ),
      },
    }),
    read: async (source) => ({
      ok: true,
      value: records.get(source.version.id) ?? null,
    }),
  };
  const ask = async (question: string) => {
    const result = await investigateMissingText(question, tools, now);
    if (!result.ok) throw new Error(result.error.message);
    return missingTextReceiptSchema.parse({
      ...result.value,
      authority: { generation: randomUUID(), revision: 1 },
    });
  };
  return { tools, add, ask, records };
}
it("follows the change date across local midnight and sessions without comparing unrelated files of the same name", async () => {
  const f = fixture();
  const base = f.add("Graduation project\nMeet in room B204.", at(15, 23));
  f.add("Unrelated B204", at(15, 23));
  const edited = f.add("Graduation project", at(16, 0), base.fileId);
  f.add("Graduation project\nMeet in room B204.", at(17, 1), base.fileId);
  const yesterday = await f.ask(
    "Yesterday I was working on my graduation project and I accidentally deleted an important paragraph. Can you find it?",
  );
  expect(yesterday).toMatchObject({
    from: at(16, 0),
    sessions: 2,
    comparisons: 1,
    findings: [
      {
        version: base,
        later: edited,
        excerpt: "Meet in room B204.",
        reason: "context",
      },
    ],
  });
  expect((await f.ask("2026-12-16 find B204")).findings[0]?.version).toEqual(
    base,
  );
  expect((await f.ask('Find "room B204"')).findings).toHaveLength(0);
  expect((await f.ask("What did I delete today?")).findings).toHaveLength(0);
});
it("chooses the most relevant changed sentence and does not report moved lines", async () => {
  const f = fixture();
  const base = f.add(
    "Keep this\nUnrelated sentence. Bring the projectors. Remember the cable.\nKeep that",
    at(16, 10),
  );
  f.add(
    "Keep that\nUnrelated sentence. Remember the cable.\nKeep this",
    at(16, 11),
    base.fileId,
  );
  expect((await f.ask("Find the missing projectors")).findings).toMatchObject([
    { excerpt: "Bring the projectors." },
  ]);
  expect((await f.ask('Find "Keep this"')).findings).toHaveLength(0);
  expect((await f.ask('Find "made up sentence"')).findings).toHaveLength(0);
});
it("widens a failed targeted lookup but never treats a missing or truncated index as a deletion", async () => {
  const f = fixture();
  const base = f.add("Important chapter", at(16, 9));
  const next = f.add("New", at(16, 10), base.fileId, true);
  const locate = f.tools.locate;
  const calls = vi.fn<MissingTextTools["locate"]>((query) =>
    query.terms
      ? Promise.resolve({ ok: true, value: { sources: [], more: false } })
      : locate(query),
  );
  f.tools.locate = calls;
  expect(await f.ask("recover chapter")).toMatchObject({
    incomplete: true,
    findings: [],
  });
  expect(calls.mock.calls[0]![0].terms).toContain("chapter");
  expect(calls.mock.calls[1]![0].terms).toBeUndefined();
  f.records.delete(next.id);
  expect(await f.ask("lost text")).toMatchObject({
    incomplete: true,
    findings: [],
  });
});
it("rejects invalid dates, tampered text records and cancelled access", async () => {
  const f = fixture();
  const before = f.add("Old", at(16, 1));
  f.add("New", at(16, 2), before.fileId);
  f.records.get(before.id)!.contentHash = "0".repeat(64);
  expect(
    await investigateMissingText("2026-02-31", f.tools, now),
  ).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
  expect(await investigateMissingText("find old", f.tools, now)).toMatchObject({
    ok: false,
    error: { code: "INTEGRITY_FAILURE" },
  });
  f.tools.read = async () => failure("INTEGRITY_FAILURE", "Source invalid.");
  expect(await investigateMissingText("find old", f.tools, now)).toMatchObject({
    ok: false,
    error: { code: "INTEGRITY_FAILURE" },
  });
  f.tools.current = () => false;
  expect(await investigateMissingText("find old", f.tools, now)).toMatchObject({
    ok: false,
    error: { code: "CONFLICT" },
  });
});
it("prioritizes a remembered phrase beyond the first 64 changed sentences", async () => {
  const f = fixture();
  const file = f.add(
    [
      ...Array.from({ length: 100 }, (_, n) => "Old line " + n),
      "Project code B204",
    ].join("\n"),
    at(16, 1),
  );
  f.add("Revised", at(16, 2), file.fileId);
  expect(await f.ask("What happened to B204?")).toMatchObject({
    incomplete: true,
    findings: [{ excerpt: "Project code B204" }],
  });
});
it("stops after eight files and returns at most three distinct versions", async () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) {
    const file = f.add("Old line\nAnother missing line", at(16, 1));
    f.add("New", at(16, 2), file.fileId);
  }
  const result = await f.ask("find missing paragraph");
  expect(result).toMatchObject({ files: 8, comparisons: 8, incomplete: true });
  expect(new Set(result.findings.map((item) => item.version.id)).size).toBe(3);
});
