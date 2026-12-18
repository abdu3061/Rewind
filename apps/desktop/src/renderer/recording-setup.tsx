import { useEffect, useState } from "react";
import type {
  AutomaticRecordingState,
  RuntimeSnapshot,
} from "@rewind/contracts";
import { ConfirmDialog } from "./ui";

/**
 * One-time automatic recording setup. `compact` is the Dashboard's slim
 * "on" line once setup is healthy; the full card lives in Settings.
 */
export function RecordingSetup({
  runtime,
  compact = false,
}: {
  runtime: RuntimeSnapshot | null;
  compact?: boolean;
}) {
  const [setup, setSetup] = useState<AutomaticRecordingState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  useEffect(() => {
    if (runtime?.service !== "ready" || !window.rewind?.recording) return;
    let mounted = true;
    void window.rewind.recording
      .state()
      .then((result) => {
        if (!mounted) return;
        if (result.ok) setSetup(result.value);
        else setError(result.error.message);
      })
      .catch(() => {
        if (mounted) setError("Recording setup could not be loaded.");
      });
    return () => {
      mounted = false;
    };
  }, [
    runtime?.service,
    runtime?.automaticRecording,
    runtime?.automaticRecordingIssue,
  ]);
  if (!window.rewind?.recording) return null;
  const enabled = runtime?.automaticRecording === true;
  const interrupted =
    enabled &&
    (!runtime?.preferences.collectionConsent || !runtime?.filePermission);
  const issue = runtime?.automaticRecordingIssue ?? setup?.issue;
  async function configure(value = !enabled) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.rewind.recording.configure(value, true);
      if (result.ok) setSetup(result.value);
      else setError(result.error.message);
    } catch {
      setError("Recording setup could not be saved.");
    } finally {
      setBusy(false);
    }
  }
  const toggle = (
    <button
      className={
        enabled ? (compact ? "ghost danger-text" : "end-button") : "primary"
      }
      disabled={busy || !setup || runtime?.service !== "ready"}
      onClick={() => {
        if (enabled) setConfirmOff(true);
        else void configure(true);
      }}
    >
      {busy
        ? "Updating recording..."
        : enabled
          ? "Turn off automatic recording"
          : "Allow and start recording"}
    </button>
  );
  const dialog = confirmOff && (
    <ConfirmDialog
      title="Turn off automatic recording?"
      confirmLabel="Turn off"
      onCancel={() => setConfirmOff(false)}
      onConfirm={() => {
        setConfirmOff(false);
        void configure(false);
      }}
    >
      <p>
        Rewind won't start recording on its own when you open it. Your saved
        history stays, and you can set this up again at any time.
      </p>
    </ConfirmDialog>
  );
  const messages = (
    <>
      {issue && issue !== error && <p role="status">{issue}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </>
  );
  if (compact && enabled && !interrupted)
    return (
      <div className="auto-recording-line">
        <span>
          <strong>Automatic recording is on.</strong> It starts whenever you
          open Rewind.
        </span>
        {toggle}
        {dialog}
        {messages}
      </div>
    );
  return (
    <section
      className="panel recording-setup"
      aria-labelledby="automatic-recording-heading"
    >
      {!enabled && <p className="eyebrow">ONE-TIME SETUP</p>}
      <h2 id="automatic-recording-heading">
        {enabled
          ? "Automatic recording is on"
          : "Let Rewind remember your work"}
      </h2>
      <p>
        {enabled
          ? "Recording starts each time you open Rewind. Pause or End stops it for now; turning this off stops future automatic starts."
          : "Rewind records the apps and window titles you use, and keeps new versions of files you change in Desktop, Documents and Downloads. You approve once; recording then starts whenever you open Rewind."}
      </p>
      <details className="how-it-works">
        <summary>What's included</summary>
        <div>
          {setup?.locations.length ? (
            <ul aria-label="Automatic file protection locations">
              {setup.locations.map((location) => (
                <li key={location.name}>
                  <strong>{location.name}</strong>: {location.path}
                </li>
              ))}
            </ul>
          ) : null}
          <p>
            Window titles and files can contain sensitive information. Folders
            you added in Files are included too. Existing files aren't imported.
            Saved versions stay encrypted on this PC and are cleaned up by your
            storage settings.
          </p>
          <p>
            Not captured: keystrokes, screenshots, unsaved edits, hidden or
            system files, caches and unsupported file types. Very large bursts
            of changes can exceed capture limits. Exclude apps, files or folders
            in Settings; browser and Gemini are set up separately.
          </p>
        </div>
      </details>
      {interrupted && (
        <p role="status">
          Recording was paused after an interruption or a settings change. Check
          what's included, then turn it back on.
        </p>
      )}
      <div className="controls">
        {interrupted && (
          <button
            className="primary"
            disabled={busy || runtime?.service !== "ready"}
            onClick={() => void configure(true)}
          >
            Re-enable approved recording
          </button>
        )}
        {toggle}
      </div>
      {enabled && !compact && (
        <p role="status" className="hint">
          {runtime?.collection === "active"
            ? "Recording this session."
            : "Not recording right now. Start or resume a session to continue."}
        </p>
      )}
      {messages}
      {dialog}
    </section>
  );
}
