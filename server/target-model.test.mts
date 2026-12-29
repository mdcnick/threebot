import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasProviderReport,
  isModelReadyOnProviders,
  parseModelSelection,
  resolveTargetModel,
  sameTargetModel,
  targetModelError,
  type TargetModelError,
} from "./target-model.mts";
import type { T3ProviderSummary } from "./t3-setup.mts";

const providers: T3ProviderSummary[] = [
  { instanceId: "codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1-sol", isDefault: true }, { slug: "gpt-other" }] },
  { instanceId: "claude", enabled: false, status: "ready", models: [{ slug: "claude-opus-5-5" }] },
  { instanceId: "gemini", enabled: true, status: "unavailable", models: [{ slug: "gemini-4" }] },
  { instanceId: "empty", enabled: true, status: "ready", models: [] },
];

const ready = { instanceId: "codex", model: "gpt-6.1-sol" };
const target = { targetEnvironmentId: "env-air", targetLabel: "Air M5" };

const isTargetError = (code: TargetModelError["code"], extra: Partial<TargetModelError> = {}) =>
  (error: unknown) => {
    const e = error as TargetModelError;
    assert.equal(e.status, 409);
    assert.equal(e.code, code);
    assert.equal(e.targetEnvironmentId, "env-air");
    assert.equal(e.targetLabel, "Air M5");
    for (const [key, value] of Object.entries(extra)) assert.equal((e as any)[key], value);
    return true;
  };

test("parseModelSelection accepts a bounded selection and normalizes options", () => {
  assert.deepEqual(parseModelSelection({ instanceId: " codex ", model: " gpt-6.1-sol ", extra: true }), ready);
  assert.deepEqual(parseModelSelection({
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }, { id: "fast", value: true }],
  }), {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }, { id: "fast", value: true }],
  });
  assert.deepEqual(parseModelSelection({ instanceId: "codex", model: "gpt-6.1-sol", options: null }), ready, "null options is the same as absent");
  assert.equal(parseModelSelection(undefined), undefined);
  assert.equal(parseModelSelection(null), undefined);
});

test("parseModelSelection rejects a malformed explicit selection with 400", () => {
  const invalid: unknown[] = [
    "codex",
    [],
    {},
    { instanceId: "codex" },
    { model: "gpt-6.1-sol" },
    { instanceId: "", model: "gpt-6.1-sol" },
    { instanceId: "codex", model: "   " },
    { instanceId: "codex\u0000", model: "gpt-6.1-sol" },
    { instanceId: "codex", model: "gpt-6.1-sol\n" },
    { instanceId: "codex", model: "x".repeat(300) },
    { instanceId: "codex", model: "gpt-6.1-sol", options: "high" },
    { instanceId: "codex", model: "gpt-6.1-sol", options: [null] },
    { instanceId: "codex", model: "gpt-6.1-sol", options: [{ id: "", value: "high" }] },
    { instanceId: "codex", model: "gpt-6.1-sol", options: [{ id: "effort", value: { nested: true } }] },
    { instanceId: "codex", model: "gpt-6.1-sol", options: [{ id: "effort", value: "high\u0007" }] },
  ];
  for (const raw of invalid) {
    assert.throws(() => parseModelSelection(raw), (error: any) => error.status === 400, `expected 400 for ${JSON.stringify(raw)}`);
  }
});

test("hasProviderReport distinguishes a reported provider list from an old T3 config", () => {
  assert.equal(hasProviderReport({ providers: [] }), true);
  assert.equal(hasProviderReport({ providers }), true);
  assert.equal(hasProviderReport({}), false);
  assert.equal(hasProviderReport({ providers: undefined }), false);
  assert.equal(hasProviderReport({ providers: null }), false);
  assert.equal(hasProviderReport(null), false);
  assert.equal(hasProviderReport(undefined), false);
  assert.equal(hasProviderReport([]), false);
});

