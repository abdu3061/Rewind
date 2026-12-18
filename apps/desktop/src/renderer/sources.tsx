import { useState, type ReactNode } from "react";
import type { RuntimeSnapshot } from "@rewind/contracts";
import {
  AppWindowIcon,
  FolderSimpleIcon,
  GlobeIcon,
  ShieldCheckIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import type { SettingsTab } from "./settings";

type Go = (page: "Files" | "Settings", tab?: SettingsTab) => void;

/**
 * One place to see every recording source and its permission. Presentation
 * only: each action calls the same engine command as before (ADR 0043).
 */
export function SourcesPanel({
  runtime,
  onGo,
  footer,
}: {
  runtime: RuntimeSnapshot | null;
  onGo: Go;
  footer?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = runtime?.service === "ready";
  const automatic = runtime?.automaticRecording === true;
  const windows = runtime?.preferences.collectionConsent ?? false;
  async function setWindows(consent: boolean) {
    setBusy(true);
    setError(null);
    try {
      // Saved exclusions are kept; they are edited in Settings › Recording.
      const result = await window.rewind.privacy.update({
        collectionConsent: consent,
        excludedApplications: runtime?.preferences.excludedApplications ?? [],
        excludedFolderPaths: runtime?.preferences.excludedFolderPaths ?? [],
      });
      if (!result.ok) setError(result.error.message);
    } catch {
      setError("Could not save recording preferences.");
    } finally {
      setBusy(false);
    }
  }
  const status = (on: boolean) =>
    on ? (automatic ? "On · automatic" : "On until restart") : "Off";
  const sources = [
    {
      key: "windows",
      Icon: AppWindowIcon,
      title: "Windows activity",
      detail: "Apps and window titles",
      on: windows,
      chip: status(windows),
      action: windows ? (
        <button
          className="ghost danger-text"
          aria-label="Revoke recording permission"
          disabled={busy || (!ready && !runtime?.secureStorage)}
          onClick={() => void setWindows(false)}
        >
          Revoke
        </button>
      ) : (
        <button
          className="ghost"
          aria-label="Allow Windows activity"
          disabled={busy || !ready}
          onClick={() => void setWindows(true)}
        >
          Allow
        </button>
      ),
    },
    {
      key: "files",
      Icon: FolderSimpleIcon,
      title: "Protected files",
      detail: "New versions of saved files",
      on: runtime?.filePermission ?? false,
      chip: status(runtime?.filePermission ?? false),
      action: (
        <button
          className="ghost"
          aria-label="Manage protected files"
          onClick={() => onGo("Files")}
        >
          Manage
        </button>
      ),
    },
    {
      key: "browser",
      Icon: GlobeIcon,
      title: "Chrome and Edge",
      detail: "Title and site of the open tab",
      on: runtime?.browserPermission ?? false,
      chip: runtime?.browserPermission ? "On until restart" : "Off",
      action: (
        <button
          className="ghost"
          aria-label="Manage browser activity"
          onClick={() => onGo("Settings", "Browsers")}
        >
          Manage
        </button>
      ),
    },
    {
      key: "gemini",
      Icon: SparkleIcon,
      title: "Gemini questions",
      detail: "Optional, reviewed every time",
      on: runtime?.assistant.permission ?? false,
      chip: runtime?.assistant.permission ? "On until restart" : "Off",
      action: (
        <button
          className="ghost"
          aria-label="Manage Gemini questions"
          onClick={() => onGo("Settings", "Gemini")}
        >
          Manage
        </button>
      ),
    },
  ];
  return (
    <section
      className="panel overview sources-card"
      aria-labelledby="sources-heading"
    >
      <header>
        <ShieldCheckIcon size={20} aria-hidden="true" />
        <h2 id="sources-heading">Recording sources</h2>
      </header>
      <ul className="source-rows">
        {sources.map(({ key, Icon, title, detail, on, chip, action }) => (
          <li key={key} className={on ? "on" : undefined}>
            <Icon size={18} aria-hidden="true" />
            <span className="row-main">
              <strong>{title}</strong>
              <small title={detail}>
                <span
                  className={on ? "state-dot on" : "state-dot"}
                  aria-hidden="true"
                />
                {chip}
              </small>
            </span>
            {action}
          </li>
        ))}
      </ul>
      {footer}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
