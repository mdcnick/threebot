// A synthetic T3 Code 0.1.15 provider sign-in, for tests: no live account, no socket. It answers
// `provider.auth.*` the way `packages/provider-core/src/server/providerAuthFlow.ts` does (one flow per
// instance, state as `ProviderAuthState`, interactions published over `provider.auth.subscribe`), and
// refuses `provider.install.list`, which that T3 doesn't have.
import type { T3Call, T3Stream } from "../server/t3-extended-rpc.mts";

export type FakeInteraction =
  | { type: "browser"; id: string; url: string; requiresConsent: boolean; acceptsCallback?: boolean; callbackKind?: "url" | "code" }
  | { type: "deviceCode"; id: string; url: string; userCode: string }
  | { type: "terminal"; id: string; output: string; outputOffset?: number }
  | { type: "credentials"; id: string; fields: Array<{ name: string; label: string; secret: boolean }> };
export type FakeMethod = { id: string; name: string; description: string | null; type: "agent" | "terminal" | "credentials"; accountEmail?: string };
export type FakeAuthState = {
  instanceId: string;
  phase: "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled";
  flowId: string | null;
  authorizationUrl: string | null;
  expiresAt: string | null;
  message: string | null;
  methods?: FakeMethod[];
  interaction?: FakeInteraction | null;
  credentialOwner?: "provider" | "t3";
};
/** What a test's `onRespond` can make T3 do. */
export type FakeControls = {
  state(instanceId: string): FakeAuthState;
  interact(instanceId: string, interaction: FakeInteraction): FakeAuthState;
  verifying(instanceId: string): FakeAuthState;
  succeed(instanceId: string, accountEmail?: string): FakeAuthState;
  fail(instanceId: string, message: string): FakeAuthState;
};
export type Answer = { type: "browser"; action: "accept" | "decline" } | { type: "terminal"; data: string } | { type: "credentials"; values: Record<string, string> };

/** How server/t3rpc.mts reports an Effect RPC failure: the cause as JSON in the message, and as `cause`. */
export function rpcFailure(error: Record<string, unknown>): Error {
  const cause = [{ _tag: "Fail", error }];
  return Object.assign(new Error(JSON.stringify(error)), { cause });
}
export const setupError = (instanceId: string, operation: string, detail: string) =>
  rpcFailure({ _tag: "ProviderSetupError", instanceId, operation, detail });
const unknownTag = (tag: string) =>
  Object.assign(new Error(`defect: "Unknown request tag: ${tag}"`), { cause: [{ _tag: "Die", defect: `Unknown request tag: ${tag}` }] });

