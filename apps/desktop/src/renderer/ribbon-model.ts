import type { ActivityEvent } from "@rewind/contracts";

export type RibbonLane = "apps" | "files" | "web";
export interface RibbonBlock {
  id: string;
  lane: RibbonLane;
  start: number;
  end: number;
  /** Short label drawn inside wide blocks. */
  label: string;
  /** The window, page or file title. */
  title: string;
  /** The app, browser or kind of save. */
  source: string;
  /** Other window titles seen while one app stayed in front. */
  alsoSeen: string[];
  fileId?: string;
}
export interface Ribbon {
  blocks: RibbonBlock[];
  /** Axis bounds, on whole hours. */
  from: number;
  to: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Idle and screen lock aren't detected, so a window counts for at most this long. */
export const FOREGROUND_CAP = 20 * MINUTE;
const BROWSER_CAP = 10 * MINUTE;
/** Local whole hours, so the axis lines up in every time zone. */
function floorHour(time: number): number {
  const date = new Date(time);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}
function ceilHour(time: number): number {
  const floor = floorHour(time);
  return floor === time ? time : floor + HOUR;
}

/**
 * Turns today's recorded events into ribbon blocks. Pure: the caller passes
 * events in any order and the current time. Consecutive windows of one app
 * merge into a single block unless a capped gap separates them.
 */
export function buildRibbon(
  events: readonly ActivityEvent[],
  now: number,
): Ribbon {
  const sorted = [...events].sort(
    (a, b) =>
      Date.parse(a.occurredAt) - Date.parse(b.occurredAt) ||
      a.id.localeCompare(b.id),
  );
  const blocks: RibbonBlock[] = [];
  const foreground = sorted.filter(
    (event): event is Extract<ActivityEvent, { type: "foreground" }> =>
      event.type === "foreground",
  );
  let current: RibbonBlock | null = null;
  foreground.forEach((event, index) => {
    const start = Date.parse(event.occurredAt);
    const next = foreground[index + 1];
    const end = Math.min(
      next ? Date.parse(next.occurredAt) : now,
      start + FOREGROUND_CAP,
      now,
    );
    const title = event.payload.windowTitle || "Untitled window";
    if (
      current &&
      current.source === event.payload.application &&
      current.end >= start
    ) {
      current.end = Math.max(current.end, end);
      if (current.title !== title) {
        current.alsoSeen = [
          current.title,
          ...current.alsoSeen.filter((item) => item !== title),
        ].slice(0, 3);
        current.title = title;
      }
      return;
    }
    current = {
      id: event.id,
      lane: "apps",
      start,
      end: Math.max(end, start),
      label: event.payload.application.replace(/\.exe$/i, ""),
      title,
      source: event.payload.application,
      alsoSeen: [],
    };
    blocks.push(current);
  });
  const visits = sorted.filter(
    (event): event is Extract<ActivityEvent, { type: "browser-visit" }> =>
      event.type === "browser-visit",
  );
  visits.forEach((event, index) => {
    const start = Date.parse(event.payload.visitedAt);
    const next = visits[index + 1];
    const ended = event.payload.endedAt
      ? Date.parse(event.payload.endedAt)
      : null;
    const end =
      ended ??
      Math.min(
        next ? Date.parse(next.payload.visitedAt) : now,
        start + BROWSER_CAP,
        now,
      );
    blocks.push({
      id: event.id,
      lane: "web",
      start,
      end: Math.max(end, start),
      label: "",
      title: event.payload.title || "Untitled page",
      source: event.payload.browser === "edge" ? "Edge" : "Chrome",
      alsoSeen: [],
    });
  });
  for (const event of sorted) {
    if (event.type !== "file-change") continue;
    const at = Date.parse(event.occurredAt);
    blocks.push({
      id: event.id,
      lane: "files",
      start: at,
      end: at,
      label: "",
      title: event.payload.displayName ?? "Protected file",
      source: event.payload.change === "captured" ? "Backup saved" : "Saved",
      alsoSeen: [],
      fileId: event.payload.fileId,
    });
  }
  if (!blocks.length) {
    const to = ceilHour(now);
    return { blocks, from: to - 4 * HOUR, to };
  }
  const first = Math.min(...blocks.map((block) => block.start));
  const last = Math.max(now, ...blocks.map((block) => block.end));
  const from = floorHour(first);
  const to = Math.max(ceilHour(last), from + 4 * HOUR);
  return { blocks, from, to };
}

/** Start of the local day containing `now`, as an ISO timestamp. */
export function startOfLocalDay(now: number): string {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.toISOString();
}
