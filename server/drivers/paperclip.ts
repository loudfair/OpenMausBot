import type {
  DriverCreateInput,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { createHash } from "node:crypto";
import { z } from "zod";

const DRIVER_KIND = "paperclip";
const DEFAULT_POLL_MS = 900;
const DEFAULT_WAIT_MS = 4 * 60_000;
const TERMINAL = new Set(["done", "cancelled", "blocked"]);

const MODELS = {
  default: "paperclip-chief",
  options: [{ id: "paperclip-chief", label: "Paperclip Chief" }],
};

const CONDUCTOR_CONTRACT = [
  "Conductor contract: You are the sole organisational conductor.",
  "This task bridge is root-only: do not create or delegate child issues until Paperclip's internal bounded-hierarchy policy is installed and independently verified.",
  "Do the work directly or block with the exact missing specialist; never use OpenMaus peer agents.",
  "Completion requires evidence and an independent Reviewer PASS. A failed or cancelled dependency blocks success.",
  "Tier-2 actions remain attended and require Ben's exact approval.",
].join("\n");

const requiredText = z.string().trim().min(1);
const paperclipConfigSchema = z.object({
  baseUrl: requiredText,
  companyId: requiredText,
  // The task-bridge key is scoped to one Paperclip project. Requiring that
  // scope locally keeps an incomplete bridge configuration from falling back
  // to company-wide root creation.
  projectId: requiredText,
  chiefAgentId: requiredText,
  apiKeyEnv: requiredText.default("PAPERCLIP_TASK_BRIDGE_KEY"),
  pollIntervalMs: z.number().finite().positive().default(DEFAULT_POLL_MS),
  maxWaitMs: z.number().finite().positive().default(DEFAULT_WAIT_MS),
});
export type PaperclipConfig = z.output<typeof paperclipConfigSchema>;

const issueCreatedSchema = z.object({ id: requiredText }).passthrough();
const issueStatusSchema = z.object({
  id: z.string().optional(),
  status: z.string().default(""),
  parentId: z.string().nullish(),
  assigneeAgentId: z.string().nullish(),
  originFingerprint: z.string().nullish(),
}).passthrough();
const commentCreatedSchema = z.object({ id: z.string().optional() }).passthrough();
const commentListSchema = z.array(z.object({
  id: z.string().optional(),
  body: z.string().optional(),
  authorAgentId: z.string().nullish(),
}).passthrough());
const agentIdentitySchema = z.object({
  id: requiredText,
  companyId: requiredText,
  keyScope: z.object({ kind: z.literal("task_bridge") }).passthrough(),
}).passthrough();

class PaperclipHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Paperclip HTTP ${status}`);
    this.name = "PaperclipHttpError";
    this.status = status;
  }
}

class PaperclipSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaperclipSetupError";
  }
}

function rootFingerprint(threadId: string): string {
  return `openmaus:${createHash("sha256").update(threadId).digest("hex")}`;
}

function messageMarker(turn: SendTurnInput): string {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ threadId: turn.threadId, text: turn.text, transcript: turn.transcript ?? [] }))
    .digest("hex");
  return `<!-- openmaus-message:${fingerprint} -->`;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- ProviderDriver receives untrusted config; Zod parses it on the next line.
function decodeConfig(raw: unknown): PaperclipConfig {
  const parsedConfig = paperclipConfigSchema.parse(raw ?? {});
  const baseUrl = parsedConfig.baseUrl.replace(/\/+$/, "");
  const parsed = new URL(baseUrl);
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(loopback && parsed.protocol === "http:")) {
    throw new Error("paperclip.baseUrl must use HTTPS (HTTP is allowed only for loopback)");
  }
  return { ...parsedConfig, baseUrl };
}

type ActiveTurn = {
  abort: AbortController;
  issueId: string | null;
  turnId: string;
};

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });
}

export const PaperclipDriver: ProviderDriver<PaperclipConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Paperclip Chief", access: "custom" },
  models: MODELS,
  decodeConfig,
  defaultConfig: () => {
    throw new Error("Paperclip requires a URL, company and Chief agent");
  },

  async create(input: DriverCreateInput<PaperclipConfig>): Promise<ProviderInstance> {
    const config = decodeConfig(input.config);
    const apiKey = input.environment[config.apiKeyEnv] ?? process.env[config.apiKeyEnv] ?? "";
    const listeners = new Set<RuntimeEventListener>();
    const active = new Map<string, ActiveTurn>();
    let identityVerified = false;

    const emit = (event: RuntimeEvent) => {
      for (const listener of listeners) listener(event);
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      providerInstanceId: input.instanceId,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });

    const request = async <T>(
      path: string,
      schema: z.ZodType<T>,
      options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
    ): Promise<T> => {
      const method = options.method ?? "GET";
      const safeToRetry = method === "GET";
      const parentSignal = options.signal ?? new AbortController().signal;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const headers = new Headers({ authorization: `Bearer ${apiKey}`, accept: "application/json" });
          if (options.body !== undefined) headers.set("content-type", "application/json");
          const init: RequestInit = {
            method,
            headers,
            signal: AbortSignal.any([parentSignal, AbortSignal.timeout(15_000)]),
          };
          if (options.body !== undefined) init.body = JSON.stringify(options.body);
          const response = await fetch(`${config.baseUrl}/api${path}`, init);
          if (response.ok) return schema.parse(await response.json());
          const error = new PaperclipHttpError(response.status);
          const transient = response.status === 429 || response.status >= 500;
          if (!safeToRetry || !transient || attempt === 2) throw error;
        } catch (error) {
          if (parentSignal.aborted) throw error;
          const status = error instanceof PaperclipHttpError ? error.status : undefined;
          const transient = error instanceof TypeError || status === 429 || (status !== undefined && status >= 500);
          if (!safeToRetry || !transient || attempt === 2) throw error;
        }
        await wait(config.pollIntervalMs, parentSignal);
      }
      throw new Error("Paperclip request exhausted retries");
    };

    const verifyIdentity = async (signal: AbortSignal) => {
      if (identityVerified) return;
      let identity: z.output<typeof agentIdentitySchema>;
      try {
        identity = await request("/agents/me", agentIdentitySchema, { signal });
      } catch (error) {
        if (error instanceof PaperclipHttpError) throw error;
        throw new PaperclipSetupError("Paperclip key must be a scoped task-bridge key for the configured Chief");
      }
      if (identity.id !== config.chiefAgentId || identity.companyId !== config.companyId) {
        throw new PaperclipSetupError("Paperclip task-bridge key does not belong to the configured Chief and company");
      }
      identityVerified = true;
    };

    const cancelIssue = async (issueId: string) => {
      await request(`/issues/${encodeURIComponent(issueId)}`, issueStatusSchema, {
        method: "PATCH",
        body: { status: "cancelled" },
      });
      const confirmed = await request(`/issues/${encodeURIComponent(issueId)}`, issueStatusSchema);
      if (confirmed.status !== "cancelled") throw new Error(`Paperclip did not confirm cancellation for ${issueId}`);
    };

    const finalComment = async (issueId: string, afterCommentId: string | null, signal: AbortSignal) => {
      const query = afterCommentId
        ? `?after=${encodeURIComponent(afterCommentId)}&order=asc&limit=50`
        : "?order=desc&limit=50";
      const comments = await request(`/issues/${encodeURIComponent(issueId)}/comments${query}`, commentListSchema, { signal });
      const chiefComments = comments.filter((comment) => comment.authorAgentId === config.chiefAgentId);
      const comment = afterCommentId ? chiefComments.at(-1) : chiefComments[0];
      return comment?.body?.trim() ?? "";
    };

    const ensureFollowup = async (issueId: string, turn: SendTurnInput, signal: AbortSignal) => {
      const marker = messageMarker(turn);
      const comments = await request(
        `/issues/${encodeURIComponent(issueId)}/comments?order=desc&limit=200`,
        commentListSchema,
        { signal },
      );
      const existing = comments.find((comment) => comment.body?.includes(marker));
      if (existing?.id) return existing.id;
      const comment = await request(`/issues/${encodeURIComponent(issueId)}/comments`, commentCreatedSchema, {
        method: "POST",
        body: { body: `${turn.text}\n\n${marker}`, resume: true },
        signal,
      });
      return comment.id ?? null;
    };

    const sendTurn = async (turn: SendTurnInput) => {
      if (!apiKey) throw new Error(`no Paperclip task-bridge key — set ${config.apiKeyEnv}`);
      if (active.has(turn.threadId)) throw new Error("a turn is already running on this thread");
      const turnId = newId();
      const abort = new AbortController();
      const current: ActiveTurn = { abort, issueId: null, turnId };
      active.set(turn.threadId, current);
      emit({ ...base(turn.threadId, turnId), type: "turn.started" });

      (async () => {
        let userCommentId: string | null = null;
        try {
          await verifyIdentity(abort.signal);
          const parsedCursor = z.string().trim().min(1).safeParse(turn.resumeCursor);
          const resumedIssueId = parsedCursor.success ? parsedCursor.data : null;
          if (resumedIssueId) {
            current.issueId = resumedIssueId;
            userCommentId = await ensureFollowup(resumedIssueId, turn, abort.signal);
          } else {
            const fingerprint = rootFingerprint(turn.threadId);
            const body = {
              title: turn.text.trim().slice(0, 120) || "OpenMaus request",
              description: `${CONDUCTOR_CONTRACT}\n\nUser request:\n${turn.text}`,
              status: "todo",
              assigneeAgentId: config.chiefAgentId,
              originKind: "openmaus",
              originId: turn.threadId,
              originFingerprint: fingerprint,
              idempotencyKey: fingerprint,
            };
            Object.assign(body, { projectId: config.projectId });
            const issue = await request(`/companies/${encodeURIComponent(config.companyId)}/issues`, issueCreatedSchema, {
              method: "POST",
              body,
              signal: abort.signal,
            });
            if (!issue?.id) throw new Error("Paperclip created an issue without an id");
            current.issueId = issue.id;
          }

          emit({
            ...base(turn.threadId, turnId),
            type: "session.started",
            sessionId: current.issueId,
            model: MODELS.default,
          });

          const deadline = Date.now() + config.maxWaitMs;
          let status = "";
          while (!TERMINAL.has(status)) {
            if (Date.now() >= deadline) {
              await cancelIssue(current.issueId);
              throw new Error("Paperclip turn timed out while waiting for the Chief; root issue cancelled");
            }
            const issue = await request(`/issues/${encodeURIComponent(current.issueId)}`, issueStatusSchema, {
              signal: abort.signal,
            });
            status = issue.status;
            if (!TERMINAL.has(status)) await wait(config.pollIntervalMs, abort.signal);
          }

          if (status !== "done") throw new Error(`Paperclip issue ended ${status}`);
          const text = await finalComment(current.issueId, userCommentId, abort.signal);
          if (!text) throw new Error("Paperclip completed without a final Chief comment");
          emit({ ...base(turn.threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: text });
          emit({ ...base(turn.threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
          active.delete(turn.threadId);
          emit({ ...base(turn.threadId, turnId), type: "turn.completed", ok: true, stopReason: null, cost: null });
        } catch (error) {
          active.delete(turn.threadId);
          const aborted = (error instanceof Error && error.name === "AbortError") || abort.signal.aborted;
          if (!aborted) {
            const status = error instanceof PaperclipHttpError ? error.status : undefined;
            const runtimeError: RuntimeEvent = {
              ...base(turn.threadId, turnId),
              type: "runtime.error",
              message: error instanceof Error ? error.message : "Paperclip turn failed",
              setup: status === 401 || status === 403 || error instanceof PaperclipSetupError,
            };
            emit(runtimeError);
          }
          emit({
            ...base(turn.threadId, turnId),
            type: "turn.completed",
            ok: false,
            stopReason: aborted ? "interrupted" : "error",
            cost: null,
          });
        }
      })();

      return { turnId };
    };

    const interruptTurn = async (threadId: string) => {
      const running = active.get(threadId);
      if (!running) return;
      if (running.issueId) {
        await cancelIssue(running.issueId);
      }
      running.abort.abort();
    };

    const snapshot = async (): Promise<ProviderSnapshot> => {
      if (!apiKey) return { state: "unavailable", reason: "Paperclip task-bridge key is not configured", authenticated: false };
      try {
        await verifyIdentity(new AbortController().signal);
        return { state: "available", authenticated: true, version: null };
      } catch (error) {
        return { state: "unavailable", reason: error instanceof Error ? error.message : "Paperclip unavailable" };
      }
    };

    return {
      instanceId: input.instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      models: MODELS,
      snapshot,
      adapter: {
        provider: DRIVER_KIND,
        capabilities: { sessionModelSwitch: "unsupported" },
        sendTurn,
        interruptTurn,
        respondToRequest: async () => "unavailable" as const,
        hasSession: (threadId) => active.has(threadId),
        stopAll: async () => {
          await Promise.all([...active.keys()].map((threadId) => interruptTurn(threadId)));
        },
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      dispose: async () => {
        await Promise.all([...active.keys()].map((threadId) => interruptTurn(threadId)));
        listeners.clear();
      },
    };
  },
};
