import { useEffect, useRef, useState } from "react";
import { FileMagnifyingGlassIcon, LockSimpleIcon } from "@phosphor-icons/react";
import type {
  MissingTextReceipt,
  RuntimeSnapshot,
  VersionPreview,
} from "@rewind/contracts";
import { RecordedHistory, type FocusFile } from "./recording";
import { currentPreview } from "./captured-preview";
import { usePreviewRequest } from "./use-preview-request";
import { RecoveryCopy } from "./recovery-copy";
import { HowItWorks, plural } from "./ui";
import type { SearchSeed } from "./dashboard";

type Props = { runtime: RuntimeSnapshot | null };

export function SearchPage({
  runtime,
  seed = null,
}: Props & { seed?: SearchSeed | null }) {
  const [investigating, setInvestigating] = useState(seed?.mode === "missing");
  const [focus, setFocus] = useState<FocusFile | null>(null);
  return (
    <>
      <div className="segmented" role="group" aria-label="Search mode">
        <button
          className={investigating ? "tab" : "tab selected"}
          aria-pressed={!investigating}
          onClick={() => {
            setFocus(null);
            setInvestigating(false);
          }}
        >
          History search
        </button>
        <button
          className={investigating ? "tab selected" : "tab"}
          aria-pressed={investigating}
          onClick={() => setInvestigating(true)}
        >
          Find missing text
        </button>
      </div>
      {investigating ? (
        <MissingText
          key={focus?.fileId ?? "all"}
          runtime={runtime}
          focus={focus}
          initialQuestion={seed?.mode === "missing" ? seed.text : ""}
          onClearFocus={() => setFocus(null)}
        />
      ) : (
        <RecordedHistory
          runtime={runtime}
          search
          initialText={seed?.mode === "history" ? seed.text : ""}
          onCompare={(file) => {
            setFocus(file);
            setInvestigating(true);
          }}
        />
      )}
    </>
  );
}

const stamp = (time: string) => new Date(time).toLocaleString();
const explanations = {
  passage: "This earlier wording matches your clues.",
  filename: "The filename matches your clues. Check the passage before saving.",
  context:
    "The earlier file mentions your clues elsewhere. This passage may be related.",
  recent: "This earlier wording changed during the period checked.",
};

