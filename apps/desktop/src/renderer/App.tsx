import { useEffect, useRef, useState } from "react";
import type { SessionAction, SessionState } from "@rewind/contracts";
import { RecordedHistory, useRecordingRuntime } from "./recording";
import { SearchPage } from "./missing-text";

import { Files } from "./files";
import { Checkpoints } from "./checkpoints";
import { Dashboard, type SearchSeed } from "./dashboard";
import { Settings, type SettingsTab } from "./settings";
import {
  HouseIcon,
  ClockCounterClockwiseIcon,
  MagnifyingGlassIcon,
  FolderSimpleIcon,
  BookmarkSimpleIcon,
  SlidersHorizontalIcon,
  ShieldCheckIcon,
} from "@phosphor-icons/react";
import { Mascot } from "./Mascot";
import { usePresentation } from "./presentation";

const pages = [
  "Dashboard",
  "Timeline",
  "Search",
  "Files",
  "Checkpoints",
  "Settings",
] as const;
type Page = (typeof pages)[number];
const pageIcons = [
  HouseIcon,
  ClockCounterClockwiseIcon,
  MagnifyingGlassIcon,
  FolderSimpleIcon,
  BookmarkSimpleIcon,
  SlidersHorizontalIcon,
];

const collectionLabel = {
  off: "off",
  starting: "starting",
  active: "on",
  stopping: "stopping",
  unavailable: "unavailable",
} as const;

function formatClock(value: string): string {
  const date = new Date(value);
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(
    undefined,
    sameDay
      ? { timeStyle: "short" }
      : { dateStyle: "medium", timeStyle: "short" },
  ).format(date);
}
function todayLabel(): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date());
}

