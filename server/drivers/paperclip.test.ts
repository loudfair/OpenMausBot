import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import type { ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { PaperclipDriver } from "./paperclip.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("PaperclipDriver", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    vi.unstubAllGlobals();
  });

  const create = async (
    fetchImpl: typeof fetch,
    options: { identity?: unknown; maxWaitMs?: number } = {},
  ) => {
    const identity = options.identity ?? {
      id: "chief-1",
      companyId: "company-1",
      keyScope: { kind: "task_bridge" },
    };
    vi.stubGlobal("fetch", vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/agents/me")) return json(identity);
      return fetchImpl(input, init);
    }));
    instance = await PaperclipDriver.create({
      instanceId: "paperclip-test",
      displayName: "Paperclip Chief",
      environment: { PAPERCLIP_TASK_BRIDGE_KEY: "secret-never-log" },
      enabled: true,
      config: {
        baseUrl: "https://paperclip.example.test",
        companyId: "company-1",
        projectId: "project-1",
        chiefAgentId: "chief-1",
        apiKeyEnv: "PAPERCLIP_TASK_BRIDGE_KEY",
        pollIntervalMs: 1,
        maxWaitMs: options.maxWaitMs ?? 200,
      },
    });
    recorder = recordEvents(instance.adapter);
  };

  it("creates one Chief-assigned issue and emits its terminal reply once", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let issueReads = 0;
    await create(vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/companies/company-1/issues")) {
        return json({ id: "issue-1", status: "todo" });
      }
      if (url.endsWith("/api/issues/issue-1")) {
        issueReads += 1;
        return json({ id: "issue-1", status: issueReads > 1 ? "done" : "in_progress" });
      }
      if (url.includes("/api/issues/issue-1/comments")) {
        return json([{ id: "comment-1", body: "Decision: finished", authorAgentId: "chief-1", createdAt: "2026-08-21T00:00:00Z" }]);
      }
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Build the bridge" });
    await recorder!.until((event) => event.type === "turn.completed");

    const createCall = calls.find((call) => call.url.endsWith("/api/companies/company-1/issues"));
    const body = JSON.parse(String(createCall?.init?.body));
    expect(body).toMatchObject({
      assigneeAgentId: "chief-1",
      projectId: "project-1",
      status: "todo",
      originKind: "openmaus",
    });
    expect(body.originFingerprint).toMatch(/^openmaus:[a-f0-9]{64}$/);
    expect(body.idempotencyKey).toBe(body.originFingerprint);
    expect(body.description).toContain("sole organisational conductor");
    expect(body.description).toContain("root-only");
    expect(body.description).toContain("User request:\nBuild the bridge");
    expect(calls.filter((call) => call.url.endsWith("/api/companies/company-1/issues"))).toHaveLength(1);
    expect(calls.some((call) => call.url.includes("/issues?"))).toBe(false);
    expect(new Headers(createCall?.init?.headers).get("authorization")).toBe("Bearer secret-never-log");
    expect(recorder!.events.find((event) => event.type === "session.started")).toMatchObject({ sessionId: "issue-1" });
    expect(recorder!.events.filter((event) => event.type === "item.completed")).toEqual([
      expect.objectContaining({ itemType: "assistant_text", text: "Decision: finished" }),
    ]);
    expect(recorder!.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    expect(JSON.stringify(recorder!.events)).not.toContain("secret-never-log");
  });

  it("posts a follow-up to the same issue instead of creating another", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    await create(vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/issues/issue-1/comments") && init?.method === "POST") return json({ id: "user-comment" });
      if (url.endsWith("/api/issues/issue-1")) return json({ id: "issue-1", status: "done" });
      if (url.includes("/api/issues/issue-1/comments")) {
        return json([{ id: "reply-2", body: "Follow-up complete", authorAgentId: "chief-1", createdAt: "2026-08-21T00:01:00Z" }]);
      }
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Continue", resumeCursor: "issue-1" });
    await recorder!.until((event) => event.type === "turn.completed");

    expect(calls.some((call) => call.url.includes("/companies/company-1/issues"))).toBe(false);
    const comment = calls.find((call) => call.url.endsWith("/api/issues/issue-1/comments") && call.init?.method === "POST");
    expect(JSON.parse(String(comment?.init?.body))).toMatchObject({
      body: expect.stringContaining("Continue"),
      resume: true,
    });
  });

  it("does not duplicate a follow-up after a restart", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ threadId: "thread-1", text: "Continue", transcript: [] }))
      .digest("hex");
    let commentReads = 0;
    await create(vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/issues/issue-1")) return json({ id: "issue-1", status: "done" });
      if (url.includes("/api/issues/issue-1/comments")) {
        commentReads += 1;
        if (commentReads === 1) {
          return json([{ id: "user-comment", body: `Continue\n\n<!-- openmaus-message:${fingerprint} -->` }]);
        }
        return json([{ id: "chief-reply", body: "Recovered reply", authorAgentId: "chief-1" }]);
      }
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Continue", resumeCursor: "issue-1" });
    await recorder!.until((event) => event.type === "turn.completed");

    expect(calls.some((call) => call.init?.method === "POST")).toBe(false);
    expect(recorder!.events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Recovered reply" });
  });

  it("fails closed on authentication errors without retrying or leaking the key", async () => {
    const fetchImpl = vi.fn(async () => json({ error: "unauthorised" }, 401));
    await create(fetchImpl as typeof fetch, { identity: { error: "unauthorised" } });

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Do not duplicate" });
    await recorder!.until((event) => event.type === "turn.completed");

    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    const error = recorder!.events.find((event) => event.type === "runtime.error");
    expect(error).toMatchObject({ type: "runtime.error", setup: true });
    expect(JSON.stringify(error)).not.toContain("secret-never-log");
    expect(recorder!.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });

  it("retries a transient read without repeating the issue creation", async () => {
    let reads = 0;
    const calls: string[] = [];
    await create(vi.fn(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/companies/company-1/issues")) return json({ id: "issue-1" });
      if (url.endsWith("/api/issues/issue-1")) {
        reads += 1;
        return reads === 1 ? json({ error: "temporary" }, 503) : json({ id: "issue-1", status: "done" });
      }
      if (url.includes("/api/issues/issue-1/comments")) return json([{ id: "reply", body: "Recovered", authorAgentId: "chief-1" }]);
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Retry safely" });
    await recorder!.until((event) => event.type === "turn.completed");

    expect(calls.filter((url) => url.endsWith("/api/companies/company-1/issues"))).toHaveLength(1);
    expect(reads).toBe(2);
    expect(recorder!.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("rejects a key that is not the exact Chief task-bridge identity", async () => {
    const fetchImpl = vi.fn(async () => json({ error: "unexpected" }, 404));
    await create(fetchImpl as typeof fetch, {
      identity: { id: "worker-1", companyId: "company-1", keyScope: { kind: "agent" } },
    });

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Do not route" });
    await recorder!.until((event) => event.type === "turn.completed");

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(recorder!.events.find((event) => event.type === "runtime.error")).toMatchObject({ setup: true });
  });

  it("uses Paperclip's idempotency key to reattach the stable root after a restart", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const existing = {
      id: "issue-existing",
      status: "done",
      originFingerprint: "openmaus:4b0a5fefc328e6b9257bc535e3c5d26fec36b52f92e277618bf5b30fc3885e58",
      assigneeAgentId: "chief-1",
    };
    await create(vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/companies/company-1/issues") && init?.method === "POST") return json(existing);
      if (url.endsWith("/api/issues/issue-existing")) return json(existing);
      if (url.includes("/api/issues/issue-existing/comments")) {
        return json([{ id: "reply", body: "Already completed", authorAgentId: "chief-1" }]);
      }
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Build once" });
    await recorder!.until((event) => event.type === "turn.completed");

    const creates = calls.filter((call) => call.url.endsWith("/api/companies/company-1/issues") && call.init?.method === "POST");
    expect(creates).toHaveLength(1);
    expect(JSON.parse(String(creates[0]?.init?.body)).idempotencyKey).toBe(existing.originFingerprint);
    expect(recorder!.events.find((event) => event.type === "session.started")).toMatchObject({ sessionId: "issue-existing" });
  });

  it("surfaces only the configured Chief's terminal comment", async () => {
    await create(vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/companies/company-1/issues")) return json({ id: "issue-1" });
      if (url.endsWith("/api/issues/issue-1")) return json({ id: "issue-1", status: "done" });
      if (url.includes("/api/issues/issue-1/comments")) {
        return json([
          { id: "chief", body: "Chief decision", authorAgentId: "chief-1" },
          { id: "worker", body: "Unverified worker claim", authorAgentId: "worker-1" },
        ]);
      }
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Report" });
    await recorder!.until((event) => event.type === "turn.completed");

    expect(recorder!.events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Chief decision" });
    expect(JSON.stringify(recorder!.events)).not.toContain("Unverified worker claim");
  });

  it("does not expose OpenMaus peer-agent tooling to the Paperclip transport", async () => {
    await create(vi.fn(async () => json({ error: "unused" }, 404)) as typeof fetch);
    expect(instance!.adapter.capabilities.agentsMcp).not.toBe(true);
    expect(PaperclipDriver.metadata.supportsMultipleInstances).not.toBe(true);
  });

  it("fails setup when the root bridge has no project scope", async () => {
    await expect(PaperclipDriver.create({
      instanceId: "paperclip-no-project",
      displayName: "Paperclip Chief",
      environment: { PAPERCLIP_TASK_BRIDGE_KEY: "secret-never-log" },
      enabled: true,
      config: {
        baseUrl: "https://paperclip.example.test",
        companyId: "company-1",
        chiefAgentId: "chief-1",
      },
    })).rejects.toThrow();
  });

  it("cancels the scoped issue and never creates agents", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let releaseRead: (() => void) | undefined;
    let cancelled = false;
    await create(vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/companies/company-1/issues")) return json({ id: "issue-1", status: "todo" });
      if (url.includes("/api/companies/company-1/issues?") && init?.method !== "POST") return json([]);
      if (url.endsWith("/api/issues/issue-1") && init?.method === "PATCH") {
        cancelled = true;
        return json({ id: "issue-1", status: "cancelled" });
      }
      if (url.endsWith("/api/issues/issue-1")) {
        if (cancelled) return json({ id: "issue-1", status: "cancelled" });
        await new Promise<void>((resolve) => { releaseRead = resolve; });
        return json({ id: "issue-1", status: "in_progress" });
      }
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Start" });
    await vi.waitFor(() => expect(calls.some((call) => call.url.endsWith("/api/issues/issue-1"))).toBe(true));
    await instance!.adapter.interruptTurn("thread-1");
    releaseRead?.();
    await recorder!.until((event) => event.type === "turn.completed");

    const cancel = calls.find((call) => call.url.endsWith("/api/issues/issue-1") && call.init?.method === "PATCH");
    expect(JSON.parse(String(cancel?.init?.body))).toEqual({ status: "cancelled" });
    expect(calls.some((call) => call.url.includes("/agents") && call.init?.method === "POST")).toBe(false);
    expect(recorder!.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "interrupted" });
  });

  it("rejects interruption when Paperclip does not confirm cancellation", async () => {
    const calls: string[] = [];
    let cancelAttempts = 0;
    let cancelled = false;
    await create(vi.fn(async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/companies/company-1/issues") && init?.method === "POST") return json({ id: "issue-1" });
      if (url.endsWith("/api/issues/issue-1") && init?.method === "PATCH") {
        cancelAttempts += 1;
        if (cancelAttempts === 1) return json({ error: "cancel failed" }, 503);
        cancelled = true;
        return json({ id: "issue-1", status: "cancelled" });
      }
      if (url.endsWith("/api/issues/issue-1")) return json({ id: "issue-1", status: cancelled ? "cancelled" : "in_progress" });
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch);

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Start" });
    await vi.waitFor(() => expect(calls.some((url) => url.endsWith("/api/issues/issue-1"))).toBe(true));
    await expect(instance!.adapter.interruptTurn("thread-1")).rejects.toThrow("Paperclip HTTP 503");
    expect(instance!.adapter.hasSession("thread-1")).toBe(true);
  });

  it("cancels the root issue when the Chief times out", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let cancelled = false;
    await create(vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/companies/company-1/issues") && init?.method === "POST") return json({ id: "issue-1" });
      if (url.endsWith("/api/issues/issue-1") && init?.method === "PATCH") {
        cancelled = true;
        return json({ id: "issue-1", status: "cancelled" });
      }
      if (url.endsWith("/api/issues/issue-1")) return json({ id: "issue-1", status: cancelled ? "cancelled" : "in_progress" });
      return json({ error: "unexpected" }, 404);
    }) as typeof fetch, { maxWaitMs: 5 });

    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Do not hang" });
    await recorder!.until((event) => event.type === "turn.completed");

    expect(calls.some((call) => call.url.endsWith("/api/issues/issue-1") && call.init?.method === "PATCH")).toBe(true);
    expect(recorder!.events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: "Paperclip turn timed out while waiting for the Chief; root issue cancelled",
    });
  });
});
