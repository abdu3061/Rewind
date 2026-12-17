# ADR 0045 – Find missing text in retained versions

Proposed for Rasit's review on 17 December 2026. This affects the desktop capability contract, engine and encrypted history reads.

## Decision

The full desktop exposes a read-only `content.investigate` request in Search. It accepts a question of up to 500 characters and an optional file ID that only narrows the search. The notch cannot invoke it. The user starts each investigation. It needs no recording permission, active session, key for Gemini or network access.

The engine uses local English keyword and calendar rules. It treats today, yesterday or a YYYY-MM-DD date as the day of the **change**, in local time. The previous retained save may predate that day. The assistant can use an earlier save from a different session. Without a day it searches retained history up to the request time. Quoted text matches a phrase within a sentence or line, ignoring case and whitespace.

1. Check recent file-change activity for the period. Look for filenames and indexed text matching up to eight clues. If no lead resolves, try recent saves within the period. Activity helps prioritize files but cannot prove that they contain a passage.
2. Follow file IDs across sessions. Compare neighboring retained saves with distinct timestamps. Verify both extracted text hashes and retained original byte hashes through the existing repository. Apply current path exclusions before reading bodies. Skip unavailable or truncated text. A missing index entry never counts as an empty document.
3. Look for sentences or lines in the earlier save whose wording is absent from the later save and the newest save checked for that period. Rank matches in the passage ahead of weaker filename and context clues. Show up to three earlier versions, the matching excerpts, both timestamps, session references and the basis for each suggestion.
4. Use the existing preview authority and request cancellation for either version. Only the reviewed earlier version offers **Recover as a separate copy**. Native destination selection and a separate confirmation remain necessary. The investigation has no file write, overwrite, delete or cloud tool.

The bounded search examines up to 100 file events, 64 version leads per lookup, eight file identities, nine recent saves per file and 24 source checks totaling at most 32 MiB of original bytes. It considers up to 64 candidate sentences per comparison and clips excerpts to 600 characters. Results report limits and missing text coverage. Formatting changes, edits, multiple similar files and incomplete histories can produce ambiguous suggestions. The assistant cannot infer unsaved changes, prove a deletion or describe the live file on disk.

## Privacy and lifecycle

The worker runs the investigation on the serialized history queue after cleanup. The two Search modes share one visible search owner. Stop, replacement, navigation, changed permissions, worker loss and storage maintenance invalidate pending results. The worker tracks checked sources for retention invalidation. Results carry the document generation and revision. The renderer escapes all excerpts and hides stale results. There is no new persisted copy of the question or comparison.

From a current reviewed Gemini answer, the user can open a cited file-change observation in the local assistant. Only a selected, locally resolved activity ID can supply the file filter in that handoff. Generated prose supplies no paths, commands or privileges. The existing metadata review remains independent. Investigation questions, body matches and document previews never enter that flow.

## Verification

Use marked temporary synthetic profiles. The engine and worker tests exercise calendar boundaries, matching, restored wording, byte integrity, exclusions, cancellation and expiry. The packaged desktop test captures two sessions, checks both previews, cancels a copy, confirms another and verifies its exact bytes and the untouched source. It also exercises the citation handoff with an offline provider. Live Gemini and installer acceptance remain separate.