export function App() {
  const { runtime, runtimeError } = useRecordingRuntime();
  const [page, setPage] = useState<Page>("Dashboard");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("Recording");
  const [focusVersion, setFocusVersion] = useState<{
    id: string;
    revision: number;
  } | null>(null);
  const [searchSeed, setSearchSeed] = useState<SearchSeed | null>(null);
  const presentation = usePresentation();
  const lastNavigation = useRef(-1);
  useEffect(() => {
    const intent = presentation?.navigation;
    if (intent && intent.revision > lastNavigation.current) {
      lastNavigation.current = intent.revision;
      // The notch opens Settings to manage recording permissions.
      if (intent.page === "Settings") setSettingsTab("Recording");
      setSearchSeed(null);
      setPage(intent.page);
    }
  }, [presentation?.navigation]);
  const [state, setState] = useState<SessionState>({ session: null });
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState<Exclude<
    SessionAction,
    "get"
  > | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sessionEvents = useRef(0);
  useEffect(() => {
    let mounted = true;

    if (!window.rewind?.sessions) {
      setError("Could not reach the desktop session service.");
      setReady(false);
      return;
    }

    const unsubscribe = window.rewind.sessions.onChanged((next) => {
      if (mounted) {
        sessionEvents.current++;
        setState(next);
      }
    });

    const observedEvents = sessionEvents.current;
    void window.rewind.sessions
      .get()
      .then((result) => {
        if (!mounted) return;

        if (result.ok) {
          if (sessionEvents.current === observedEvents) setState(result.value);
        } else {
          setError(result.error.message);
        }

        setReady(result.ok);
      })
      .catch(() => {
        if (mounted) {
          setError("Could not reach the desktop session service.");
          setReady(false);
        }
      });

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  async function run(action: Exclude<SessionAction, "get">): Promise<void> {
    if (busy || !ready) return;

    setBusy(true);
    setPendingAction(action);
    setError(null);
    const observedEvents = sessionEvents.current;

    try {
      const result = await window.rewind.sessions[action]();

      if (result.ok) {
        if (sessionEvents.current === observedEvents) setState(result.value);
      } else {
        setError(result.error.message);
      }
    } catch {
      setError("Could not reach the desktop session service.");
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  }
  async function retryConnection(): Promise<void> {
    setReady(false);
    setError(null);
    const observedEvents = sessionEvents.current;

    try {
      if (window.rewind?.runtime) {
        const retried = await window.rewind.runtime.retry();
        if (!retried.ok) {
          setError(retried.error.message);
          return;
        }
      }
      const result = await window.rewind.sessions.get();

      if (result.ok) {
        if (sessionEvents.current === observedEvents) setState(result.value);
        setReady(true);
      } else {
        setError(result.error.message);
      }
    } catch {
      setError("Could not reach the desktop session service.");
    }
  }
  const session = state.session;
  const status = session?.status ?? "not started";
  const canStart = !session || session.status === "ended";
  const serviceReady =
    ready && (!window.rewind?.runtime || runtime?.service === "ready");
  const collection = runtime?.collection ?? "off";
  // Setup leads the page until automatic recording is on and healthy.
  const needsSetup =
    !runtime?.automaticRecording ||
    !runtime.preferences.collectionConsent ||
    !runtime.filePermission;

  function navigate(target: Page, tab?: SettingsTab): void {
    if (tab) setSettingsTab(tab);
    setSearchSeed(null);
    setPage(target);
  }
  function openVersion(id: string): void {
    setFocusVersion((current) => ({
      id,
      revision: (current?.revision ?? 0) + 1,
    }));
    navigate("Files");
  }
  const sessionNote = !session
    ? "Not recording"
    : session.status === "active"
      ? `Since ${formatClock(session.startedAt)}`
      : session.status === "paused"
        ? "Nothing is recorded"
        : `Ended ${formatClock(session.endedAt ?? session.startedAt)}`;

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <aside className="sidebar">
        <div className="brand" title="Rewind · A little less lost.">
          <Mascot className="brand-mark" />
          <span className="sr-only">Rewind</span>
        </div>

        <nav aria-label="Main navigation">
          {pages.map((item, i) => {
            const Icon = pageIcons[i] ?? HouseIcon;
            return (
              <button
                key={item}
                className={page === item ? "nav-item selected" : "nav-item"}
                aria-current={page === item ? "page" : undefined}
                onClick={() => navigate(item)}
              >
                <Icon
                  size={22}
                  weight={page === item ? "duotone" : "regular"}
                  aria-hidden="true"
                />
                <span>{item}</span>
              </button>
            );
          })}
        </nav>

        <div className={`sidebar-status collection-${collection}`}>
          <span className="status-dot" aria-hidden="true" />
          <span data-testid="collection-status" role="status">
            Recording {collectionLabel[collection]}
          </span>
          {runtime?.assistant.permission && <small>Cloud AI on</small>}
        </div>

        <div className="build-label" title="Encrypted on this PC · v0.1 beta">
          <ShieldCheckIcon size={16} aria-hidden="true" />
          <span className="sr-only">Encrypted on this PC ·</span> v0.1
        </div>
      </aside>

      <main id="main-content" tabIndex={-1}>
        <header className="topbar">
          <div className="topbar-title">
            <p>{todayLabel()}</p>
            <h1>{page}</h1>
          </div>
          {runtime?.synthetic && (
            <span className="badge">Synthetic verification mode</span>
          )}
          <div
            className={`session-pill session-${session?.status ?? "none"}`}
            role="group"
            aria-label="Session controls"
          >
            <span className="session-dot" aria-hidden="true" />
            <span className="session-text">
              <span
                className="session-status"
                data-testid="session-status"
                role="status"
              >
                {ready ? status : error ? "connection error" : "loading"}
              </span>
              <small>{sessionNote}</small>
            </span>
            {canStart ? (
              <button
                className="primary"
                onClick={() => void run("start")}
                disabled={!serviceReady || busy}
                aria-busy={pendingAction === "start"}
              >
                {pendingAction === "start" ? "Starting..." : "Start session"}
              </button>
            ) : (
              <>
                {status === "paused" ? (
                  <button
                    className="primary"
                    onClick={() => void run("resume")}
                    disabled={!serviceReady || busy}
                    aria-busy={pendingAction === "resume"}
                  >
                    {pendingAction === "resume" ? "Resuming..." : "Resume"}
                  </button>
                ) : (
                  <button
                    onClick={() => void run("pause")}
                    disabled={!ready || busy}
                    aria-busy={pendingAction === "pause"}
                  >
                    {pendingAction === "pause" ? "Pausing..." : "Pause"}
                  </button>
                )}
                <button
                  className="ghost danger-text"
                  onClick={() => void run("end")}
                  disabled={!ready || busy}
                  aria-busy={pendingAction === "end"}
                >
                  {pendingAction === "end" ? "Ending..." : "End session"}
                </button>
              </>
            )}
          </div>
        </header>

        {(!runtime ||
          runtime.service === "starting" ||
          !runtime.secureStorage) && (
          <div className="notice secure-summary">
            <ShieldCheckIcon size={19} aria-hidden="true" />
            <strong>
              {!runtime || runtime.service === "starting"
                ? "Connecting to secure history…"
                : "Secure storage unavailable"}
            </strong>
          </div>
        )}

        {(runtimeError || runtime?.error) && (
          <div className="error" role="alert">
            <p>{runtimeError ?? runtime?.error?.message}</p>
            <button onClick={() => void retryConnection()}>
              Reconnect recording service
            </button>
          </div>
        )}

        {error && (
          <div className="error" role="alert">
            <p>{error}</p>

            {!ready && (
              <button type="button" onClick={() => void retryConnection()}>
                Retry connection
              </button>
            )}
          </div>
        )}

        {page === "Dashboard" && (
          <Dashboard
            runtime={runtime}
            needsSetup={needsSetup}
            onNavigate={navigate}
            onOpenVersion={openVersion}
            onSearch={(text, mode) => {
              setSearchSeed((current) => ({
                text,
                mode,
                revision: (current?.revision ?? 0) + 1,
              }));
              setPage("Search");
            }}
          />
        )}

        {page === "Timeline" && <RecordedHistory runtime={runtime} />}

        {page === "Search" && (
          <SearchPage
            key={searchSeed?.revision ?? 0}
            runtime={runtime}
            seed={searchSeed}
          />
        )}
        {page === "Files" && (
          <Files runtime={runtime} focusVersion={focusVersion} />
        )}

        {page === "Checkpoints" && <Checkpoints runtime={runtime} />}

        {page === "Settings" && (
          <Settings
            runtime={runtime}
            tab={settingsTab}
            onTab={setSettingsTab}
          />
        )}
      </main>
    </div>
  );
}
