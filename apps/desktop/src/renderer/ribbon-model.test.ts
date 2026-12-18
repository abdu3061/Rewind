import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "@rewind/contracts";
import { FOREGROUND_CAP, buildRibbon } from "./ribbon-model";

const base = Date.parse("2026-12-18T09:00:00.000Z");
const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session = id(999);

function window(
  n: number,
  minutes: number,
  application: string,
  windowTitle: string,
): ActivityEvent {
  return {
    id: id(n),
    sessionId: session,
    occurredAt: at(minutes),
    source: "windows",
    type: "foreground",
    payload: { application, windowTitle },
  };
}

describe("buildRibbon", () => {
  it("merges consecutive windows of one app and keeps the titles seen", () => {
    const ribbon = buildRibbon(
      [
        window(2, 5, "Editor.exe", "Draft B"),
        window(1, 0, "Editor.exe", "Draft A"),
        window(3, 10, "Sheet.exe", "Budget"),
      ],
      base + 15 * 60_000,
    );
    const apps = ribbon.blocks.filter((block) => block.lane === "apps");
    expect(apps).toHaveLength(2);
    expect(apps[0]).toMatchObject({
      label: "Editor",
      title: "Draft B",
      alsoSeen: ["Draft A"],
      start: base,
      end: base + 10 * 60_000,
    });
    expect(apps[1]?.end).toBe(base + 15 * 60_000);
  });

  it("caps a window's time because idle and lock aren't detected", () => {
    const ribbon = buildRibbon(
      [
        window(1, 0, "Editor.exe", "Draft"),
        window(2, 90, "Editor.exe", "Draft"),
      ],
      base + 100 * 60_000,
    );
    const apps = ribbon.blocks.filter((block) => block.lane === "apps");
    expect(apps).toHaveLength(2);
    expect(apps[0]!.end - apps[0]!.start).toBe(FOREGROUND_CAP);
  });

  it("places file saves as marks with their file id", () => {
    const ribbon = buildRibbon(
      [
        {
          id: id(5),
          sessionId: session,
          occurredAt: at(30),
          source: "filesystem",
          type: "file-change",
          payload: {
            fileId: id(6),
            displayName: "plan.txt",
            change: "updated",
          },
        },
      ],
      base + 40 * 60_000,
    );
    expect(ribbon.blocks).toEqual([
      expect.objectContaining({
        lane: "files",
        start: base + 30 * 60_000,
        end: base + 30 * 60_000,
        title: "plan.txt",
        fileId: id(6),
      }),
    ]);
    expect(ribbon.to - ribbon.from).toBeGreaterThanOrEqual(4 * 3_600_000);
  });

  it("returns an empty ribbon ending at the next hour", () => {
    const ribbon = buildRibbon([], base + 30 * 60_000);
    expect(ribbon.blocks).toEqual([]);
    expect(ribbon.to).toBeGreaterThan(base + 30 * 60_000);
  });
});