function MissingText({
  runtime,
  focus,
  initialQuestion = "",
  onClearFocus,
}: Props & {
  focus: FocusFile | null;
  initialQuestion?: string;
  onClearFocus(): void;
}) {
  const [question, setQuestion] = useState(
    focus ? "Find missing text" : initialQuestion,
  );
  const [report, setReport] = useState<MissingTextReceipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<VersionPreview | null>(null);
  const [reviewIndex, setReviewIndex] = useState(0);
  const { request, cancel, loading } = usePreviewRequest();
  const serial = useRef(0);
  const readable = Boolean(runtime?.secureStorage);
  const authority = runtime?.documentAuthority;
  const result =
    readable &&
    report &&
    report.authority.generation === authority?.generation &&
    report.authority.revision === authority.revision
      ? report
      : null;
  const verified = currentPreview(preview, authority) ? preview : null;
  useEffect(() => {
    return () => {
      serial.current = serial.current + 1;
      void window.rewind?.content?.clearSearch();
    };
  }, []);
  function clear() {
    serial.current++;
    setBusy(false);
    setReport(null);
    setPreview(null);
    setError("");
    void cancel();
    void window.rewind.content.clearSearch();
  }
  async function investigate() {
    const ticket = ++serial.current;
    setBusy(true);
    setReport(null);
    setPreview(null);
    setError("");
    try {
      const closed = await cancel();
      if (ticket !== serial.current) return;
      if (!closed.ok) {
        setError(closed.error.message);
        return;
      }
      const reply = focus
        ? await window.rewind.content.investigate(question, focus.fileId)
        : await window.rewind.content.investigate(question);
      if (ticket !== serial.current) return;
      if (reply.ok) setReport(reply.value);
      else setError(reply.error.message);
    } catch {
      if (ticket === serial.current)
        setError("Could not compare saved files. Try again.");
    } finally {
      if (ticket === serial.current) setBusy(false);
    }
  }
  async function review(id: string, index: number) {
    const ticket = ++serial.current;
    setError("");
    setPreview(null);
    setReviewIndex(index);
    const reply = await request(id);
    if (ticket !== serial.current) return;
    if (!reply.ok) setError(reply.error.message);
    else if (reply.value.version.id === id) setPreview(reply.value);
  }
  return (
    <section className="panel missing-text" aria-labelledby="missing-heading">
      <div className="panel-heading">
        <h2 id="missing-heading">What went missing?</h2>
        <span className="local-label">
          <LockSimpleIcon aria-hidden="true" /> On this PC
        </span>
      </div>
      <p>
        Describe the file, a phrase you remember or when you lost it. Rewind
        will look for earlier wording and suggest a saved version.
      </p>
      {focus && (
        <div className="investigation-actions">
          <strong>Only {focus.displayName ?? "the cited file"}</strong>
          <button onClick={onClearFocus}>Search all files</button>
        </div>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && readable && question.trim()) void investigate();
        }}
      >
        <label className="sr-only" htmlFor="missing-question">
          Describe the missing text
        </label>
        <textarea
          id="missing-question"
          rows={2}
          maxLength={500}
          value={question}
          placeholder="I deleted the paragraph about the rain venue from my festival plan."
          onChange={(event) => {
            if (report || busy || error) clear();
            setQuestion(event.target.value);
          }}
        />
        <div className="investigation-actions">
          <button
            type="submit"
            className="primary"
            disabled={!readable || busy || loading || !question.trim()}
          >
            <FileMagnifyingGlassIcon aria-hidden="true" size={18} /> Investigate
          </button>
          {(busy || report) && (
            <button type="button" onClick={clear}>
              {busy ? "Stop" : "Clear results"}
            </button>
          )}
        </div>
      </form>
      <HowItWorks summary="What will Rewind check?">
        <p>
          Use “today”, “yesterday” or a date like 2026-12-17 for the day of the
          change. Put an exact phrase in quotes. Without a date Rewind checks
          retained history.
        </p>
        <p>
          This local assistant uses keyword and date rules. It follows file
          activity across sessions and compares up to 24 indexed versions. It
          skips excluded files and incomplete text. PDF and Word comparisons
          cover extracted text only.
        </p>
        <p>
          Rewind checks saved versions, so a change on disk since the last
          capture may be missing. Nothing is sent to Gemini. Saving a separate
          copy always needs your review.
        </p>
      </HowItWorks>
      {!readable && <p role="alert">Encrypted history is unavailable.</p>}
      {busy && (
        <p role="status">
          Checking sessions, searching saved text and comparing versions…
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {readable && report && !result && (
        <p role="status">
          History changed. Investigate again to refresh these results.
        </p>
      )}
      {result && (
        <>
          <div className="investigation-summary" role="status">
            <strong>
              {result.findings.length
                ? "Earlier wording found"
                : "No matching change found"}
            </strong>
            <p>
              {result.from
                ? "Changes on " + new Date(result.from).toLocaleDateString()
                : "Retained history"}{" "}
              · {plural(result.sessions, "session")} ·{" "}
              {plural(result.files, "file")} ·{" "}
              {plural(result.comparisons, "comparison")}
            </p>
            {result.incomplete && (
              <p>
                Some versions were outside the search limit or had incomplete
                text. Try a filename or date, or check the search index in
                Settings › Storage.
              </p>
            )}
            {!result.findings.length && (
              <p>
                Try fewer words or a different day. A comparison needs two saved
                versions of the same file. You can also browse versions in
                Files.
              </p>
            )}
          </div>
          {result.findings.map((finding, index) => {
            const { version, later } = finding;
            const showEarlier = verified?.version.id === version.id;
            const showLater = verified?.version.id === later.id;
            return (
              <article className="passage" key={version.id + "-" + index}>
                <div className="eyebrow">
                  {index === 0 ? "Suggested version" : "Another possibility"}
                </div>
                <h3>{finding.displayName}</h3>
                <p>{explanations[finding.reason]}</p>
                <blockquote>{finding.excerpt}</blockquote>
                <p>
                  Present in the save at{" "}
                  <strong>{stamp(version.capturedAt)}</strong>. This wording
                  differs in the save at {stamp(later.capturedAt)}
                  {later.sessionId !== version.sessionId
                    ? " in a later session"
                    : ""}
                  .
                </p>
                <details className="how-it-works">
                  <summary>Source details</summary>
                  <p>{finding.sourceLabel}</p>
                  <p>Earlier session · {version.sessionId}</p>
                  <p>Later session · {later.sessionId}</p>
                </details>
                <div className="investigation-actions">
                  <button
                    className="primary"
                    disabled={loading}
                    onClick={() => void review(version.id, index)}
                  >
                    Review earlier version
                  </button>
                  <button
                    disabled={loading}
                    onClick={() => void review(later.id, index)}
                  >
                    View later version
                  </button>
                </div>
                {verified &&
                  reviewIndex === index &&
                  (showEarlier || showLater) && (
                    <section aria-label="Reviewed version" className="panel">
                      <h3>
                        {showEarlier ? "Earlier" : "Later"} save ·{" "}
                        {stamp(verified.version.capturedAt)}
                      </h3>
                      {verified.text !== null && (
                        <pre className="captured-preview">{verified.text}</pre>
                      )}
                      {verified.warning && <p>{verified.warning}</p>}
                      {verified.truncated && (
                        <p>Preview shortened. A copy includes the full file.</p>
                      )}
                      {showEarlier && (
                        <RecoveryCopy key={version.id} preview={verified} />
                      )}
                    </section>
                  )}
              </article>
            );
          })}
        </>
      )}
      {loading && (
        <button
          onClick={() => {
            serial.current++;
            void cancel();
          }}
        >
          Cancel preview
        </button>
      )}
    </section>
  );
}
