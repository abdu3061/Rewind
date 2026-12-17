import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  createDefaultSettings,
  failure,
  workerCommandSchema,
  type ActivityEvent,
  type ActivityRepository,
  type AppError,
  type Result,
  type RuntimeSnapshot,
  type SessionStorage,
  type UserSettings,
  type WorkerCommand,
  type StorageUsage,
  type BrowserAssetsLocation,
  type DocumentProcessor,
  type AutomaticFolder,
  type AutomaticRecordingState,
} from "@rewind/contracts";
import {
  BrowserCollector,
  SessionCoordinator,
  SessionService,
} from "@rewind/engine";
import {
  WindowsCollector,
  ProtectedFolderCollector,
  type WindowQueryStrategy,
} from "@rewind/collectors";
import { FileOperations } from "./file-operations";
import { ContentOperations } from "./content-operations";
import { RecoveryOperations } from "./recovery-operations";
import { CheckpointOperations } from "./checkpoint-operations";
import { BrowserOperations } from "./browser-operations";
import { AssistantOperations } from "./assistant-operations";
import { syntheticAssistantTransport } from "./synthetic-assistant";
import type { GeminiEvidenceOptions } from "@rewind/assistant";
import { NativeBrowserBridge } from "./browser-bridge";
import { SecureStorage } from "@rewind/storage";
import {
  preparePrivateDirectory,
  secureDatabaseName,
} from "@rewind/storage/key-store";

export interface WorkerRuntimeOptions {
  root: string;
  key: Uint8Array;
  synthetic: boolean;
  automaticFolders?: AutomaticFolder[];
  assistantFixture?: true;
  browserAssets?: BrowserAssetsLocation;
  documentProcessor?: DocumentProcessor;
  onSnapshot: (snapshot: RuntimeSnapshot) => void;
  onActivity: (sessionId: string) => void;
  strategy?: WindowQueryStrategy;
  /** Test-only in-process seam; never accepted in the worker bootstrap protocol. */
  assistantTransport?: GeminiEvidenceOptions["transport"];
}