test("isModelReadyOnProviders requires an enabled ready provider that lists the exact model", () => {
  assert.equal(isModelReadyOnProviders(ready, providers), true);
  assert.equal(isModelReadyOnProviders({ instanceId: "codex", model: "gpt-other" }, providers), true);
  assert.equal(isModelReadyOnProviders({ instanceId: "codex", model: "missing" }, providers), false);
  assert.equal(isModelReadyOnProviders({ instanceId: "missing", model: "gpt-6.1-sol" }, providers), false);
  assert.equal(isModelReadyOnProviders({ instanceId: "claude", model: "claude-opus-5-5" }, providers), false, "disabled provider");
  assert.equal(isModelReadyOnProviders({ instanceId: "gemini", model: "gemini-4" }, providers), false, "provider not ready");
  assert.equal(isModelReadyOnProviders({ instanceId: "empty", model: "anything" }, providers), false, "no models");
  assert.equal(isModelReadyOnProviders(ready, []), false);
  assert.equal(isModelReadyOnProviders(ready, undefined), false);
  assert.equal(isModelReadyOnProviders(null, providers), false);
});

test("targetModelError builds a structured 409 error", () => {
  const error = targetModelError({
    code: "MODEL_UNAVAILABLE_ON_TARGET",
    message: "Claude isn't available on Air M5.",
    targetEnvironmentId: "env-air",
    targetLabel: "Air M5",
    requestedModel: "claude-opus-5-5",
  });
  assert.ok(error instanceof Error);
  assert.equal(error.status, 409);
  assert.equal(error.code, "MODEL_UNAVAILABLE_ON_TARGET");
  assert.equal(error.targetEnvironmentId, "env-air");
  assert.equal(error.targetLabel, "Air M5");
  assert.equal(error.requestedModel, "claude-opus-5-5");
  assert.equal(error.message, "Claude isn't available on Air M5.");
  const bare = targetModelError({ code: "MODEL_SELECTION_REQUIRED", message: "Pick one." });
  assert.equal(bare.status, 409);
  assert.equal("targetEnvironmentId" in bare, false);
  assert.equal("requestedModel" in bare, false);
});

test("resolveTargetModel validates an explicit selection strictly on the target", () => {
  assert.deepEqual(
    resolveTargetModel({ requested: ready, providers, allowReadyFallback: false, ...target }),
    ready,
  );
  assert.throws(
    () => resolveTargetModel({ requested: { instanceId: "claude", model: "claude-opus-5-5" }, providers, allowReadyFallback: true, ...target }),
    isTargetError("MODEL_UNAVAILABLE_ON_TARGET", { requestedModel: "claude-opus-5-5" }),
  );
  assert.throws(
    () => resolveTargetModel({ requested: { instanceId: "codex", model: "unknown" }, providers: [], allowReadyFallback: true, ...target }),
    isTargetError("NO_READY_MODEL_ON_TARGET"),
  );
  // Old T3 without a provider report cannot prove the model unavailable: keep the explicit choice.
  assert.deepEqual(
    resolveTargetModel({ requested: ready, providers: undefined, allowReadyFallback: false, ...target }),
    ready,
  );
  // Never silently substitute another ready provider when the requested one is unavailable.
  assert.throws(
    () => resolveTargetModel({ requested: { instanceId: "claudeAgent", model: "claude-opus-5-5" }, providers: [providers[0]], allowReadyFallback: true, ...target }),
    (error: any) => error.code === "MODEL_UNAVAILABLE_ON_TARGET",
  );
});

