import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type {
  ActivityEvent,
  CapturedVersionSummary,
  RuntimeSnapshot,
} from "@rewind/contracts";
import { ClockCounterClockwiseIcon, FileTextIcon } from "@phosphor-icons/react";
import { buildRibbon, startOfLocalDay, type RibbonBlock } from "./ribbon-model";
import { formatBytes } from "./ui";

const MINUTE = 60_000;
const lanes = [
  { lane: "apps", label: "Apps" },
  { lane: "files", label: "File saves" },
  { lane: "web", label: "Websites" },
] as const;
const clock = (time: number) =>
  new Date(time).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });

/** Versions saved during a moment: the same file for a save mark, else any file. */
function versionsFor(
  block: RibbonBlock,
  versions: readonly CapturedVersionSummary[],
): CapturedVersionSummary[] {
  return versions
    .filter((item) => {
      const at = Date.parse(item.version.capturedAt);
      return block.fileId
        ? item.version.fileId === block.fileId &&
            Math.abs(at - block.start) <= 2 * MINUTE
        : at >= block.start - MINUTE && at <= block.end + MINUTE;
    })
    .slice(0, 5);
}

/**
 * Dashboard ribbon of today's recorded activity. Read-only: it reads the
 * same timeline and version lists as Timeline and Files, and recovery opens
 * the existing reviewed flow in Files.
 */