/** Privileged worker composition only; fixture observations are explicit and visibly labelled. */
export class WorkerRuntime {
  private readonly storage: SecureStorage;
  private coordinator: SessionCoordinator | null = null;
  private settings: UserSettings = createDefaultSettings();
  private ready = false;
  private closing = false;
  private stopped = false;
  private fault: AppError | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private maintenancePending = false;
  private preferenceRevision = 0;
  private automaticRecordingIssue: string | null = null;
  private files: FileOperations | null = null;
  private content: ContentOperations | null = null;
  private documentMutations = 0;
  private recovery: RecoveryOperations | null = null;
  private checkpoints: CheckpointOperations | null = null;
  private browser: BrowserOperations | null = null;
  private assistant: AssistantOperations | null = null;
  private readonly assistantGeneration = randomUUID();
  private readonly documentGeneration = randomUUID();
  private documentRevision = 0;
  constructor(private readonly options: WorkerRuntimeOptions) {
    this.storage = new SecureStorage(
      path.join(options.root, secureDatabaseName),
      options.key,
      {
        evidenceChanged: (mutation) => {
          this.assistant?.invalidate();
          if (
            this.files?.referencesRemoved(mutation.retainsVersion) ||
            this.content?.referencesRemoved(mutation.retainsVersion)
          )
            this.invalidateDocuments();
        },
      },
    );
    options.key.fill(0);
  }
  snapshot(): RuntimeSnapshot {
    const health = this.coordinator?.getStatus();
    const collection =
      this.fault || health?.unavailable
        ? "unavailable"
        : (health?.collection ?? "off");
    return {
      documentAuthority: {
        generation: this.documentGeneration,
        revision: this.documentRevision,
      },
      assistant: this.assistant?.state() ?? {
        generation: this.assistantGeneration,
        configured: false,
        permission: false,
        busy: false,
        credentialPending: false,
        revision: 0,
      },
      service: this.closing
        ? "stopping"
        : this.fault || health?.unavailable
          ? "unavailable"
          : this.ready
            ? "ready"
            : "starting",
      // Shutdown revokes authority before asynchronous collector drain. Report
      // that transition honestly; an active/starting source is now stopping.
      collection:
        this.closing && (collection === "active" || collection === "starting")
          ? "stopping"
          : collection,
      session: this.coordinator?.getState().session ?? null,
      preferences: {
        collectionConsent: this.settings.collectionConsent,
        excludedApplications: [...this.settings.excludedApplications],
        excludedFolderPaths: [...this.settings.excludedFolderPaths],
      },
      secureStorage: this.ready,
      filePermission: this.settings.folderCollectionConsent,
      automaticRecording: this.settings.automaticRecording === true,
      automaticRecordingIssue: this.automaticRecordingIssue,
      browserPermission: this.settings.browserCollectionConsent,
      synthetic: this.options.synthetic,
      error:
        this.fault ??
        (health?.error?.code === "STORAGE_LIMIT"
          ? {
              code: "STORAGE_LIMIT",
              message:
                "File capture needs more free space or a larger quota. Adjust storage in Settings before approving capture again.",
            }
          : (health?.error ?? null)),
      revision: 0,
    };
  }
  async initialize(): Promise<Result<RuntimeSnapshot>> {
    try {
      if (this.options.assistantFixture && !this.options.synthetic)
        return await this.initializationFailure({
          code: "FORBIDDEN",
          message: "Assistant fixtures require an isolated synthetic profile.",
        });
      await preparePrivateDirectory(this.options.root);
      const opened = await this.storage.open();
      if (!opened.ok) return await this.initializationFailure(opened.error);
      const settings = await this.storage.getSettings();
      if (!settings.ok) return await this.initializationFailure(settings.error);
      // All live grants start off. Remembered local approval is renewed only
      // after the supervisor accepts the secure default-off ready handshake.
      this.settings = {
        ...settings.value,
        collectionConsent: false,
        folderCollectionConsent: false,
        browserCollectionConsent: false,
        cloudAiEnabled: false,
        articleExtractionEnabled: false,
      };
      const saved = await this.storage.saveSettings(this.settings);
      if (!saved.ok) return await this.initializationFailure(saved.error);
      const recovered = await this.storage.recoverInterrupted(
        new Date().toISOString(),
      );
      if (!recovered.ok)
        return await this.initializationFailure(recovered.error);
      const cleaned = await this.storage.cleanup();
      if (!cleaned.ok) return await this.initializationFailure(cleaned.error);
      let syntheticSequence = 0;
      const strategy =
        this.options.strategy ??
        (this.options.synthetic
          ? {
              getActiveWindow: async () => ({
                application: "SyntheticEditor.exe",
                windowTitle: `Synthetic work item ${++syntheticSequence} — encrypted recording fixture`,
              }),
            }
          : undefined);
      const windows = new WindowsCollector({
        ...(strategy ? { strategy } : {}),
        pollIntervalMs: this.options.synthetic ? 75 : 2000,
      });
      const actualStorage = this.storage;
      const notify = this.options.onActivity;
      const engineStorage: SessionStorage = {
        open: () => actualStorage.open(),
        close: () => actualStorage.close(),
        get repositories() {
          const repositories = actualStorage.repositories;
          return {
            sessions: repositories.sessions,
            activities: {
              append: async (events: readonly ActivityEvent[]) => {
                let admitted = await actualStorage.usage();
                if (!admitted.ok) return admitted;
                if (admitted.value.overQuota)
                  admitted = await actualStorage.cleanup();
                if (!admitted.ok) return admitted;
                if (admitted.value.overQuota)
                  return failure(
                    "UNAVAILABLE",
                    "Storage quota reached. Clean up history or increase the limit before recording.",
                  );
                const result = await repositories.activities.append(events);
                if (result.ok) {
                  const used = await actualStorage.usage();
                  if (!used.ok) return used;
                  if (used.value.overQuota) {
                    const cleaned = await actualStorage.cleanup();
                    if (!cleaned.ok) return cleaned;
                    if (cleaned.value.overQuota)
                      return failure(
                        "UNAVAILABLE",
                        "Kept evidence or storage overhead exceeds the quota. Recording has stopped.",
                      );
                  }
                }
                if (result.ok)
                  for (const sessionId of new Set(
                    events.map((event) => event.sessionId),
                  )) {
                    try {
                      notify(sessionId);
                    } catch {
                      /* Notification cannot undo a committed write. */
                    }
                  }
                return result;
              },
              list: (...args: Parameters<ActivityRepository["list"]>) =>
                repositories.activities.list(...args),
            },
          };
        },
      };
      const folders = new ProtectedFolderCollector({
        getFolders: () => this.storage.snapshots.listFolders(),
        resolveFileId: (folderId, relativePath) =>
          this.storage.snapshots.resolveFileId(folderId, relativePath),
        getLatestVersion: async (fileId) => {
          const result = await this.storage.snapshots.listVersions({
            fileId,
            limit: 1,
          });
          return result.ok
            ? { ok: true, value: result.value[0] ?? null }
            : result;
        },
        onChanged: () => {
          if (this.ready) this.options.onSnapshot(this.snapshot());
        },
      });
      const bridge = new NativeBrowserBridge();
      const browser = new BrowserCollector({
        transport: bridge,
        onChanged: () => {
          if (this.ready) this.options.onSnapshot(this.snapshot());
        },
      });
      this.coordinator = new SessionCoordinator({
        mode: "repository",
        storage: engineStorage,
        service: new SessionService({
          newId: randomUUID,
          now: () => new Date().toISOString(),
        }),
        collectors: { windows, folders, browser },
        getSettings: () => this.settings,
        authorizeResource: async (event, settings) => {
          if (event.type === "browser-visit")
            return browser.authorize(event, settings);
          if (event.type !== "file-change")
            return failure("FORBIDDEN", "This resource source is unavailable.");
          const capture = await folders.captureFor(event, settings);
          return capture.ok ? { ok: true, value: undefined } : capture;
        },
        fileCaptures: {
          get: (event, settings) => folders.captureFor(event, settings),
          save: async (capture, event, authorized) => {
            const saved = await this.storage.snapshots.capture(
              capture,
              event,
              authorized,
            );
            if (saved.ok) {
              this.content?.kick();
              try {
                this.options.onActivity(event.sessionId);
              } catch {
                /* Notifications cannot undo publication. */
              }
            }
            return saved;
          },
        },
        onChanged: () => {
          if (
            this.coordinator?.getStatus().unavailable &&
            (this.settings.collectionConsent ||
              this.settings.folderCollectionConsent ||
              this.settings.browserCollectionConsent ||
              this.settings.cloudAiEnabled)
          ) {
            this.preferenceRevision++;
            this.settings = {
              ...this.settings,
              collectionConsent: false,
              folderCollectionConsent: false,
              browserCollectionConsent: false,
              cloudAiEnabled: false,
            };
            this.assistant?.revoke();
            this.invalidateDocuments();
            void this.options.documentProcessor?.stop();
          }
          if (this.ready) this.options.onSnapshot(this.snapshot());
        },
      });
      this.files = new FileOperations({
        authority: () => ({
          generation: this.documentGeneration,
          revision: this.documentRevision,
        }),
        ...(this.options.documentProcessor
          ? { documents: this.options.documentProcessor }
          : {}),
        storage: this.storage,
        folders,
        coordinator: this.coordinator,
        root: this.options.root,
        synthetic: this.options.synthetic,
        getSettings: () => this.settings,
        changeSettings: async (candidate, write, current) => {
          if (!candidate.folderCollectionConsent)
            this.settings = {
              ...this.settings,
              folderCollectionConsent: false,
            };
          const updated = await this.coordinator!.updateSettings(
            candidate,
            async () => {
              const documents = await this.drainDocuments();
              if (!documents.ok) return documents;
              if (current && !current())
                return failure("CONFLICT", "Recording setup was superseded.");
              if (write) {
                const written = await write();
                if (!written.ok) return written;
              }
              const saved = await this.storage.saveSettings(candidate);
              if (saved.ok && (!current || current()))
                this.settings = candidate;
              return saved;
            },
          );
          if (!updated.ok) {
            this.settings = {
              ...this.settings,
              collectionConsent: false,
              folderCollectionConsent: false,
              browserCollectionConsent: false,
            };
            return updated;
          }
          return { ok: true, value: undefined };
        },
      });
      this.content = new ContentOperations({
        storage: this.storage,
        coordinator: this.coordinator,
        ...(this.options.documentProcessor
          ? { documents: this.options.documentProcessor }
          : {}),
        authority: () => ({
          generation: this.documentGeneration,
          revision: this.documentRevision,
        }),
        settings: () => this.settings,
        session: () => this.coordinator?.getState().session ?? null,
        available: () =>
          this.ready &&
          !this.closing &&
          !this.fault &&
          !this.coordinator?.getStatus().unavailable,
        indexingAllowed: () => this.documentMutations === 0,
        automaticAllowed: () =>
          this.coordinator?.getStatus().collection === "active",
        previewActive: () => this.files?.previewActive ?? false,
        changed: () => {
          if (this.ready) this.options.onSnapshot(this.snapshot());
        },
        fault: (error) => {
          this.readResult({ ok: false, error });
        },
      });
      this.recovery = new RecoveryOperations({
        storage: this.storage,
        coordinator: this.coordinator,
        root: this.options.root,
        synthetic: this.options.synthetic,
        storageError: (error) => {
          this.readResult({ ok: false, error });
        },
      });
      this.checkpoints = new CheckpointOperations(
        this.storage,
        this.coordinator,
      );
      const initialized = await this.coordinator.initialize();
      if (!initialized.ok)
        return await this.initializationFailure(initialized.error);
      this.assistant = new AssistantOperations({
        storageError: (error) => {
          this.readResult({ ok: false, error });
        },
        storage: this.storage,
        coordinator: this.coordinator,
        available: () =>
          this.ready &&
          !this.closing &&
          !this.fault &&
          !this.coordinator!.getStatus().unavailable,
        getSettings: () => this.settings,
        changePermission: (enabled, current) =>
          this.changeCloudPermission(enabled, current),
        notify: () => {
          if (this.ready) this.options.onSnapshot(this.snapshot());
        },
        ...(this.options.assistantTransport
          ? { transport: this.options.assistantTransport }
          : this.options.assistantFixture
            ? { transport: syntheticAssistantTransport }
            : {}),
      });
      const assistantInitialized = await this.assistant.initialize();
      if (!assistantInitialized.ok)
        return await this.initializationFailure(assistantInitialized.error);
      this.browser = new BrowserOperations({
        root: this.options.root,
        synthetic: this.options.synthetic,
        ...(this.options.browserAssets
          ? { assets: this.options.browserAssets }
          : {}),
        storage: this.storage,
        coordinator: this.coordinator,
        bridge,
        collector: browser,
        getSettings: () => this.settings,
        changeSettings: async (candidate, current) => {
          if (!candidate.browserCollectionConsent)
            this.settings = {
              ...this.settings,
              browserCollectionConsent: false,
            };
          const changed = await this.coordinator!.updateSettings(
            candidate,
            async () => {
              const documents = await this.drainDocuments();
              if (!documents.ok) return documents;
              if (!current() || this.closing)
                return failure(
                  "CONFLICT",
                  "A newer privacy operation superseded this change.",
                );
              const saved = await this.storage.saveSettings(candidate);
              if (!saved.ok) return saved;
              if (!current() || this.closing)
                return failure(
                  "CONFLICT",
                  "A newer privacy operation superseded this change.",
                );
              this.settings = candidate;
              return { ok: true, value: undefined };
            },
          );
          if (!changed.ok) {
            this.settings = {
              ...this.settings,
              collectionConsent: false,
              folderCollectionConsent: false,
              browserCollectionConsent: false,
            };
            return changed;
          }
          return { ok: true, value: undefined };
        },
        notify: () => {
          if (this.ready) this.options.onSnapshot(this.snapshot());
        },
        storageError: (error) => {
          this.readResult({ ok: false, error });
        },
      });
      const browserInitialized = await this.browser.initialize();
      if (!browserInitialized.ok)
        return await this.initializationFailure(browserInitialized.error);
      this.ready = true;
      this.maintenanceTimer = setInterval(
        () => void this.automaticCleanup(),
        60_000,
      );
      this.maintenanceTimer.unref();
      return { ok: true, value: this.snapshot() };
    } catch {
      return await this.initializationFailure({
        code: "UNAVAILABLE",
        message: "The secure recording service could not initialize.",
      });
    }
  }
  private async initializationFailure(error: AppError): Promise<Result<never>> {
    this.fault = error;
    await this.content?.close();
    await this.assistant?.close();
    await this.browser?.close();
    if (this.coordinator) await this.coordinator.shutdown();
    else await this.storage.close();
    return { ok: false, error };
  }
  async execute(input: WorkerCommand): Promise<Result<unknown>> {
    const parsed = workerCommandSchema.safeParse(input);
    if (!parsed.success)
      return failure("INVALID_INPUT", "Worker command is invalid.");
    const command = parsed.data;
    if (command.kind === "snapshot")
      return { ok: true, value: this.snapshot() };
    if (command.kind === "shutdown") return this.shutdown();
    if (!this.ready || !this.coordinator || this.fault || this.closing)
      return failure(
        "UNAVAILABLE",
        "The secure recording service is unavailable.",
      );
    let documentMutation = false;
    try {
      if (
        [
          "preferences.update",
          "recording.configure",
          "storage.update",
          "storage.cleanup",
          "storage.delete",
          "files.add",
          "files.permission",
          "files.remove",
          "browser.install",
          "browser.remove",
          "browser.repair",
          "browser.permission",
          "browser.exclusions",
          "checkpoints.create",
          "checkpoints.update",
          "checkpoints.delete",
        ].includes(command.kind)
      ) {
        this.preferenceRevision++;
        documentMutation = true;
        this.documentMutations++;
        this.denyAssistant();
        this.invalidateDocuments();
      }
      if (
        command.kind === "session" &&
        (command.action === "pause" || command.action === "end")
      ) {
        this.preferenceRevision++;
        documentMutation = true;
        this.documentMutations++;
        this.invalidateDocuments();
      }
      switch (command.kind) {
        case "recording.state":
          return { ok: true, value: this.automaticState() };
        case "recording.configure": {
          const revision = ++this.preferenceRevision;
          return await this.configureAutomaticRecording(
            command.enabled,
            () => !this.closing && revision === this.preferenceRevision,
          );
        }
        case "content.state":
        case "content.index":
        case "content.search":
        case "content.investigate":
        case "content.stop":
        case "content.clear-search":
          return this.readResult(await this.content!.execute(command));
        case "assistant.state":
        case "assistant.permission":
        case "assistant.forget":
        case "assistant.prepare":
        case "assistant.ask":
        case "assistant.cancel":
        case "assistant.stop":
        case "assistant.credential.prepare":
        case "assistant.credential.accept":
        case "assistant.credential.cancel":
          return await this.assistant!.execute(command);
        case "browser.verify-assets":
          return await this.browser!.verifyAssets();
        case "browser.state":
        case "browser.install":
        case "browser.remove":
        case "browser.repair":
        case "browser.permission":
        case "browser.exclusions": {
          const mutation = command.kind !== "browser.state";
          const revision = mutation
            ? ++this.preferenceRevision
            : this.preferenceRevision;
          return await this.browser!.execute(
            command,
            () =>
              !this.closing &&
              (!mutation || revision === this.preferenceRevision),
          );
        }
        case "checkpoints.create":
        case "checkpoints.view":
        case "checkpoints.list":
        case "checkpoints.update":
        case "checkpoints.delete": {
          if (
            command.kind === "checkpoints.create" ||
            command.kind === "checkpoints.update" ||
            command.kind === "checkpoints.delete"
          ) {
            const documents = await this.drainDocuments();
            if (!documents.ok) return documents;
          }
          const result = await this.checkpoints!.execute(command);
          return this.readResult(result);
        }
        case "recovery.choose-copy":
        case "recovery.choose-overwrite":
        case "recovery.prepare-overwrite":
        case "recovery.confirm-overwrite":
        case "recovery.prepare-copy":
        case "recovery.confirm-copy":
        case "recovery.cancel":
          return await this.recovery!.execute(command);
        case "files.state":
        case "files.select":
        case "files.add":
        case "files.permission":
        case "files.remove":
        case "versions.list":
        case "versions.info":
        case "versions.source":
        case "versions.preview":
        case "versions.cancel-preview": {
          const mutation =
            command.kind === "files.add" ||
            command.kind === "files.permission" ||
            command.kind === "files.remove";
          const revision = mutation
            ? ++this.preferenceRevision
            : this.preferenceRevision;
          const result = await this.files!.execute(
            command,
            () => !mutation || revision === this.preferenceRevision,
          );
          return command.kind.startsWith("versions.") &&
            command.kind !== "versions.cancel-preview"
            ? this.readResult(result)
            : result;
        }
        case "storage.usage":
          return this.coordinator.read(() => this.storage.usage());
        case "storage.update":
        case "storage.cleanup":
        case "storage.delete": {
          this.preferenceRevision++;
          const candidate = {
            ...this.settings,
            ...(command.kind === "storage.update" ? command.value : {}),
            collectionConsent: false,
            folderCollectionConsent: false,
            browserCollectionConsent: false,
            automaticRecording: false,
          };
          this.settings = candidate;
          let outcome: Result<StorageUsage> = failure(
            "UNAVAILABLE",
            "Storage maintenance did not complete.",
          );
          const stopped = await this.coordinator.updateSettings(
            candidate,
            async () => {
              const documents = await this.drainDocuments();
              if (!documents.ok) return documents;
              const saved = await this.storage.saveSettings(candidate);
              if (!saved.ok) return saved;
              outcome =
                command.kind === "storage.delete"
                  ? await this.storage.deleteHistory(command.value)
                  : await this.storage.cleanup();
              return outcome.ok ? { ok: true, value: undefined } : outcome;
            },
          );
          if (!stopped.ok) return stopped;
          if (this.snapshot().session)
            this.options.onActivity(this.snapshot().session!.id);
          return outcome;
        }
        case "session": {
          const result = await this.coordinator.execute(command.action);
          if (command.action === "pause" || command.action === "end") {
            const documents = await this.drainDocuments();
            if (!documents.ok) return documents;
          }
          return result;
        }
        case "preferences.get":
          return { ok: true, value: this.snapshot().preferences };
        case "preferences.update": {
          const revision = ++this.preferenceRevision;
          const continueRecording =
            this.settings.automaticRecording === true &&
            command.value.collectionConsent &&
            this.snapshot().session?.status === "active";
          if (command.value.collectionConsent) {
            const available = await this.coordinator.read(() =>
              this.storage.cleanup(),
            );
            if (!available.ok) return this.readResult(available);
            if (available.value.overQuota)
              return failure(
                "UNAVAILABLE",
                "Storage quota exceeded. Delete unneeded kept checkpoints or increase the limit before approving recording.",
              );
            if (revision !== this.preferenceRevision)
              return failure(
                "CONFLICT",
                "A newer privacy operation superseded this approval.",
              );
          }
          const candidate: UserSettings = {
            ...this.settings,
            ...command.value,
            excludedFolderPaths:
              command.value.excludedFolderPaths ??
              this.settings.excludedFolderPaths,
            ...(!command.value.collectionConsent
              ? {
                  folderCollectionConsent: false,
                  browserCollectionConsent: false,
                  automaticRecording: false,
                }
              : {}),
          };
          if (!candidate.collectionConsent) this.settings = candidate;
          const updated = await this.coordinator.updateSettings(
            candidate,
            async () => {
              const documents = await this.drainDocuments();
              if (!documents.ok) return documents;
              if (revision !== this.preferenceRevision || this.closing)
                return failure(
                  "CONFLICT",
                  "A newer privacy operation superseded this change.",
                );
              const result = await this.storage.saveSettings(candidate);
              if (result.ok) this.settings = candidate;
              return result;
            },
          );
          if (!updated.ok) {
            this.settings = {
              ...this.settings,
              collectionConsent: false,
              folderCollectionConsent: false,
              browserCollectionConsent: false,
            };
            return updated;
          }
          if (
            continueRecording &&
            revision === this.preferenceRevision &&
            !this.closing
          ) {
            const resumed = await this.coordinator.execute("resume");
            if (!resumed.ok) return resumed;
          }
          return { ok: true, value: this.snapshot().preferences };
        }
        case "timeline":
          return this.readResult(
            await this.coordinator.read(() =>
              this.freshTimeline(command.query),
            ),
          );
        case "history":
          return this.readResult(
            await this.coordinator.read(() =>
              this.storage.history(command.query),
            ),
          );
        default: {
          const unhandled: never = command;
          void unhandled;
          return failure(
            "INVALID_INPUT",
            "This worker operation is unavailable.",
          );
        }
      }
    } catch {
      this.fault = {
        code: "UNAVAILABLE",
        message: "The secure recording operation failed.",
      };
      this.settings.collectionConsent = false;
      this.settings.folderCollectionConsent = false;
      this.settings.browserCollectionConsent = false;
      this.denyAssistant();
      this.invalidateDocuments();
      void this.options.documentProcessor?.stop();
      void this.coordinator.revokeConsent();
      return { ok: false, error: this.fault };
    } finally {
      if (documentMutation) this.documentMutations--;
      if (
        (command.kind === "session" &&
          (command.action === "start" || command.action === "resume")) ||
        (command.kind === "files.permission" && command.enabled) ||
        command.kind === "recording.configure" ||
        command.kind === "preferences.update"
      )
        this.content?.kick();
      this.options.onSnapshot(this.snapshot());
    }
  }
  private denyAssistant(): void {
    this.settings = { ...this.settings, cloudAiEnabled: false };
    this.assistant?.revoke();
  }
  private automaticState(): AutomaticRecordingState {
    return {
      enabled: this.settings.automaticRecording === true,
      locations: (
        (this.settings.automaticRecording &&
          this.settings.automaticRecordingLocations) ||
        this.options.automaticFolders ||
        []
      ).map((folder) => ({
        ...folder,
      })),
      issue: this.automaticRecordingIssue,
    };
  }
  private async applyAutomaticSettings(
    candidate: UserSettings,
    current: () => boolean,
  ): Promise<Result<void>> {
    if (!current())
      return failure("CONFLICT", "Recording setup was superseded.");
    if (!candidate.automaticRecording) this.settings = candidate;
    const changed = await this.coordinator!.updateSettings(
      candidate,
      async () => {
        const documents = await this.drainDocuments();
        if (!documents.ok) return documents;
        if (!current())
          return failure("CONFLICT", "Recording setup was superseded.");
        const saved = await this.storage.saveSettings(candidate);
        if (!saved.ok) return saved;
        if (!current())
          return failure("CONFLICT", "Recording setup was superseded.");
        this.settings = candidate;
        return { ok: true, value: undefined };
      },
    );
    return changed.ok ? { ok: true, value: undefined } : changed;
  }
  private async renewAutomaticGrant(
    current: () => boolean,
    start: boolean,
  ): Promise<Result<void>> {
    const available = await this.coordinator!.read(async () => {
      const cleaned = await this.storage.cleanup();
      if (!cleaned.ok) return cleaned;
      if (cleaned.value.overQuota)
        return failure(
          "UNAVAILABLE",
          "Storage is full. Adjust storage before enabling automatic recording.",
        );
      return this.storage.snapshots.listFolders();
    });
    if (!available.ok) return available;
    const roots = available.value.filter((folder) =>
      this.settings.protectedFolderIds.includes(folder.id),
    );
    if (!roots.length)
      return failure(
        "UNAVAILABLE",
        "No protected folder is available. Review recording setup.",
      );
    const granted = await this.applyAutomaticSettings(
      {
        ...this.settings,
        automaticRecording: true,
        collectionConsent: true,
        folderCollectionConsent: true,
        browserCollectionConsent: false,
        cloudAiEnabled: false,
      },
      current,
    );
    if (!granted.ok || !start) return granted;
    if (!current())
      return failure("CONFLICT", "Recording setup was superseded.");
    const status = this.coordinator!.getState().session?.status;
    const result = await this.coordinator!.execute(
      status === "paused" ? "resume" : "start",
    );
    if (result.ok) this.content?.kick();
    return result.ok ? { ok: true, value: undefined } : result;
  }
  private async configureAutomaticRecording(
    enabled: boolean,
    current: () => boolean,
  ): Promise<Result<AutomaticRecordingState>> {
    const renewOnly =
      this.settings.automaticRecording === true &&
      Boolean(this.settings.automaticRecordingLocations?.length);
    this.automaticRecordingIssue = null;
    const disabled = await this.applyAutomaticSettings(
      {
        ...this.settings,
        automaticRecording: false,
        collectionConsent: false,
        folderCollectionConsent: false,
        browserCollectionConsent: false,
      },
      current,
    );
    if (!disabled.ok) return disabled;
    if (!enabled) return { ok: true, value: this.automaticState() };
    const added: AutomaticFolder[] = [];
    const unavailable: string[] = [];
    for (const folder of renewOnly
      ? []
      : (this.options.automaticFolders ?? [])) {
      if (!current())
        return failure("CONFLICT", "Recording setup was superseded.");
      const result = await this.files!.execute(
        { kind: "files.add", path: folder.path },
        current,
      );
      if (!current())
        return failure("CONFLICT", "Recording setup was superseded.");
      if (result.ok) added.push({ ...folder });
      else unavailable.push(folder.name);
    }
    if (!renewOnly && !added.length) {
      this.automaticRecordingIssue =
        "No default folder could be verified. Check that Desktop, Documents or Downloads is available on a local NTFS drive, then try again.";
      return failure("UNAVAILABLE", this.automaticRecordingIssue);
    }
    if (!renewOnly)
      this.settings = { ...this.settings, automaticRecordingLocations: added };
    const granted = await this.renewAutomaticGrant(current, true);
    if (!granted.ok) {
      this.automaticRecordingIssue = granted.error.message;
      await this.applyAutomaticSettings(
        {
          ...this.settings,
          automaticRecording: false,
          collectionConsent: false,
          folderCollectionConsent: false,
        },
        current,
      );
      return granted;
    }
    if (unavailable.length)
      this.automaticRecordingIssue = `${unavailable.join(", ")} could not be protected. Available folders are listed in Files.`;
    return { ok: true, value: this.automaticState() };
  }
  /** Called only after the default-off ready handshake, once per desktop launch. */
  async restoreAutomaticRecording(): Promise<void> {
    if (
      !this.settings.automaticRecording ||
      !this.ready ||
      this.closing ||
      !this.coordinator
    )
      return;
    const revision = ++this.preferenceRevision;
    const current = () => !this.closing && revision === this.preferenceRevision;
    this.documentMutations++;
    try {
      // A crash/interrupted session remains paused; the user chooses Resume.
      const interrupted =
        this.coordinator.getState().session?.status === "paused";
      const result = await this.renewAutomaticGrant(current, !interrupted);
      if (!result.ok && current()) {
        this.automaticRecordingIssue = result.error.message;
        this.settings.collectionConsent = false;
        this.settings.folderCollectionConsent = false;
        await this.coordinator.revokeConsent();
      } else if (interrupted && current()) {
        this.automaticRecordingIssue =
          "Your previous session was interrupted. Review it and press Resume when ready.";
      }
    } finally {
      this.documentMutations--;
      this.content?.kick();
      this.options.onSnapshot(this.snapshot());
    }
  }
  private invalidateDocuments(): void {
    this.documentRevision++;
    this.files?.invalidatePreviews();
    this.content?.invalidate();
  }
  private async drainDocuments(): Promise<Result<void>> {
    if ((await this.content?.drain()) === false)
      return failure(
        "UNAVAILABLE",
        "The content indexing process did not confirm shutdown. Try the operation again.",
      );
    const stopped = this.files
      ? await this.files.stopPreviews()
      : await this.options.documentProcessor?.stop();
    return stopped === false
      ? failure(
          "UNAVAILABLE",
          "The document preview process did not confirm shutdown. Try the operation again.",
        )
      : { ok: true, value: undefined };
  }
  private async changeCloudPermission(
    enabled: boolean,
    current: () => boolean,
  ): Promise<Result<void>> {
    this.invalidateDocuments();
    const revision = ++this.preferenceRevision;
    if (!enabled) this.settings = { ...this.settings, cloudAiEnabled: false };
    const candidate = { ...this.settings, cloudAiEnabled: enabled };
    const authorized = () =>
      !this.closing && revision === this.preferenceRevision && current();
    if (!authorized())
      return failure(
        "CONFLICT",
        "A newer privacy operation superseded cloud approval.",
      );
    const changed = await this.coordinator!.updateSettings(
      candidate,
      async () => {
        const documents = await this.drainDocuments();
        if (!documents.ok) return documents;
        if (!authorized())
          return failure(
            "CONFLICT",
            "Cloud approval changed before persistence.",
          );
        const saved = await this.storage.saveSettings(candidate);
        if (!saved.ok) return saved;
        if (!authorized())
          return failure(
            "CONFLICT",
            "Cloud approval changed during persistence.",
          );
        this.settings = candidate;
        return { ok: true, value: undefined };
      },
    );
    if (!changed.ok && revision === this.preferenceRevision) {
      this.settings = {
        ...this.settings,
        collectionConsent: false,
        folderCollectionConsent: false,
        browserCollectionConsent: false,
        cloudAiEnabled: false,
      };
      this.assistant?.revoke();
    }
    return changed.ok ? { ok: true, value: undefined } : changed;
  }
  private async freshTimeline(query: Parameters<SecureStorage["timeline"]>[0]) {
    const cleaned = await this.storage.cleanup();
    return cleaned.ok ? this.storage.timeline(query) : cleaned;
  }
  private async automaticCleanup(): Promise<void> {
    if (
      this.maintenancePending ||
      !this.ready ||
      this.closing ||
      !this.coordinator
    )
      return;
    this.maintenancePending = true;
    try {
      const result = await this.coordinator.read(() => this.storage.cleanup());
      if (!result.ok || result.value.overQuota) {
        this.denyAssistant();
        this.settings.collectionConsent = false;
        this.settings.folderCollectionConsent = false;
        this.settings.browserCollectionConsent = false;
        await this.coordinator.revokeConsent();
        if (!result.ok) this.readResult(result);
      }
      const session = this.snapshot().session;
      if (session) this.options.onActivity(session.id);
    } finally {
      this.maintenancePending = false;
      this.options.onSnapshot(this.snapshot());
    }
  }
  private readResult<T>(result: Result<T>): Result<T> {
    if (
      !result.ok &&
      ["UNAVAILABLE", "INTEGRITY_FAILURE", "INTERNAL"].includes(
        result.error.code,
      )
    ) {
      this.fault = result.error;
      this.invalidateDocuments();
      void this.options.documentProcessor?.stop();
      this.denyAssistant();
      this.ready = false;
      this.settings.collectionConsent = false;
      this.settings.folderCollectionConsent = false;
      this.settings.browserCollectionConsent = false;
      void this.coordinator?.revokeConsent();
    }
    return result;
  }
  async shutdown(): Promise<Result<true>> {
    if (this.stopped) return { ok: true, value: true };
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
    this.closing = true;
    this.invalidateDocuments();
    this.denyAssistant();
    this.preferenceRevision++;
    this.settings.collectionConsent = false;
    this.settings.folderCollectionConsent = false;
    this.settings.browserCollectionConsent = false;
    const revoked = await this.coordinator?.revokeConsent();
    if (revoked && !revoked.ok) return revoked;
    if ((await this.content?.close()) === false)
      return failure(
        "UNAVAILABLE",
        "Content indexing did not confirm shutdown.",
      );
    if ((await this.options.documentProcessor?.stop()) === false)
      return failure(
        "UNAVAILABLE",
        "The document preview process did not confirm shutdown.",
      );
    const browserStopped = await this.browser?.close();
    if (browserStopped && !browserStopped.ok) return browserStopped;
    const recoveryStopped = await this.recovery?.close();
    if (recoveryStopped && !recoveryStopped.ok) return recoveryStopped;
    const assistantStopped = await this.assistant?.close();
    if (assistantStopped && !assistantStopped.ok) return assistantStopped;
    const stopped = this.coordinator
      ? await this.coordinator.shutdown()
      : await this.storage.close();
    if (!stopped.ok) {
      this.fault = stopped.error;
      return stopped;
    }
    this.ready = false;
    this.stopped = true;
    return { ok: true, value: true };
  }
}
