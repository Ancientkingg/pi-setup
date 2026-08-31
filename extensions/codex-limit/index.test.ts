import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
// @ts-ignore Node's strip-types runner loads the TypeScript source entry directly.
import extension from "./index.ts";

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function createContext() {
  let active = true;
  let staleAccesses = 0;
  let statusUpdates = 0;

  const context = {
    get hasUI() {
      if (!active) {
        staleAccesses += 1;
        throw new Error("stale context");
      }
      return true;
    },
    get model() {
      return { provider: "openai-codex" };
    },
    get modelRegistry() {
      return {
        isUsingOAuth: () => true,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "token" }),
      };
    },
    ui: {
      setWidget: () => {},
      setStatus: () => {
        statusUpdates += 1;
      },
      theme: { fg: (_color: string, text: string) => text },
    },
    invalidate() {
      active = false;
    },
    get staleAccesses() {
      return staleAccesses;
    },
    get statusUpdates() {
      return statusUpdates;
    },
  };

  return context;
}

async function runShutdownDuringRefresh(finishFetch: (response: Deferred<Response>) => void) {
  const response = deferred<Response>();
  let fetchStarted!: () => void;
  const fetchReady = new Promise<void>((resolve) => {
    fetchStarted = resolve;
  });
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async () => {
    fetchStarted();
    return response.promise;
  };

  try {
    const handlers = new Map<
      string,
      (event: unknown, context: ReturnType<typeof createContext>) => void
    >();
    const pi = {
      on(
        event: string,
        handler: (event: unknown, context: ReturnType<typeof createContext>) => void,
      ) {
        handlers.set(event, handler);
      },
      registerCommand() {},
      exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    };
    const context = createContext();

    extension(pi as unknown as ExtensionAPI);
    handlers.get("session_start")?.({}, context);
    await fetchReady;

    handlers.get("session_shutdown")?.({}, context);
    context.invalidate();
    finishFetch(response);

    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(context.staleAccesses, 0);
    assert.equal(context.statusUpdates, 0);
    assert.equal(globalThis.piCodexLimit, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("ignores a successful refresh that finishes after session shutdown", async () => {
  await runShutdownDuringRefresh((response) => {
    response.resolve({
      ok: true,
      json: async () => ({
        rate_limit: {
          primary_window: {
            used_percent: 25,
            limit_window_seconds: 5 * 60 * 60,
          },
        },
      }),
    } as Response);
  });
});

test("ignores a failed refresh that finishes after session shutdown", async () => {
  await runShutdownDuringRefresh((response) => {
    response.reject(new Error("network failure"));
  });
});
