# ADR 0044 – Recording worker startup deadline

Proposed for review on 17 December 2026.

## Context

Before reporting readiness, the recording worker verifies encrypted history, recovers interrupted sessions and applies retention. On a local Windows run with 29 expired synthetic versions of 16 MiB each, reopening the store took 1.86 seconds and cleanup took 9.55 seconds. The previous ten-second deadline could terminate the worker during this work. A retry could encounter the same backlog.

## Decision

Allow up to 60 seconds for worker startup, including reconnect. Keep all checks before readiness and preserve the separate deadlines for requests and shutdown. Recording stays off during initialization. A timeout still stops the worker, rejects late readiness and requires reconnect.

## Consequences

The window opens as soon as the startup attempt completes. A stalled worker can delay the first window for up to a minute. Tests cover a successful delayed startup and a worker that misses the deadline.
