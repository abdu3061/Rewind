import { useState } from "react";
import type { RuntimeSnapshot } from "@rewind/contracts";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { RecentOverview } from "./home";
import { RecordingSetup } from "./recording-setup";
import { TodayRibbon } from "./ribbon";
import { SourcesPanel } from "./sources";
import type { SettingsTab } from "./settings";

export type SearchSeed = {
  text: string;
  mode: "history" | "missing";
  revision: number;
};
type Target = "Timeline" | "Files" | "Checkpoints" | "Settings";

/** The Dashboard: ask, see today, pick up recent work. */
export function Dashboard({
  runtime,
  needsSetup,
  onNavigate,
  onOpenVersion,
  onSearch,
}: {
  runtime: RuntimeSnapshot | null;
  needsSetup: boolean;
  onNavigate(page: Target, tab?: SettingsTab): void;
  onOpenVersion(id: string): void;
  onSearch(text: string, mode: SearchSeed["mode"]): void;
}) {
  const [text, setText] = useState("");
  const readable = Boolean(runtime?.secureStorage);
  return (
    <div className="stack">
      {needsSetup && <RecordingSetup runtime={runtime} />}
      <form
        className="ask-bar"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          onSearch(text.trim(), "history");
        }}
      >
        <label htmlFor="dashboard-ask" className="sr-only">
          Look through your history
        </label>
        <span className="search-field">
          <MagnifyingGlassIcon
            className="search-icon"
            size={20}
            aria-hidden="true"
          />
          <input
            id="dashboard-ask"
            type="search"
            maxLength={2000}
            disabled={!readable}
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="Find an app, page or the words inside a saved file…"
          />
        </span>
        <button type="submit" className="primary" disabled={!readable}>
          Find
        </button>
        <div className="ask-chips">
          <button
            type="button"
            className="chip-button"
            disabled={!readable}
            onClick={() => onSearch(text.trim(), "missing")}
          >
            Recover text I deleted
          </button>
          <button
            type="button"
            className="chip-button"
            onClick={() => onNavigate("Checkpoints")}
          >
            Bookmark this moment
          </button>
        </div>
      </form>
      <TodayRibbon
        runtime={runtime}
        onOpenVersion={onOpenVersion}
        onOpenTimeline={() => onNavigate("Timeline")}
      />
      <div className="overview-grid">
        <RecentOverview
          runtime={runtime}
          onNavigate={onNavigate}
          onOpenVersion={onOpenVersion}
        />
        <SourcesPanel
          runtime={runtime}
          onGo={(target, tab) => onNavigate(target, tab)}
          footer={!needsSetup && <RecordingSetup runtime={runtime} compact />}
        />
      </div>
      <p className="footnote">
        Closing this window keeps Rewind running in the notch. Quit from the
        tray menu.
      </p>
    </div>
  );
}