export function TodayRibbon({
  runtime,
  onOpenVersion,
  onOpenTimeline,
}: {
  runtime: RuntimeSnapshot | null;
  onOpenVersion(id: string): void;
  onOpenTimeline(): void;
}) {
  const readable = Boolean(runtime?.secureStorage && window.rewind?.timeline);
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [versions, setVersions] = useState<CapturedVersionSummary[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [refresh, setRefresh] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const blockRefs = useRef(new Map<string, HTMLButtonElement>());
  const authority = `${runtime?.documentAuthority.generation ?? ""}:${runtime?.documentAuthority.revision ?? ""}`;
  const sessionKey = `${runtime?.session?.id ?? ""}:${runtime?.session?.status ?? ""}`;
  useEffect(() => {
    if (!readable) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.rewind.timeline.onChanged(() => {
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          setRefresh((value) => value + 1);
        }, 600);
    });
    const tick = setInterval(() => setNow(Date.now()), MINUTE);
    return () => {
      unsubscribe();
      clearTimeout(timer);
      clearInterval(tick);
    };
  }, [readable]);
  useEffect(() => {
    if (!readable) {
      setEvents([]);
      setVersions([]);
      return;
    }
    let mounted = true;
    const from = startOfLocalDay(Date.now());
    void (async () => {
      const collected: ActivityEvent[] = [];
      let before: ActivityEvent | undefined;
      // Up to 500 of today's newest events keeps the ribbon light.
      for (let page = 0; page < 5; page++) {
        const result = await window.rewind.timeline.query({
          limit: 100,
          from,
          includeFileBackups: true,
          ...(before
            ? { before: { occurredAt: before.occurredAt, id: before.id } }
            : {}),
        });
        if (!result.ok) break;
        collected.push(...result.value);
        before = result.value.at(-1);
        if (result.value.length < 100) break;
      }
      const saved = await window.rewind.versions.list({ limit: 100 });
      if (!mounted) return;
      setEvents(collected);
      setVersions(saved.ok ? saved.value : []);
      setNow(Date.now());
    })().catch(() => {
      // The ribbon is a convenience; Timeline and Files report their own errors.
    });
    return () => {
      mounted = false;
    };
  }, [readable, refresh, authority, sessionKey]);
  const ribbon = useMemo(() => buildRibbon(events, now), [events, now]);
  if (!readable) return null;
  const ordered = [...ribbon.blocks].sort((a, b) => a.start - b.start);
  const latest =
    [...ordered].reverse().find((block) => block.lane === "apps") ??
    ordered.at(-1);
  const selected =
    ribbon.blocks.find((block) => block.id === selectedId) ?? latest;
  const span = ribbon.to - ribbon.from;
  const place = (time: number) => `${((time - ribbon.from) / span) * 100}%`;
  const hours: number[] = [];
  const step = span > 10 * 3_600_000 ? 2 : 1;
  for (let time = ribbon.from; time <= ribbon.to; time += step * 3_600_000)
    hours.push(time);
  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (!selected || (event.key !== "ArrowLeft" && event.key !== "ArrowRight"))
      return;
    event.preventDefault();
    const index = ordered.findIndex((block) => block.id === selected.id);
    const next =
      ordered[event.key === "ArrowRight" ? index + 1 : index - 1] ?? selected;
    setSelectedId(next.id);
    blockRefs.current.get(next.id)?.focus();
  }
  const saved = selected ? versionsFor(selected, versions) : [];
  return (
    <section className="panel ribbon-panel" aria-labelledby="ribbon-heading">
      <header className="ribbon-header">
        <h2 id="ribbon-heading">Today</h2>
        <ul className="ribbon-legend" aria-label="Legend">
          {lanes.map(({ lane, label }) => (
            <li key={lane}>
              <span className={`swatch lane-${lane}`} aria-hidden="true" />
              {label}
            </li>
          ))}
        </ul>
        <button className="ghost" onClick={onOpenTimeline}>
          Open timeline
        </button>
      </header>
      {!ordered.length ? (
        <p className="ribbon-empty">
          <ClockCounterClockwiseIcon size={20} aria-hidden="true" />
          Nothing recorded today yet. Your day builds up here while a session is
          recording.
        </p>
      ) : (
        <>
          <div className="ribbon-scroll">
            <div
              className="ribbon"
              role="group"
              aria-label="Today's activity. Use the arrow keys to move between moments."
              onKeyDown={move}
            >
              <div className="ribbon-hours" aria-hidden="true">
                {hours.map((time) => (
                  <span key={time} style={{ left: place(time) }}>
                    {clock(time)}
                  </span>
                ))}
              </div>
              {lanes.map(({ lane, label }) => (
                <div key={lane} className={`ribbon-lane lane-${lane}`}>
                  <span className="sr-only">{label}</span>
                  {ribbon.blocks
                    .filter((block) => block.lane === lane)
                    .map((block) => {
                      const width = ((block.end - block.start) / span) * 100;
                      const active = block.id === selected?.id;
                      return (
                        <button
                          key={block.id}
                          ref={(element) => {
                            if (element)
                              blockRefs.current.set(block.id, element);
                            else blockRefs.current.delete(block.id);
                          }}
                          className={
                            active ? "ribbon-block active" : "ribbon-block"
                          }
                          style={{
                            left: place(block.start),
                            width: `${width}%`,
                          }}
                          tabIndex={active ? 0 : -1}
                          aria-pressed={active}
                          aria-label={`${block.source} at ${clock(block.start)}`}
                          title={block.title}
                          onClick={() => setSelectedId(block.id)}
                        >
                          {width > 7 ? block.label : ""}
                        </button>
                      );
                    })}
                </div>
              ))}
              {selected && (
                <span
                  className="ribbon-playhead"
                  style={{ left: place(selected.start) }}
                  aria-hidden="true"
                >
                  <span>{clock(selected.start)}</span>
                </span>
              )}
            </div>
          </div>
          {selected && (
            <div className="moment" aria-live="polite">
              <p className="moment-eyebrow">
                {clock(selected.start)}
                {selected.end - selected.start >= MINUTE &&
                  `–${clock(selected.end)}`}{" "}
                · {selected.source}
              </p>
              <h3>{selected.title}</h3>
              {selected.alsoSeen.length > 0 && (
                <p className="hint">
                  Also open: {selected.alsoSeen.join(" · ")}
                </p>
              )}
              {saved.length ? (
                <ul
                  className="moment-files"
                  aria-label="Versions saved in this moment"
                >
                  {saved.map((item) => {
                    const time = clock(Date.parse(item.version.capturedAt));
                    return (
                      <li key={item.version.id}>
                        <FileTextIcon size={20} aria-hidden="true" />
                        <span className="row-main">
                          <strong>{item.displayName}</strong>
                          <small>
                            Saved {time} ·{" "}
                            {formatBytes(item.version.byteLength)}
                          </small>
                        </span>
                        <button
                          aria-label={`Review and recover ${item.displayName} from ${time}`}
                          onClick={() => onOpenVersion(item.version.id)}
                        >
                          Review &amp; recover
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="hint">
                  No file versions were saved in this moment.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