export function createFakeT3ProviderAuth(options: {
  methods?: Record<string, FakeMethod[]>;
  /** Instances T3 has but can't sign in to (no auth controller). */
  noSignIn?: string[];
  /** What T3 does with an answer. Default: credentials and terminal lines verify, then succeed. */
  onRespond?: (instanceId: string, answer: Answer, fake: FakeControls) => void;
} = {}) {
  const sent: Array<[string, Record<string, unknown>]> = [];
  const states = new Map<string, FakeAuthState>();
  const listeners = new Map<string, Set<(item: unknown) => void>>();
  let flows = 0;
  let cancelledStreams = 0;

  const methodsOf = (instanceId: string): FakeMethod[] => options.methods?.[instanceId] ?? [{ id: "default", name: "Account", description: null, type: "agent" }];
  const stateOf = (instanceId: string): FakeAuthState => states.get(instanceId)
    ?? { instanceId, phase: "idle", flowId: null, authorizationUrl: null, expiresAt: null, message: null, interaction: null, credentialOwner: "provider" };

  function publish(instanceId: string, patch: Partial<FakeAuthState>): FakeAuthState {
    const next = { ...stateOf(instanceId), ...patch };
    states.set(instanceId, next);
    for (const listener of listeners.get(instanceId) ?? []) listener(structuredClone(next));
    return next;
  }
  const requireFlow = (instanceId: string, flowId: unknown, operation: string) => {
    const state = stateOf(instanceId);
    if (!state.flowId || state.flowId !== flowId || !["starting", "waiting", "verifying"].includes(state.phase)) {
      throw setupError(instanceId, operation, "This sign-in is no longer available. Start again.");
    }
    return state;
  };

  const fake = {
    sent,
    get cancelledStreams() { return cancelledStreams; },
    state: (instanceId: string) => stateOf(instanceId),
    publish,
    /** T3 asks the user for something. */
    interact(instanceId: string, interaction: FakeInteraction) {
      return publish(instanceId, {
        phase: "waiting", interaction,
        authorizationUrl: interaction.type === "browser" || interaction.type === "deviceCode" ? interaction.url : null,
        message: "Complete sign-in to continue.",
      });
    },
    verifying: (instanceId: string) => publish(instanceId, { phase: "verifying", interaction: null, authorizationUrl: null, message: "Checking provider sign-in." }),
    succeed: (instanceId: string, accountEmail?: string) => publish(instanceId, {
      phase: "succeeded", interaction: null, authorizationUrl: null, expiresAt: null, message: "Sign-in complete.",
      methods: methodsOf(instanceId).map((method, index) => index === 0 && accountEmail ? { ...method, accountEmail } : method),
    }),
    fail: (instanceId: string, message: string) => publish(instanceId, { phase: "failed", interaction: null, authorizationUrl: null, expiresAt: null, message }),
    /** A flow some other client started on the same instance. */
    otherFlow: (instanceId: string) => publish(instanceId, { phase: "waiting", flowId: "someone-elses-flow", interaction: { type: "credentials", id: "x", fields: [{ name: "apiKey", label: "Key", secret: true }] } }),
  };

  const defaultRespond = (instanceId: string, answer: Answer, self: FakeControls) => {
    if (answer.type === "credentials") { self.verifying(instanceId); self.succeed(instanceId); }
    if (answer.type === "terminal") {
      const current = stateOf(instanceId).interaction;
      if (current?.type === "terminal") self.interact(instanceId, { ...current, output: `${current.output}${answer.data.replace(/\r$/, "\n")}` });
    }
  };

  const call: T3Call = async (tag, payload) => {
    const input = payload as Record<string, unknown>;
    sent.push([tag, structuredClone(input)]);
    const instanceId = String(input.instanceId ?? "");
    switch (tag) {
      case "provider.auth.start": {
        if (options.noSignIn?.includes(instanceId)) throw setupError(instanceId, "start", "This provider does not support sign-in in T3 Code.");
        const current = stateOf(instanceId);
        if (current.flowId && ["starting", "waiting", "verifying"].includes(current.phase)) return structuredClone(current);
        const methods = methodsOf(instanceId);
        if (typeof input.methodId === "string" && !methods.some((method) => method.id === input.methodId)) {
          throw setupError(instanceId, "start", "The provider did not advertise this sign-in method.");
        }
        flows++;
        return structuredClone(publish(instanceId, {
          phase: "starting", flowId: `flow-${flows}`, methods, interaction: null, authorizationUrl: null,
          expiresAt: new Date(Date.UTC(2030, 0, 1)).toISOString(), message: "Starting sign-in.",
        }));
      }
      case "provider.auth.respond": {
        const state = requireFlow(instanceId, input.flowId, "respond");
        const response = input.response as Answer;
        if (!state.interaction || state.interaction.id !== input.interactionId || state.interaction.type !== response?.type) {
          throw setupError(instanceId, "respond", "This sign-in interaction is no longer available.");
        }
        (options.onRespond ?? defaultRespond)(instanceId, response, fake);
        return structuredClone(stateOf(instanceId));
      }
      case "provider.auth.complete": {
        const state = requireFlow(instanceId, input.flowId, "complete");
        if (state.phase !== "waiting" || state.interaction?.type !== "browser" || !state.interaction.acceptsCallback) {
          throw setupError(instanceId, "complete", "This sign-in does not accept a redirect URL.");
        }
        return structuredClone(fake.verifying(instanceId));
      }
      case "provider.auth.cancel": {
        requireFlow(instanceId, input.flowId, "cancel");
        return structuredClone(publish(instanceId, { phase: "cancelled", interaction: null, authorizationUrl: null, expiresAt: null, message: "Sign-in cancelled." }));
      }
      default:
        throw unknownTag(tag);
    }
  };

  const stream: T3Stream = async (tag, payload, onItem) => {
    const instanceId = String((payload as Record<string, unknown>).instanceId ?? "");
    sent.push([tag, structuredClone(payload as Record<string, unknown>)]);
    if (tag !== "provider.auth.subscribe") throw unknownTag(tag);
    const set = listeners.get(instanceId) ?? new Set();
    listeners.set(instanceId, set);
    set.add(onItem);
    // T3's subscription opens with the instance's current state.
    queueMicrotask(() => { if (set.has(onItem)) onItem(structuredClone(stateOf(instanceId))); });
    let finish: () => void = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });
    return { done, cancel: () => { if (set.delete(onItem)) cancelledStreams++; finish(); } };
  };

  return Object.assign(fake, { call, stream });
}
export type FakeT3ProviderAuth = ReturnType<typeof createFakeT3ProviderAuth>;