test("resolveTargetModel prefers a ready project default, then the fallback model, then a ready pick", () => {
  const projectDefault = { instanceId: "codex", model: "gpt-other" };
  const fallback = { instanceId: "codex", model: "gpt-6.1-sol" };
  assert.deepEqual(
    resolveTargetModel({ existingProjectDefault: projectDefault, fallbackModel: fallback, providers, allowReadyFallback: true, ...target }),
    projectDefault,
  );
  assert.deepEqual(
    resolveTargetModel({ existingProjectDefault: { instanceId: "claude", model: "claude-opus-5-5" }, fallbackModel: fallback, providers, allowReadyFallback: true, ...target }),
    fallback,
  );
  assert.deepEqual(
    resolveTargetModel({ existingProjectDefault: { model: "missing-instance" }, fallbackModel: { instanceId: "codex", model: "gone" }, providers, allowReadyFallback: true, ...target }),
    ready,
  );
  assert.deepEqual(
    resolveTargetModel({ existingProjectDefault: projectDefault, providers, allowReadyFallback: false, ...target }),
    projectDefault,
    "a ready project default is used for manual failover too",
  );
  assert.throws(
    () => resolveTargetModel({
      existingProjectDefault: { instanceId: "claude", model: "claude-opus-5-5" },
      fallbackModel: { instanceId: "codex", model: "gone" },
      providers,
      allowReadyFallback: false,
      ...target,
    }),
    isTargetError("MODEL_SELECTION_REQUIRED"),
  );
});

test("resolveTargetModel reports NO_READY_MODEL_ON_TARGET before requested or selection errors when the reported target has no ready model", () => {
  const noReady = [providers[1], providers[2], providers[3]];
  for (const list of [[], noReady]) {
    assert.throws(
      () => resolveTargetModel({ requested: ready, providers: list, allowReadyFallback: false, ...target }),
      isTargetError("NO_READY_MODEL_ON_TARGET"),
    );
    assert.throws(
      () => resolveTargetModel({ requested: ready, providers: list, allowReadyFallback: true, ...target }),
      isTargetError("NO_READY_MODEL_ON_TARGET"),
    );
    assert.throws(
      () => resolveTargetModel({ providers: list, allowReadyFallback: false, ...target }),
      isTargetError("NO_READY_MODEL_ON_TARGET"),
    );
    assert.throws(
      () => resolveTargetModel({ existingProjectDefault: ready, providers: list, allowReadyFallback: false, ...target }),
      isTargetError("NO_READY_MODEL_ON_TARGET"),
    );
  }
});

test("resolveTargetModel never invents a model when the target has none ready", () => {
  assert.throws(
    () => resolveTargetModel({ providers: [], allowReadyFallback: true, ...target }),
    isTargetError("NO_READY_MODEL_ON_TARGET"),
  );
  assert.throws(
    () => resolveTargetModel({ providers: providers.slice(1), allowReadyFallback: true, ...target }),
    isTargetError("NO_READY_MODEL_ON_TARGET"),
  );
  assert.throws(
    () => resolveTargetModel({ providers: undefined, allowReadyFallback: true, ...target }),
    isTargetError("NO_READY_MODEL_ON_TARGET"),
  );
  // Manual failover with no known model returns MODEL_SELECTION_REQUIRED even when ready providers exist.
  assert.throws(
    () => resolveTargetModel({ providers, allowReadyFallback: false, ...target }),
    isTargetError("MODEL_SELECTION_REQUIRED"),
  );
});


test("sameTargetModel compares normalized selections and treats malformed stored values as different", () => {
  const base = { instanceId: "codex", model: "gpt-6.1-sol", options: [{ id: "effort", value: "high" }, { id: "fast", value: true }] };
  assert.equal(sameTargetModel({ ...base, options: [{ id: "fast", value: true }, { id: "effort", value: "high" }] }, base), true);
  assert.equal(sameTargetModel({ instanceId: "codex", model: "gpt-other" }, base), false);
  assert.equal(sameTargetModel({ instanceId: "codex", model: "gpt-6.1-sol" }, base), false, "different options differ");
  assert.equal(sameTargetModel({ model: "gpt-6.1-sol" }, base), false, "missing instanceId is malformed");
  assert.equal(sameTargetModel(undefined, base), false);
  assert.equal(sameTargetModel(null, base), false);
});
