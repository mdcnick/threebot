// Scripted protocol fixtures, never an agent runner or a real T3 connection.
// Shapes follow runtime-cards.test.mts, bot-messages.test.mts and the installed
// T3 OrchestrationV2RuntimeRequest, ProviderApprovalDecision and
// SecretRequestAnswerInput contracts.
import { RICH_MESSAGES } from './fixture-rich-content.mts';

// Loose shapes of the fake T3 records the fixtures build and mutate. Only the fields
// the fixtures read are named; the rest pass through as plain JSON.
export type FixtureModel = { instanceId: string; model: string };
export type FixtureSample = { slug: string; name: string; shape: string; color: string; primary: boolean; pinned?: boolean; section?: string };
export type FixtureOption = { label: string; value?: string; description?: string };
export type FixtureQuestion = {
  id: string; question: string; header?: string; options: FixtureOption[];
  allowCustomAnswer?: boolean; multiSelect?: boolean; initialAnswer?: string;
};
export type FixtureApprovalOption = { decision: string; label: string; warning?: string };
export interface FixtureItem {
  id: string; threadId: string; ordinal: number; type: string; status: string; runId: string | null;
  startedAt: string; completedAt: string | null; updatedAt: string; title?: string | null; parentItemId?: string | null;
  text?: string; nodeId?: string | null; secretStatus?: string; questions?: FixtureQuestion[]; options?: FixtureApprovalOption[];
  questionAnswer?: unknown; fields?: { name: string; label: string; placeholder?: string; secret?: boolean }[];
  [key: string]: unknown;
}
export type FixtureRequest = {
  id: string; nodeId?: string | null; providerTurnId?: null; nativeRequestRef?: null; kind: string; status: string;
  responseCapability: { type: string; providerSessionId?: string }; createdAt: string; resolvedAt: string | null;
  decision?: string; answers?: Record<string, string | string[]>;
};
export interface FixtureThread {
  id: string; projectId: string; title: string; status: string; activeRunId: string | null; latestRunId: string | null;
  modelSelection: FixtureModel; runtimeMode: string; pendingRuntimeRequest: { id: string; kind: string; blocking: boolean; userOnly?: boolean } | null;
  latestVisibleMessage: null; latestRunCompletedAt: string | null; latestUserMessageAt: string | null;
  /** The last message a person wrote; null when only routines or agents wrote. T3 0.1.6+. */
  latestUserAuthoredMessageAt?: string | null; createdBy?: string; worktreePath?: string | null;
  lineage: { parentThreadId: string | null; relationshipToParent: string | null; rootThreadId: string; sideChat?: boolean; workflowStep?: boolean };
  archivedAt: string | null; settledOverride: string | null; settledAt: string | null; unsettledAt: string | null;
  snoozedUntil: string | null; autoSettleDisabledAt: string | null; lastVisitedAt: string; createdAt: string; updatedAt: string;
  activityRunStatus?: string | null; latestRunStartedAt?: string;
  /** T3 Code 0.1.16+ Thread groups: shells carry it whatever the machine's setting is; clients hide it while off. */
  group?: FixtureThreadGroup | null;
  delegatedFrom?: { environmentId: string; threadId: string };
  /** T3 Code's move to another machine (t3_thread_handoff), as its shell reports it. */
  handoff?: { state: string; handoffId: string; environmentId: string; label: string; threadId?: string; lastError?: string } | null;
  pullRequests?: { host: string; repository: string; number: number; url: string; source: string; snapshot: { state: string; title: string }; watch: null }[];
}
export type FixtureRun = {
  id: string; threadId?: string; userMessageId?: string; ordinal: number; status: string; requestedAt: string; startedAt: string;
  completedAt: string | null; modelSelection: FixtureModel;
};
export type FixtureProject = {
  id: string; title: string; workspaceRoot: string; defaultModelSelection: FixtureModel; createdAt: string; updatedAt: string;
  archivedAt?: string | null; faviconPath?: unknown; projectIcon?: unknown;
};
export type FixtureResponse = { error?: string | { _tag: 'ProviderMcpSignInError'; server: string; detail: string }; ok?: boolean; value?: unknown; tasks?: boolean };
/** A scripted scenario's runtime-request handlers, as the fake T3 server calls them. */
export interface FixtureInteractions {
  requests: Map<string, FixtureRequest[]>;
  inspect(): unknown;
  // Fixture control body and RPC payloads are untyped JSON from the client.
  armFailure(body: any): boolean;
  respond(tag: string, payload: any, context?: { publish?: () => void }): FixtureResponse | null;
  /** After a message lands in a thread (the avatars scenario answers drawing requests). */
  afterMessage?(thread: FixtureThread, text: string, publish: () => void): void;
  capabilities?: Record<string, boolean>;
}
type LandingEntry = {
  type: string; at: string; text?: string; requestId?: string; questions?: FixtureQuestion[];
  title?: string; childThreadId?: string; subagentId?: string;
};

export const DUMMY_SECRET = 'fixture-dummy-only';
export const INITIAL_ANSWER = '  Proposed generic message\n\nKeep this second line  \n';
export const APPROVAL_OPTIONS: FixtureApprovalOption[] = [
  { decision: 'accept', label: 'Allow once' },
  { decision: 'acceptForSession', label: 'Allow for session', warning: 'Synthetic session only' },
  { decision: 'acceptAlways', label: 'Always allow', warning: 'Synthetic fixture only' },
  { decision: 'decline', label: 'Deny' },
  { decision: 'cancel', label: 'Cancel action' },
];
export const INTERACTION_IDS = {
  initial: 'fixture-question-initial', multi: 'fixture-question-multi', layout: 'fixture-question-layout',
  approvals: APPROVAL_OPTIONS.map(({ decision }) => `fixture-approval-${decision}`),
  save: 'fixture-secret-save', decline: 'fixture-secret-decline', fields: 'fixture-secret-fields',
};
// T3 Code 0.1.12: request_secret takes `fields`, several named values in one card.
export const SECRET_FIELDS = [{ name: 'email', label: 'Email', placeholder: 'Generic email', secret: false }, { name: 'password', label: 'Password' }];

export function validateScenario(scenario: string) {
  if (!['basic', 'interactions', 'executor', 'library', 'landing', 'latest-t3', 'avatars', 'activity', 'adopt', 'release-notes', 'rooms', 'work', 'mcp', 'revert', 'hub', 'topics'].includes(scenario)) throw new Error('Scenario must be basic, interactions, executor, library, landing, latest-t3, avatars, activity, adopt, release-notes, rooms, work, mcp, revert, hub or topics.');
}

// A believable personal setup for product screenshots. Everything here is invented;
// no provider runs and nothing can be sent or answered.
export const LANDING_SAMPLES: FixtureSample[] = [
  { slug: 'morning', name: 'Morning', shape: 't3', color: 'purple', primary: true },
  { slug: 'money', name: 'Money', shape: 'clover', color: 'pink', primary: false, pinned: true },
  { slug: 'trips', name: 'Trips', shape: 'sparkle', color: 'blue', primary: false, section: 'personal' },
  { slug: 'site', name: 'Side project', shape: 'hex', color: 'purple', primary: false, section: 'work' },
];
export const LANDING_SECTIONS = ['personal', 'work'];
export const LANDING_USER = 'Sam';

export function landingData(now = new Date()) {
  const at = (daysAgo: number, hour: number, minute = 0) => { const d = new Date(now); d.setDate(d.getDate() - daysAgo); d.setHours(hour, minute, 0, 0); return d.toISOString(); };
  const transcripts: Record<string, LandingEntry[]> = {
    morning: [
      { type: 'user_message', at: at(0, 8, 2), text: 'What do I need to deal with today?' },
      { type: 'assistant_message', at: at(0, 8, 2), text: 'Two things.\n\n1. Your car insurance renews on Friday. The new quote is €412, up from €388 last year.\n2. The dentist moved you to Thursday at 4:30.\n\nThe rest of the week is clear.' },
      { type: 'user_message', at: at(0, 8, 4), text: 'Check this for me every morning.' },
      { type: 'assistant_message', at: at(0, 8, 4), text: 'Done. I\'ll look at your calendar and inbox at 8:00 every day, and only message you when something needs you.' },
    ],
    money: [
      { type: 'user_message', at: at(0, 7, 41), text: 'Anything unusual this week?' },
      { type: 'assistant_message', at: at(0, 7, 42), text: 'One thing. A €49 charge from a streaming service you cancelled in September. Everything else matches last month.' },
      { type: 'user_input_request', at: at(0, 7, 42), requestId: 'landing-money-dispute', questions: [{
        id: 'dispute', question: 'Dispute the €49 charge?', allowCustomAnswer: false,
        options: [{ label: 'Yes, dispute it', value: 'dispute' }, { label: 'Leave it', value: 'leave' }],
      }] },
    ],
    trips: [
      { type: 'user_message', at: at(1, 18, 10), text: 'Find a hotel in Lisbon for the 14th to the 17th. Walkable, under €180 a night.' },
      { type: 'assistant_message', at: at(1, 18, 16), text: 'Booked Lisboa Pessoa, €164 a night, three minutes from Baixa-Chiado. The confirmation is in your email and in Library.' },
    ],
    site: [
      { type: 'user_message', at: at(3, 14, 5), text: 'The login page breaks on Safari. Can you fix it?' },
      { type: 'subagent', at: at(3, 14, 6), title: 'Safari regression check', childThreadId: 'thread-site-child', subagentId: 'safari-check' },
      { type: 'assistant_message', at: at(3, 14, 31), text: 'Found it. The form used a `:has()` selector that Safari 16 doesn\'t support. Fixed, tested on Safari 16 and 17, and opened PR #42.' },
    ],
    'site-child': [
      { type: 'assistant_message', at: at(3, 14, 20), text: 'Login renders and submits on Safari 16.6 and 17.2. No regressions on Chrome or Firefox.' },
    ],
  };
  const tasks = [
    { id: 'landing-routine-morning', title: 'Morning check', prompt: 'Check my calendar and inbox. Tell me what needs me today.', enabled: true,
      schedule: { type: 'fixed_time', timeOfDay: '08:00' }, projectId: 'project-morning', threadId: 'thread-morning',
      nextRunAt: at(-1, 8), lastRunAt: at(0, 8), lastRunStatus: 'completed', runCount: 23 },
    { id: 'landing-routine-money', title: 'Weekly recap', prompt: 'Sum up what went out this week and flag anything unusual.', enabled: true,
      schedule: { type: 'fixed_time', timeOfDay: '18:00', weekdays: [0] }, projectId: 'project-money', threadId: 'thread-money',
      nextRunAt: at(-6, 18), lastRunAt: at(1, 18), lastRunStatus: 'completed', runCount: 9 },
  ];
  return { samples: LANDING_SAMPLES, sections: LANDING_SECTIONS, userName: LANDING_USER, transcripts, tasks, unread: ['trips'], child: { parent: 'site', title: 'Safari regression check' } };
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value: unknown, keys: string[]) => record(value) && Object.keys(value).every((key) => keys.includes(key));

export const FIXTURE_REPORTS = {
  launched: 'From Sample feature: MERGED\n\nPR #12 merged as 0123abc into main.\n\n- Generic unit tests pass\n- `npm run check` passes\n- Synthetic screenshots attached for review\n\nNothing else is pending.',
  remote: 'From Sample review. **Review done.** Two generic findings, both fixed.\n\n1. A synthetic edge case.\n2. A synthetic copy change.',
};

export function seedInteractions({ threads, items, stamp }: { threads: FixtureThread[]; items: Map<string, FixtureItem[]>; stamp: string }): FixtureInteractions {
  const requests = new Map<string, FixtureRequest[]>(threads.map(({ id }) => [id, []]));
  const targets = new Map<string, { item: FixtureItem; request?: FixtureRequest }>();
  let tick = 0;
  const now = () => new Date(Date.parse(stamp) + ++tick * 1000).toISOString();
  const append = (threadId: string, type: string, extra: Partial<FixtureItem> = {}) => {
    const ordinal = Math.max(0, ...items.get(threadId)!.map((item) => item.ordinal)) + 1;
    const at = now();
    const item: FixtureItem = { id: `${threadId}-interaction-${ordinal}`, threadId, ordinal, type,
      runId: null, nodeId: null, providerThreadId: null, providerTurnId: null, nativeItemRef: null,
      parentItemId: null, status: 'completed', title: null, startedAt: at, completedAt: at, updatedAt: at, ...extra };
    items.get(threadId)!.push(item);
    return item;
  };
  const message = (threadId: string, type: string, text: string, extra: Partial<FixtureItem> = {}) => append(threadId, type, {
    messageId: `${threadId}-fixture-message-${items.get(threadId)!.length}`, text,
    ...(type === 'user_message' ? { createdBy: 'user', creationSource: 'web', inputIntent: 'turn_start', attachments: [] } : {}), ...extra,
  });
  for (let index = 1; index <= 12; index++) message('thread-alpha', 'assistant_message',
    `Generic history ${index}. This fixed paragraph gives the parent transcript a measurable scroll position.\n\nOnly disposable scripted data is present.`);
  message('thread-alpha', 'assistant_message', 'Exchange return anchor. Ask @Beta and @Gamma. Thread reference: t3-thread://v1/thread-beta.\n\nThese are paired synthetic messages, not live Bot delivery.');
  const exchange = (sender: string, recipient: string, id: string, text: string) => {
    append(`thread-${sender.toLowerCase()}`, 'dynamic_tool', { toolName: 't3-code.t3_thread_send',
      input: { threadId: `thread-${recipient.toLowerCase()}`, message: `From ${sender}: ${text}` },
      output: { threadId: `thread-${recipient.toLowerCase()}`, messageId: id } });
    message(`thread-${recipient.toLowerCase()}`, 'user_message', `From ${sender}: ${text}`, {
      senderThreadId: `thread-${sender.toLowerCase()}`, messageId: id, createdBy: 'agent', creationSource: 'mcp',
    });
  };
  exchange('Alpha', 'Beta', 'fixture-alpha-beta', 'Please review the generic sample.');
  exchange('Alpha', 'Gamma', 'fixture-alpha-gamma', 'Please check the generic layout.');
  exchange('Beta', 'Alpha', 'fixture-beta-alpha', 'The generic sample is ready.');
  // Threads that aren't Bots report back too: a launched coding thread here, and one on another machine.
  message('thread-alpha', 'user_message', FIXTURE_REPORTS.launched, {
    senderThreadId: 'mcp:launch:fixture-report', createdBy: 'agent', creationSource: 'mcp',
  });
  message('thread-alpha', 'user_message', FIXTURE_REPORTS.remote, {
    linkedSender: { environmentId: 'fixture-laptop', threadId: 'mcp:launch:fixture-remote', title: 'Sample review' }, createdBy: 'agent', creationSource: 'mcp',
  });

  const addRequest = (id: string, type: string, extra: Partial<FixtureItem>, status = 'pending', threadId = 'thread-alpha', decision?: string) => {
    const item = append(threadId, type, { id: `${id}-item`, requestId: id, nodeId: `node-${id}`,
      status: status === 'pending' ? 'waiting' : status === 'cancelled' || decision === 'decline' || decision === 'cancel' ? 'cancelled' : 'completed',
      ...(status === 'pending' ? { completedAt: null } : {}), ...extra });
    const request: FixtureRequest = { id, nodeId: item.nodeId, providerTurnId: null, nativeRequestRef: null,
      kind: type === 'user_input_request' ? 'user_input' : 'command', status,
      responseCapability: { type: 'live', providerSessionId: 'fixture-session' },
      createdAt: item.startedAt, resolvedAt: status === 'pending' ? null : item.completedAt,
      ...(decision ? { decision } : {}) };
    requests.get(threadId)!.push(request);
    targets.set(id, { item, request });
  };
  const initialQuestion: FixtureQuestion = { id: 'draft', header: 'Generic draft', question: 'Review the proposed generic message',
    options: [], allowCustomAnswer: true, initialAnswer: INITIAL_ANSWER };
  addRequest(INTERACTION_IDS.initial, 'user_input_request', { questions: [initialQuestion] });
  addRequest(INTERACTION_IDS.multi, 'user_input_request', { questions: [
    { id: 'choices', header: 'Generic choices', question: 'Which generic samples should be checked?', multiSelect: true,
      allowCustomAnswer: false, options: [{ label: 'First sample', description: 'Generic first sample', value: 'first-id' },
        { label: 'Second sample', description: 'Generic second sample', value: 'second-id' }] },
    { ...initialQuestion, id: 'detail', question: 'Review the generic detail' },
  ] });
  // Asynchronous questions resume the provider through a synthetic message.
  // The real transcript must fold that message into its answered question.
  targets.get(INTERACTION_IDS.multi)!.request!.responseCapability = { type: 'message' };
  for (const id of INTERACTION_IDS.approvals) addRequest(id, 'approval_request', {
    requestKind: 'command', title: `Generic approval: ${id.slice('fixture-approval-'.length)}`,
    reason: 'Synthetic decision only. No command executes and no permission is granted.',
    prompt: 'Review the generic sample', options: structuredClone(APPROVAL_OPTIONS),
  });
  for (const [status, decision] of [['resolved', 'accept'], ['resolved', 'decline'], ['expired'], ['cancelled']]) {
    const suffix = decision ?? status;
    addRequest(`fixture-terminal-approval-${suffix}`, 'approval_request', { requestKind: 'command',
      title: `Generic ${suffix} approval`, options: structuredClone(APPROVAL_OPTIONS) }, status, 'thread-beta', decision);
  }
  for (const status of ['resolved', 'expired', 'cancelled']) addRequest(`fixture-terminal-question-${status}`,
    'user_input_request', { questions: [{ ...initialQuestion, question: `Generic ${status} question` }] }, status, 'thread-beta');
  const addSecret = (id: string, status = 'pending', threadId = 'thread-alpha', extra: Partial<FixtureItem> = {}) => {
    const item = append(threadId, 'secret_request', { id, ...extra,
      label: `Generic secret: ${id.slice('fixture-secret-'.length)}`,
      reason: 'Synthetic only. Use DUMMY_SECRET from scripts/fixture-scenarios.mts. No value is stored or delivered.',
      placeholder: 'Fixed dummy fixture value only', secretStatus: status,
      status: status === 'pending' ? 'waiting' : status === 'cancelled' ? 'cancelled' : 'completed',
      ...(status === 'pending' ? { completedAt: null } : {}) });
    targets.set(id, { item });
  };
  addSecret(INTERACTION_IDS.save);
  addSecret(INTERACTION_IDS.decline);
  addSecret(INTERACTION_IDS.fields, 'pending', 'thread-alpha', { fields: structuredClone(SECRET_FIELDS) });
  for (const status of ['saved', 'declined', 'cancelled']) addSecret(`fixture-secret-${status}`, status, 'thread-gamma');
  for (let index = 1; index <= 12; index++) message('thread-alpha', 'assistant_message',
    `Generic continuation ${index}. Return to the exchange anchor above to check exact parent scroll restoration.\n\nNo provider or real T3 runs in this scenario.`);
  addRequest(INTERACTION_IDS.layout, 'user_input_request', { questions: [{ id: 'layout',
    question: 'Which layout do you prefer?', allowCustomAnswer: false,
    options: [{ label: 'Compact', value: 'compact' }, { label: 'Spacious', value: 'spacious' }],
  }] });
  targets.get(INTERACTION_IDS.layout)!.request!.responseCapability = { type: 'message' };

  // Dedicated populated comparison lane; original Alpha acceptance specimens stay unchanged.
  message('thread-gamma', 'user_message', 'Please compare these disposable UI specimens.', { id: 'fixture-rich-user' });
  for (const [name, text] of RICH_MESSAGES) message('thread-gamma', 'assistant_message', text, {
    id: `fixture-rich-${name}`, runId: 'fixture-rich-request-id',
  });
  const layout: FixtureQuestion = { id: 'layout', question: 'Pick a layout', allowCustomAnswer: true,
    options: [{ label: 'Compact', value: 'compact' }, { label: 'Spacious', value: 'spacious' }] };
  addRequest('fixture-rich-choice', 'user_input_request', { questions: [layout] }, 'pending', 'thread-gamma');
  targets.get('fixture-rich-choice')!.request!.responseCapability = { type: 'message' };
  addRequest('fixture-rich-custom', 'user_input_request', { questions: [{...layout, question:'Choose format'}] }, 'pending', 'thread-gamma');
  targets.get('fixture-rich-custom')!.request!.responseCapability = { type: 'message' };
  addRequest('fixture-rich-review', 'user_input_request', { questions: [layout, {
    id: 'sections', question: 'Pick sections', multiSelect: true, allowCustomAnswer: false,
    options: [{label:'Summary', value:'summary'}, {label:'Code sample', value:'code'}],
  }], questionAnswer: { requestId:'fixture-rich-review', answers: {layout:'compact', sections:['summary','code']} } }, 'resolved', 'thread-gamma');
  targets.get('fixture-rich-review')!.request!.answers = {layout:'compact', sections:['summary','code']};

  const counters = new Map([...targets].map(([id]) => [id, { attempts: 0, accepted: 0, failed: 0, rejected: 0, failOnce: false }]));
  const statusOf = ({ item, request }: { item: FixtureItem; request?: FixtureRequest }) => request?.status ?? item.secretStatus;
  const updateShell = () => {
    for (const thread of threads) {
      const pending = requests.get(thread.id)!.find((request) => request.status === 'pending');
      thread.pendingRuntimeRequest = pending ? { id: pending.id, kind: pending.kind, blocking: true } : null;
    }
  };
  updateShell();
  const validAnswers = (questions: FixtureQuestion[], answers: Record<string, unknown>) => onlyKeys(answers, questions.map(({ id }) => id)) &&
    Object.keys(answers).length === questions.length && questions.every((question) => {
      const answer = answers[question.id];
      const values = question.options.map((option) => option.value ?? option.label);
      const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
        (question.allowCustomAnswer !== false || values.includes(value));
      return question.multiSelect
        ? typeof answer === 'string' ? question.allowCustomAnswer !== false && text(answer)
          : Array.isArray(answer) && answer.length > 0 && new Set(answer).size === answer.length && answer.every(text)
        : text(answer);
    });

  return {
    requests,
    inspect() {
      return { fixtureOnly: true, scenario: 'interactions', liveDelivery: false,
        targets: [...targets].map(([id, target]) => ({ id, threadId: target.item.threadId,
          kind: target.item.type, status: statusOf(target), ...counters.get(id),
          ...(target.request?.decision ? { decision: target.request.decision } : {}),
          ...(target.request?.answers ? { answerFields: Object.entries(target.request.answers).map(([id, value]) => ({ id, type: Array.isArray(value) ? 'array' : 'string' })) } : {}),
        })) };
    },
    armFailure(body: any) {
      if (!onlyKeys(body, ['targetId']) || typeof body.targetId !== 'string') return false;
      const target = targets.get(body.targetId);
      if (!target || statusOf(target) !== 'pending') return false;
      counters.get(body.targetId)!.failOnce = true;
      return true;
    },
    // Returns null for RPCs outside this deliberately narrow scenario.
    respond(tag: string, payload: any): FixtureResponse | null {
      const secret = tag === 'secrets.answerRequest';
      const dismiss = tag === 'orchestration.dispatchCommand' && payload?.type === 'thread.user-input.dismiss';
      if (!secret && !dismiss && !(tag === 'orchestration.dispatchCommand' && payload?.type === 'runtime-request.respond')) return null;
      const target = targets.get(secret ? payload?.turnItemId : payload?.requestId);
      if (!target || target.item.threadId !== payload?.threadId || secret !== (target.item.type === 'secret_request')) return { error: 'Unknown fixture interaction target.' };
      const count = counters.get(secret ? payload.turnItemId : payload.requestId)!;
      count.attempts++;
      const reject = (error: string) => { count.rejected++; return { error }; };
      if (statusOf(target) !== 'pending') return reject('Fixture interaction already answered or terminal.');
      if (secret) {
        // As T3 Code: a card with fields takes `values` for exactly those names, one without takes `secret`.
        const names = target.item.fields?.map(({ name }) => name);
        const save = payload.answer?.type === 'save';
        if (save && ('values' in payload.answer) !== (names !== undefined)) return reject('This request asks for different values. Update the app and try again.');
        if (!onlyKeys(payload, ['threadId', 'turnItemId', 'answer']) ||
          !(onlyKeys(payload.answer, ['type']) && payload.answer.type === 'decline' ||
            save && names === undefined && onlyKeys(payload.answer, ['type', 'secret']) && payload.answer.secret === DUMMY_SECRET ||
            save && names !== undefined && onlyKeys(payload.answer, ['type', 'values']) && onlyKeys(payload.answer.values, names) &&
              names.every((name) => payload.answer.values[name] === DUMMY_SECRET))) {
          return reject('Fixture secret response rejected. Use only the fixed dummy fixture value or decline.');
        }
      } else {
        if (typeof payload.commandId !== 'string' || !payload.commandId.length) return reject('Fixture response requires a commandId.');
        if (dismiss) {
          if (!onlyKeys(payload, ['commandId', 'type', 'threadId', 'requestId']) || target.request!.kind !== 'user_input' ||
            target.request!.responseCapability.type !== 'message') return reject('This fixture question needs an answer.');
        } else if (target.request!.kind === 'user_input') {
          if (!onlyKeys(payload, ['commandId', 'type', 'threadId', 'requestId', 'answers']) || !validAnswers(target.item.questions!, payload.answers)) return reject('Fixture question requires complete valid answers.');
        } else if (!onlyKeys(payload, ['commandId', 'type', 'threadId', 'requestId', 'decision']) ||
          !target.item.options!.some(({ decision }) => decision === payload.decision)) return reject('Unsupported fixture approval decision.');
      }
      if (count.failOnce) {
        count.failOnce = false;
        count.failed++;
        return { error: 'Synthetic fixture response failed once. Try again.' };
      }
      // Never retain, echo, log, hash or write the submitted secret value.
      const at = now();
      // T3 resolves the request for every decision, while decline/cancel mark
      // the associated action item cancelled (dispatchRuntimeRequestRespond).
      target.item.status = dismiss || !secret && ['decline', 'cancel'].includes(payload.decision) ? 'cancelled' : 'completed';
      target.item.completedAt = at;
      target.item.updatedAt = at;
      if (secret) target.item.secretStatus = payload.answer.type === 'save' ? 'saved' : 'declined';
      else {
        target.request!.status = 'resolved';
        target.request!.resolvedAt = at;
        if (dismiss) target.request!.decision = 'cancel';
        else if (target.request!.kind === 'user_input') {
          target.request!.answers = structuredClone(payload.answers);
          target.item.questionAnswer = { requestId: target.request!.id, answers: structuredClone(payload.answers), attachmentsByQuestionId: {},
            questionTextById: Object.fromEntries(target.item.questions!.map(({ id, question }) => [id, question])) };
          if (target.request!.responseCapability.type === 'message') {
            const text = target.item.questions!.map(({ id, question }) => {
              const answer = payload.answers[id];
              return `${question}\n${Array.isArray(answer) ? answer.join(', ') : answer}`;
            }).join('\n\n');
            message(target.item.threadId, 'user_message', text, {
              messageId: `async-answer:${target.request!.id}`, creationSource: 'server',
            });
          }
        } else target.request!.decision = payload.decision;
      }
      count.accepted++;
      updateShell();
      return { ok: true };
    },
  };
}

// Shapes added in T3 Code 0.1.6–0.1.10, so the app can be checked without a real T3:
// a child waiting on an approval, a Stop the agent ignored, one-time and policy-blocked
// routines, a Bot whose project was archived in T3 Code, and a secret card with a sign-in page.
// Synthetic data only.
export type FixtureThreadGroup = { id: string; name: string };
/** T3 Code's Thread groups (pingdotgg/t3code#51000): one group across projects and machines, joined by id. */
export const THREAD_GROUP: FixtureThreadGroup = { id: 'fixture-release-checks', name: 'Release checks' };
/** A machine latest-t3 reaches directly, with its own Labs → Thread groups setting. */
export type ThreadGroupPeer = { environmentId: string; label: string; threadGroupsEnabled: boolean };
export const THREAD_GROUP_PEERS: ThreadGroupPeer[] = [
  { environmentId: 'fixture-studio', label: 'Sample studio', threadGroupsEnabled: true },
  // Off: its thread keeps the group label in storage, as T3 does, and must show as a plain thread.
  { environmentId: 'fixture-attic', label: 'Sample attic', threadGroupsEnabled: false },
];
/** A setting T3 refuses thread.group.set with, word for word. */
export const THREAD_GROUPS_OFF = 'Thread groups is off on this machine. Turn it on in its Settings → Labs.';

/** The peer's projects and threads, built from a plain fixture thread. Generic data only. */
export function seedThreadGroupPeer(peer: ThreadGroupPeer, base: FixtureThread, model: FixtureModel, workspaceRoot: string) {
  const recent = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const project: FixtureProject = peer.threadGroupsEnabled
    ? { id: 'project-mobile', title: 'Sample mobile app', workspaceRoot, defaultModelSelection: model, createdAt: base.createdAt, updatedAt: base.updatedAt }
    : { id: 'project-archive', title: 'Sample archive', workspaceRoot, defaultModelSelection: model, createdAt: base.createdAt, updatedAt: base.updatedAt };
  const thread = (id: string, title: string, extra: Partial<FixtureThread>): FixtureThread => ({ ...base, id, title, projectId: project.id, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: recent, updatedAt: recent, latestUserMessageAt: recent, ...extra });
  const working: Partial<FixtureThread> = { status: 'running', activityRunStatus: 'running', activeRunId: 'fixture-peer-run', latestRunId: 'fixture-peer-run', latestRunStartedAt: recent, latestRunCompletedAt: null };
  const threads = peer.threadGroupsEnabled ? [
    thread('thread-ios-check', 'Check the sample iOS build', { status: 'completed', latestRunId: 'fixture-peer-done', latestRunCompletedAt: recent, lastVisitedAt: recent, modelSelection: { ...model, model: 'fixture-sonnet' }, group: THREAD_GROUP }),
    thread('thread-android-check', 'Check the sample Android build', { ...working, group: THREAD_GROUP }),
    // A group no Bot's main thread is in: no Bot claims it.
    thread('thread-design-review', 'Unrelated sample design review', { ...working, group: { id: 'fixture-design-review', name: 'Design review' } }),
  ] : [
    thread('thread-attic-backup', 'Back up the sample archive', { ...working, group: THREAD_GROUP, delegatedFrom: { environmentId: 'fixture-only', threadId: 'thread-alpha' } }),
  ];
  return { projects: [project], threads };
}

export const LATEST_T3_IDS = { childApproval: 'fixture-child-approval', stuckRun: 'fixture-run-stuck', once: 'fixture-routine-once', blocked: 'fixture-routine-blocked', signInSecret: 'fixture-secret-signin',
  cardsThread: 'thread-t3-cards', moveThread: 'thread-t3-move', link: 'fixture-link-request', feedback: 'fixture-feedback-request', future: 'fixture-future-request', move: 'fixture-move-request' };
/** Machines a link card can use as they are (`peerLinks.list`) and the ones a move card offers (`threadHandoff.options`). */
/** The native provider's own windows in the `hub` scenario, so hub rows sit beside today's ones. */
export function hubNativeLimits() {
  const at = new Date().toISOString();
  return { checkedAt: at, windows: [
    { id: 'five-hour', label: 'Session', usedPercent: 34, resetsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() },
    { id: 'weekly', label: 'Weekly', usedPercent: 86, resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString() },
  ], resetCredits: { availableCount: 1 }, externalUsage: { url: 'https://example.com/usage' } };
}

/**
 * Settings › Usage: a CLIProxyAPI hub as T3 publishes it on the config stream (`usageLimitSources`).
 * Two accounts — one with weekly windows and reset credits, one whose probe failed — plus a hub that
 * could not be read at all, which Threebot must drop instead of echoing its error.
 */
export function hubUsageSources() {
  const at = new Date().toISOString();
  return [
    {
      id: 'hub-sample', kind: 'cliproxy', label: 'Sample hub', origin: 'https://hub.example.test', checkedAt: at,
      accounts: [
        {
          id: 'acct-sample-codex', driver: 'codex', plan: 'plus', email: 'sample@example.test',
          usageLimits: { checkedAt: at, windows: [
            { id: 'five-hour', label: 'Session', usedPercent: 28, resetsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() },
            { id: 'weekly', label: 'Weekly', usedPercent: 61, resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString() },
          ], resetCredits: { availableCount: 2 } },
        },
        { id: 'acct-sample-claude', driver: 'claudeAgent', plan: 'max', usageLimits: { unavailable: { reason: 'probeFailed' } } },
      ],
    },
    { id: 'hub-offline', kind: 'cliproxy', label: 'Offline hub', error: 'connect ECONNREFUSED https://hub.example.test', accounts: [] },
  ];
}
export const LATEST_T3_LINKS = [{ environmentId: 'fixture-build-box', label: 'Sample build box', status: 'reachable', access: 'auto', urls: [], linkedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', lastReachedAt: null, lastError: null }];
export const LATEST_T3_MOVES = [
  { environmentId: 'fixture-studio', label: 'Sample studio', projectId: 'project-studio', reason: null },
  { environmentId: 'fixture-attic', label: 'Sample attic', projectId: null, reason: 'Thread moves are turned off there' },
];
export function seedLatestT3({ threads, items, runs, projects, model, stamp }: {
  threads: FixtureThread[]; items: Map<string, FixtureItem[]>; runs: Map<string, FixtureRun[]>; projects: FixtureProject[]; model: FixtureModel; stamp: string;
}) {
  const requests = new Map<string, FixtureRequest[]>(threads.map(({ id }) => [id, []]));
  const ordinal = (threadId: string) => Math.max(0, ...items.get(threadId)!.map((item) => item.ordinal)) + 1;
  const base = (threadId: string, type: string, extra: Partial<FixtureItem>): FixtureItem => ({ id: `${threadId}-latest-${ordinal(threadId)}`, threadId, ordinal: ordinal(threadId), type,
    runId: null, status: 'completed', title: null, startedAt: stamp, completedAt: stamp, updatedAt: stamp, parentItemId: null, ...extra });
  projects.find((p) => p.id === 'project-gamma')!.archivedAt = stamp;

  const child = threads.find((t) => t.id === 'thread-alpha-child')!;
  const approval = base(child.id, 'approval_request', { requestId: LATEST_T3_IDS.childApproval, requestKind: 'command', status: 'waiting', completedAt: null,
    title: 'Delete the generic build folder', reason: 'Synthetic decision only. No command executes.', prompt: 'rm -rf ./generic-build',
    options: [{ decision: 'accept', label: 'Allow once' }, { decision: 'decline', label: 'Deny' }] });
  items.get(child.id)!.push(approval);
  const request: FixtureRequest = { id: LATEST_T3_IDS.childApproval, kind: 'command', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'fixture-session' }, createdAt: stamp, resolvedAt: null };
  requests.get(child.id)!.push(request);
  child.pendingRuntimeRequest = { id: request.id, kind: 'command', blocking: true };

  const beta = threads.find((t) => t.id === 'thread-beta')!;
  const run: FixtureRun = { id: LATEST_T3_IDS.stuckRun, ordinal: 1, status: 'running', requestedAt: stamp, startedAt: stamp, completedAt: null, modelSelection: model };
  runs.get(beta.id)!.push(run);
  Object.assign(beta, { status: 'running', activityRunStatus: 'running', activeRunId: run.id, latestRunId: run.id, latestRunStartedAt: stamp });
  items.get(beta.id)!.push(base(beta.id, 'run_interrupt_request', { runId: run.id, message: 'Stop', unresponsiveAt: stamp }));

  const task = (id: string, title: string, schedule: { type: string; runAt?: string; timeOfDay?: string; weekdays?: number[] }, extra: { enabled?: boolean; blockedByPolicy?: string } = {}) => ({ id, title, prompt: `Generic routine: ${title}`, enabled: false, schedule, projectId: 'project-alpha', threadId: 'thread-alpha',
    threadMode: 'continue', workspaceStrategy: { type: 'root' }, modelSelection: model, runtimeMode: 'auto', interactionMode: 'default', nextRunAt: null, lastRunAt: null, lastRunStatus: null, lastRunError: null, runCount: 0, ...extra });
  const tasks = [
    task(LATEST_T3_IDS.once, 'Send the generic reminder once', { type: 'once', runAt: '2026-12-01T08:30:00.000Z' }),
    task(LATEST_T3_IDS.blocked, 'Generic weekday check', { type: 'fixed_time', timeOfDay: '09:00', weekdays: [1, 2, 3, 4, 5] }, { enabled: true, blockedByPolicy: 'Scheduled tasks are turned off by Example Org.' }),
  ];
  // PR chips in every state. Snapshots are stale on purpose; pullRequests.detail is the truth.
  // #2, #10 and #11 finished before load (no chip); #24 merges after its first read (flips on focus).
  const alpha = threads.find((t) => t.id === 'thread-alpha')!;
  const prs = ([
    [2, 'merged', false, [], 'open'], [10, 'merged', false, [], 'merged'], [11, 'closed', false, [], 'open'],
    [21, 'open', false, ['success', 'success'], 'open'], [22, 'open', true, ['pending'], 'open'],
    [23, 'open', false, ['success', 'failure'], 'open'], [24, 'open', false, ['pending', 'success'], 'open'],
  ] as [number, string, boolean, string[], string][]).map(([number, state, isDraft, checks, stale]) => ({ number, state, isDraft, checks, stale, reads: 0 }));
  alpha.pullRequests = prs.map(({ number, stale }) => ({ host: 'github.com', repository: 'example/generic', number,
    url: `https://github.com/example/generic/pull/${number}`, source: 'manual', snapshot: { state: stale, title: `Generic change ${number}` }, watch: null }));
  // T3 0.1.8 nightlies: a run can start a fresh session in the same thread.
  items.get(alpha.id)!.push(base(alpha.id, 'user_message', { messageId: 'fixture-fresh-routine-run', text: tasks[0].prompt, scheduledTaskId: tasks[0].id, freshContext: true, createdBy: 'user', creationSource: 'web', attachments: [] }));
  // T3 0.1.10 nightlies: request_secret takes the sign-in page as `url`, a field on the card's item.
  items.get(alpha.id)!.push(base(alpha.id, 'secret_request', { id: LATEST_T3_IDS.signInSecret, label: 'Generic access token', status: 'waiting', completedAt: null,
    reason: 'Synthetic only. Create a token on the sign-in page, then paste it here.', url: 'https://example.com/settings/tokens', secretStatus: 'pending' }));
  // T3 0.1.5+: provider turns carry token usage (0.1.7+ also names the models). Synthetic counts only.
  // They finished an hour ago, so a usage-stats preview (the last day) counts them.
  const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const turn = (id: string, runAttemptId: string, usage: Record<string, unknown>) => ({ id, providerThreadId: `${id}-provider`, nodeId: `${id}-node`, runAttemptId, nativeTurnRef: null, ordinal: 1, status: 'completed', startedAt: recent, completedAt: recent,
    turnTokenUsage: { usageScope: 'main_agent', usageStatus: 'complete', hasSubagents: false, ...usage } });
  const usage = new Map<string, { providerTurns: unknown[]; attempts: unknown[] }>([
    [alpha.id, { attempts: [], providerTurns: [turn('fixture-turn-1', 'fixture-attempt-x', { inputTokens: 12000, outputTokens: 800, cachedInputTokens: 9000, cacheCreationTokens: 500, models: ['fixture-opus'] }),
      turn('fixture-turn-2', 'fixture-attempt-x', { inputTokens: 3000, outputTokens: 200, cachedInputTokens: 2500, cacheCreationTokens: 0, models: ['fixture-opus'] })] }],
    // A Bot's child thread counts too.
    [child.id, { attempts: [], providerTurns: [turn('fixture-turn-3', 'fixture-attempt-y', { inputTokens: 400, outputTokens: 40, models: ['fixture-opus'] })] }],
    // Without reported models (T3 0.1.5–0.1.6), the run's selected model is used.
    [beta.id, { attempts: [{ id: 'fixture-attempt-beta', runId: run.id }], providerTurns: [turn('fixture-turn-4', 'fixture-attempt-beta', { inputTokens: 500, outputTokens: 50 })] }],
  ]);
  for (const thread of [alpha, child, beta]) thread.updatedAt = recent;
  // T3 Code 0.1.16 Thread groups: Alpha's main thread and a thread it started in another project share a
  // group; two more members are on the studio machine (THREAD_GROUP_PEERS).
  alpha.group = THREAD_GROUP;
  projects.push({ id: 'project-docs', title: 'Sample docs site', workspaceRoot: projects[0].workspaceRoot.replace(/[^/]+$/, 'docs-site'), defaultModelSelection: model, createdAt: stamp, updatedAt: stamp });
  const notes: FixtureThread = { ...alpha, id: 'thread-release-notes', projectId: 'project-docs', title: 'Write the sample release notes', pullRequests: undefined,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: 'thread-release-notes' }, status: 'running', activityRunStatus: 'running',
    activeRunId: 'fixture-notes-run', latestRunId: 'fixture-notes-run', latestRunStartedAt: recent, latestRunCompletedAt: null, createdAt: recent, updatedAt: recent, group: THREAD_GROUP };
  threads.push(notes);
  items.set(notes.id, []);
  items.get(notes.id)!.push(base(notes.id, 'user_message', { messageId: 'fixture-notes-message', text: 'Write generic release notes.', createdBy: 'agent', creationSource: 'mcp', attachments: [] }));
  runs.set(notes.id, [{ id: 'fixture-notes-run', ordinal: 1, status: 'running', requestedAt: recent, startedAt: recent, completedAt: null, modelSelection: model }]);
  requests.set(notes.id, []);
  // T3 Code's link, move and feedback cards (pingdotgg/t3code orchestrationV2.ts), its timeline items, a
  // request newer than Threebot and an item it doesn't know. T3's shell flags only the link card.
  const side = (id: string, title: string, extra: Partial<FixtureThread> = {}): FixtureThread => ({ ...alpha, id, title, pullRequests: undefined, group: null,
    // Forks of Alpha's chat, so they are Alpha's work.
    lineage: { parentThreadId: alpha.id, relationshipToParent: 'fork', rootThreadId: alpha.id }, status: 'completed', activityRunStatus: null, activeRunId: null,
    latestRunId: `${id}-run`, latestRunStartedAt: recent, latestRunCompletedAt: recent, pendingRuntimeRequest: null, createdAt: recent, updatedAt: recent, ...extra });
  const cardsThread = side(LATEST_T3_IDS.cardsThread, 'Sample T3 cards', { pendingRuntimeRequest: { id: LATEST_T3_IDS.link, kind: 'user_input', blocking: true, userOnly: true } });
  const moveThread = side(LATEST_T3_IDS.moveThread, 'Sample move request');
  for (const thread of [cardsThread, moveThread]) { threads.push(thread); items.set(thread.id, []); requests.set(thread.id, []);
    runs.set(thread.id, [{ id: `${thread.id}-run`, ordinal: 1, status: 'completed', requestedAt: recent, startedAt: recent, completedAt: recent, modelSelection: model }]); }
  const add = (threadId: string, type: string, extra: Partial<FixtureItem>) => { const item = base(threadId, type, { runId: `${threadId}-run`, startedAt: recent, completedAt: recent, updatedAt: recent, ...extra }); items.get(threadId)!.push(item); return item; };
  const trace = (text: boolean) => ({ turns: 2, textTurns: text ? 1 : 0, truncated: false, entries: [{ turn: 1, type: 'tool', tool: 't3_thread_read', outcome: 'error', durationMs: 1200 }, { turn: 2, type: 'user', length: 24, ...(text ? { text: 'Check the sample build.' } : {}) }] });
  const report = { kind: 'bug', subject: 't3_thread_read', expected: 'The sample thread', actual: 'A synthetic error', workaround: 'Read it again', trace: trace(false) };
  const pending = { status: 'waiting', completedAt: null };
  const c = cardsThread.id;
  add(c, 'user_message', { messageId: 'fixture-cards-ask', text: 'Check the sample build on another machine.', createdBy: 'user', creationSource: 'web', attachments: [] });
  add(c, 'thread_created', { title: 'Sample child review', targetThreadId: 'thread-alpha-child', targetRunId: null, targetProviderInstanceId: 'fixture', targetModel: model.model });
  add(c, 'fork', { source: { type: 'run', threadId: alpha.id, runId: 'fixture-alpha-run' }, targetThreadId: c });
  add(c, 'handoff', { fromModelSelections: [{ instanceId: 'fixture', model: 'fixture-opus' }], toModel: 'fixture-sol', strategy: 'full_thread_summary' });
  add(c, 'compaction', { driver: 'fixture', beforeTokenCount: 182000, afterTokenCount: 12400 });
  add(c, 'notification', { source: { kind: 'background_task' }, outcome: 'completed', summary: 'Sample background build finished', detail: `${'Synthetic build log line. '.repeat(12)}\nLast line.`, detailTruncated: true });
  add(c, 'checkpoint', { checkpointId: 'fixture-checkpoint', scopeId: 'fixture', files: [] });
  add(c, 'link_request', { id: 'fixture-link-done', reason: 'Synthetic: use the sample laptop.', linkStatus: 'linked', linkedEnvironmentId: 'fixture-laptop', linkedLabel: 'Sample laptop', linkedAccess: 'read-only' });
  add(c, 'handoff_request', { id: 'fixture-move-declined', environmentId: 'fixture-studio', label: 'Sample studio', handoffStatus: 'declined' });
  add(c, 'feedback_request', { id: 'fixture-feedback-sent', preview: report, feedbackStatus: 'sent' });
  add(c, 'system_notice', { message: 'Synthetic: the sample sandbox restarted.', level: 'warning' });
  add(c, 'image_generation', { title: 'Generated a sample image' });
  add(c, 'assistant_message', { messageId: 'fixture-cards-reply', text: 'I need a machine, a yes on this report, and a meeting time.', streaming: false, attachments: [] });
  const linkCard = add(c, 'link_request', { id: LATEST_T3_IDS.link, ...pending, reason: 'Synthetic: run the sample tests on the build box.', hint: 'build box', requestedAccess: 'auto', linkStatus: 'pending' });
  const feedbackCard = add(c, 'feedback_request', { id: LATEST_T3_IDS.feedback, ...pending, preview: report, conversationTrace: trace(true), feedbackStatus: 'pending' });
  add(c, 'calendar_request', { id: LATEST_T3_IDS.future, ...pending, title: 'Pick a sample meeting time', reason: 'Synthetic: a request kind newer than this Threebot.' });
  const m = moveThread.id;
  add(m, 'user_message', { messageId: 'fixture-move-ask', text: 'Finish the sample release on the studio.', createdBy: 'user', creationSource: 'web', attachments: [] });
  add(m, 'assistant_message', { messageId: 'fixture-move-reply', text: 'The studio has the signing keys. Shall I move there?', streaming: false, attachments: [] });
  const moveCard = add(m, 'handoff_request', { id: LATEST_T3_IDS.move, ...pending, environmentId: 'fixture-studio', label: 'Sample studio', continuationPrompt: 'Finish the sample release.', handoffStatus: 'pending' });
  const cardCall = (tag: string, payload: any, item: FixtureItem, field: string) => {
    if (payload?.threadId !== item.threadId || payload.turnItemId !== item.id) return 'Unknown fixture card.';
    if (item[field] !== 'pending') return 'This request was already answered.';
    calls.push({ tag, threadId: payload.threadId, turnItemId: payload.turnItemId, answer: payload.answer ?? null, environmentId: payload.environmentId ?? null, projectId: payload.projectId ?? null, includeConversation: payload.includeConversation ?? null });
    const at = new Date().toISOString();
    Object.assign(item, { status: 'completed', completedAt: at, updatedAt: at });
    const thread = threads.find((t) => t.id === item.threadId)!;
    if (thread.pendingRuntimeRequest?.id === item.id) thread.pendingRuntimeRequest = null;
    thread.updatedAt = at;
    return null;
  };
  const calls: Record<string, unknown>[] = [];
  return {
    requests, tasks, usage, serverVersion: '0.1.8-nightly.20261106.4275',
    // Settings › Usage: the provider's limit windows, and T3's usage summary per transcript root (synthetic).
    usageLimits: { checkedAt: recent, windows: [
      { id: 'five-hour', label: 'Session', usedPercent: 34, resetsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() },
      { id: 'weekly', label: 'Weekly', usedPercent: 86, resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString() },
    ], resetCredits: { availableCount: 1 }, externalUsage: { url: 'https://example.com/usage' } },
    usageSummary: { contractVersion: 6, buckets: [
      { provider: 'claudeAgent', sourcePath: '~/.claude/projects/-fixture-alpha', totals: { uncachedInputTokens: 90000, cachedInputTokens: 1200000, cacheCreationTokens: 40000, outputTokens: 30000 }, costUsd: 4.2, unpricedRecords: 0 },
      { provider: 'claudeAgent', sourcePath: '~/.claude-work/projects/-fixture-beta', totals: { uncachedInputTokens: 20000, cachedInputTokens: 300000, cacheCreationTokens: 0, outputTokens: 8000 }, costUsd: 1.1, unpricedRecords: 2 },
      { provider: 'codex', sourcePath: '/elsewhere/fixture-user/.codex/sessions/2026', totals: { uncachedInputTokens: 5000, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 1000 }, costUsd: 0.05, unpricedRecords: 0 },
    ] },
    capabilities: { sideChats: true, threadForceStop: true, voiceTranscription: true, freshContext: true, scheduledTaskThreadModes: true, scheduledTaskGateScripts: true, threadGroups: true },
    voiceStatus: { supported: true, state: 'ready', modelId: 'fixture/speech', model: 'Fixture speech (no model)', size: 0, supportsStreaming: false, supportsTranslation: false,
      languages: ['en', 'es'], supportsLanguageDetection: false, acceleration: 'auto', modelUnloadTimeout: 'min_5', gpuDevices: [] },
    transcribe: fixtureTranscribe,
    inspect: () => ({ fixtureOnly: true, scenario: 'latest-t3', liveDelivery: false, request: request.status, decision: request.decision ?? null, run: run.status, gammaArchived: !!projects.find((p) => p.id === 'project-gamma')!.archivedAt, tasks: tasks.map(({ id, enabled, threadMode, gateScript }: any) => ({ id, enabled, threadMode, gateScript: gateScript ?? null })), calls,
      cards: { link: linkCard.linkStatus, feedback: feedbackCard.feedbackStatus, move: moveCard.handoffStatus } }),
    armFailure: () => false,
    respond(tag: string, payload: any): FixtureResponse | null {
      if (tag === 'orchestration.dispatchCommand' && payload?.type === 'runtime-request.respond' && payload.requestId === request.id) {
        if (payload.threadId !== child.id) return { error: 'This approval belongs to the child thread.' };
        if (request.status !== 'pending') return { error: 'Fixture approval already answered.' };
        Object.assign(request, { status: 'resolved', decision: payload.decision, resolvedAt: new Date().toISOString() });
        Object.assign(approval, { status: payload.decision === 'decline' ? 'cancelled' : 'completed', completedAt: request.resolvedAt, updatedAt: request.resolvedAt });
        child.pendingRuntimeRequest = null;
        calls.push({ tag, threadId: payload.threadId, decision: payload.decision });
        return { ok: true };
      }
      // T3 serves peerLinks.list here whether or not this machine advertises peerLinks to Threebot's gateway.
      if (tag === 'peerLinks.list') return { value: { links: LATEST_T3_LINKS } };
      if (tag === 'peerLinks.answerRequest') {
        const answer = payload?.answer;
        const known = LATEST_T3_LINKS.find((link) => link.environmentId === answer?.environmentId);
        if (answer?.type === 'use-existing' && !known) return { error: 'Unknown fixture link.' };
        if (answer?.type === 'link' && (!answer.urls?.[0] || !answer.pairingCode)) return { error: 'A link needs an address and a pairing code.' };
        if (!['use-existing', 'link', 'decline'].includes(answer?.type)) return { error: 'Unknown link answer.' };
        const error = cardCall(tag, { ...payload, answer: answer.type }, linkCard, 'linkStatus');
        if (error) return { error };
        if (answer.type === 'decline') linkCard.linkStatus = 'declined';
        else Object.assign(linkCard, { linkStatus: 'linked', linkedEnvironmentId: known?.environmentId ?? 'fixture-new-link', linkedLabel: known?.label ?? new URL(answer.urls[0]).host, linkedAccess: known?.access ?? answer.access });
        return { ok: true, value: {} };
      }
      if (tag === 'threadHandoff.options') {
        if (payload?.threadId !== moveCard.threadId) return { value: { options: [] } };
        return { value: { options: LATEST_T3_MOVES } };
      }
      if (tag === 'threadHandoff.start' || tag === 'threadHandoff.cancel') {
        const target = LATEST_T3_MOVES.find((option) => option.environmentId === payload?.environmentId);
        if (tag === 'threadHandoff.start' && (!target || target.reason)) return { error: 'That machine cannot take this thread.' };
        const error = cardCall(tag, payload, moveCard, 'handoffStatus');
        if (error) return { error };
        if (tag === 'threadHandoff.cancel') moveCard.handoffStatus = 'declined';
        else {
          Object.assign(moveCard, { handoffStatus: 'accepted', acceptedEnvironmentId: target!.environmentId, acceptedLabel: target!.label });
          moveThread.handoff = { state: 'departed', handoffId: 'fixture-move', environmentId: target!.environmentId, label: target!.label, threadId: 'thread-moved' };
        }
        return { ok: true, value: tag === 'threadHandoff.start' ? { handoffId: 'fixture-move' } : {} };
      }
      if (tag === 'agentFeedback.answerRequest') {
        if (!['send', 'decline'].includes(payload?.answer)) return { error: 'Unknown feedback answer.' };
        const error = cardCall(tag, payload, feedbackCard, 'feedbackStatus');
        if (error) return { error };
        feedbackCard.feedbackStatus = payload.answer === 'send' ? 'sent' : 'declined';
        return { ok: true, value: {} };
      }
      if (tag === 'server.getUsageSummary') {
        calls.push({ tag, sinceDay: payload?.sinceDay, untilDay: payload?.untilDay });
        return { ok: true, value: this.usageSummary };
      }
      if (tag === 'orchestration.forceStopThread') {
        if (payload?.threadId !== beta.id || payload.runId !== run.id) return { error: 'Fixture force stop needs the stuck run.' };
        const at = new Date().toISOString();
        Object.assign(run, { status: 'interrupted', completedAt: at });
        Object.assign(beta, { status: 'interrupted', activityRunStatus: null, activeRunId: null, updatedAt: at });
        items.get(beta.id)!.push(base(beta.id, 'run_interrupt_result', { runId: run.id, scopeId: 'fixture', files: [] }));
        calls.push({ tag, threadId: payload.threadId, runId: payload.runId });
        return { ok: true, value: { outcome: 'killed', sharedWithThreadIds: [] } };
      }
      if (tag === 'pullRequests.detail' || tag === 'pullRequests.checks') {
        const pr = prs.find((p) => p.number === payload?.number && payload.repository === 'example/generic');
        if (!pr) return { error: 'Unknown fixture pull request.' };
        if (tag === 'pullRequests.checks') return { value: { checks: pr.checks.map((status, i) => ({ name: `generic-check-${i + 1}`, status })) } };
        if (pr.number === 24 && pr.reads++ > 0) pr.state = 'merged';
        return { value: { number: pr.number, title: `Generic change ${pr.number}`, state: pr.state, isDraft: pr.isDraft } };
      }
      if (tag === 'scheduledTasks.upsert') {
        const found = tasks.find((t) => t.id === payload?.id);
        if (!found || payload.requireExisting !== true) return { error: 'Fixture routines can only be edited.' };
        if (payload.threadMode !== undefined && !['new_thread', 'continue', 'fresh_session'].includes(payload.threadMode)) return { error: 'Unknown thread mode.' };
        if (payload.gateScript !== undefined && payload.gateScript !== null && (typeof payload.gateScript !== 'string' || !payload.gateScript.trim())) {
          return { error: 'Gate script must be a non-empty string or null.' };
        }
        // Like T3: omitted threadMode or gateScript keeps the stored value; null clears gateScript.
        Object.assign(found, { title: payload.title, prompt: payload.prompt, enabled: payload.enabled, schedule: payload.schedule, threadMode: payload.threadMode ?? found.threadMode });
        if (payload.gateScript === null) delete (found as Record<string, unknown>).gateScript;
        else if (typeof payload.gateScript === 'string') (found as Record<string, unknown>).gateScript = payload.gateScript.trim();
        calls.push({ tag, id: found.id, threadMode: payload.threadMode ?? null, gateScript: payload.gateScript === undefined ? undefined : (found as Record<string, unknown>).gateScript ?? null });
        return { ok: true, value: { task: found }, tasks: true };
      }
      if (tag === 'scheduledTasks.setEnabled') {
        const found = tasks.find((t) => t.id === payload?.id);
        if (!found || typeof payload.enabled !== 'boolean') return { error: 'Unknown fixture routine.' };
        found.enabled = payload.enabled;
        calls.push({ tag, id: found.id, enabled: found.enabled });
        return { ok: true, value: { task: found }, tasks: true };
      }
      return null;
    },
  };
}

// Many object avatars (the sidebar's live cost, the editor's shared objects) and drawings. A drawing is
// an empty, archived "Avatar drawing job" thread with one hidden side chat per option; each side chat
// titled "Avatar drawing: …" answers with a scripted definition. No model draws anything.
const definition = (id: string, name: string, path: string) => ({ version: 1, id, name, body: { path }, eyes: { x: 50, y: 50, spacing: 15, scale: 1 } });
export const AVATAR_OWN = [
  definition('fixture-bean', 'Bean', 'M32 12 C56 6 86 16 88 42 C90 68 72 90 48 90 C24 90 10 72 12 50 C14 30 18 16 32 12 Z'),
  definition('fixture-pebble', 'Pebble', 'M50 14 C74 14 90 30 90 54 C90 76 74 88 50 88 C26 88 10 76 10 54 C10 30 26 14 50 14 Z'),
];
export const AVATAR_DRAWN = definition('fixture-acorn', 'Acorn', 'M50 10 C72 10 88 22 88 38 L82 42 C84 68 70 90 50 90 C30 90 16 68 18 42 L12 38 C12 22 28 10 50 10 Z');
export const AVATAR_SAMPLES = [
  { slug: 'alpha', name: 'Alpha', shape: 'sphere', color: 'teal', primary: true, pinned: true },
  ...['cat', 'ghost', 'rocket', 'mug', 'cloud', 'book', 'bunny', 'lightbulb', 'sprout', 'controller'].map((id, index) => ({
    slug: id, name: id[0].toUpperCase() + id.slice(1), shape: `object:${id}`, primary: false, pinned: true,
    color: ['orange', 'purple', 'blue', 'pink', 'green', 'red', 'yellow', 'teal', 'green', 'violet'][index] })),
  ...AVATAR_OWN.map((own, index) => ({ slug: own.id.slice('fixture-'.length), name: own.name, shape: `object:${own.id}`, avatarDefinition: own, color: ['brown', 'gray'][index], primary: false, pinned: true })),
  // Custom colours at the edges: near-black, near-white and very saturated, on a shape and an object.
  { slug: 'ink', name: 'Ink', shape: 'ball', color: '#15131c', primary: false, pinned: true },
  { slug: 'paper', name: 'Paper', shape: 'squircle', color: '#fbf9f2', primary: false, pinned: true },
  { slug: 'neon', name: 'Neon', shape: 'star', color: '#39ff14', primary: false, pinned: true },
  { slug: 'plum', name: 'Plum', shape: 'object:ghost', color: '#5b2a86', primary: false, pinned: true },
];
export const AVATAR_DRAWING_TITLE = 'Avatar drawing: ';
export const AVATAR_DRAWING_JOB = 'Avatar drawing job';
/** What the avatars scenario says it offers, so the editor's automatic drawing model has a fast pick. */
export const AVATAR_PROVIDERS = [{ instanceId: 'codex', driver: 'codex', displayName: 'Codex', enabled: true, status: 'ready', models: [
  { slug: 'gpt-6-luna', name: 'GPT-6-Luna', capabilities: { optionDescriptors: [
    { id: 'reasoningEffort', label: 'Reasoning', type: 'select', currentValue: 'medium', options: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] },
    { id: 'serviceTier', label: 'Speed', type: 'select', currentValue: 'default', options: [{ id: 'default', label: 'Standard' }, { id: 'priority', label: 'Fast' }] }] } }] }];

export function seedAvatars({ threads, items, runs, model }: { threads: FixtureThread[]; items: Map<string, FixtureItem[]>; runs: Map<string, FixtureRun[]>; model: FixtureModel }) {
  const calls: Record<string, unknown>[] = [];
  const finish = (thread: FixtureThread, text: string, publish: () => void) => {
    const now = new Date().toISOString();
    const run = runs.get(thread.id)?.find((candidate) => candidate.status === 'running');
    if (!run || !thread.title.startsWith(AVATAR_DRAWING_TITLE)) return;
    const entries = items.get(thread.id)!;
    entries.push({ id: `${thread.id}-${entries.length + 1}`, threadId: thread.id, ordinal: entries.length + 1, type: 'assistant_message', messageId: `${thread.id}-reply-${entries.length + 1}`,
      runId: run.id, status: 'completed', title: null, text, startedAt: now, completedAt: now, updatedAt: now, parentItemId: null });
    Object.assign(run, { status: 'completed', completedAt: now });
    Object.assign(thread, { status: 'completed', activityRunStatus: null, activeRunId: null, latestRunCompletedAt: now, updatedAt: now });
    publish();
  };
  return {
    requests: new Map<string, FixtureRequest[]>(threads.map(({ id }) => [id, []])),
    capabilities: { sideChats: true, threadForceStop: true },
    inspect: () => ({ fixtureOnly: true, scenario: 'avatars', liveDelivery: false, calls }),
    armFailure: () => false,
    respond(tag: string, payload: any, { publish }: { publish?: () => void } = {}): FixtureResponse | null {
      // A drawing's empty job: a thread in the Bot's project, archived at once.
      if (tag === 'orchestration.dispatchCommand' && payload?.type === 'thread.create') {
        if (payload.title !== AVATAR_DRAWING_JOB) return { error: 'Fixture creates only avatar drawing jobs.' };
        const now = new Date().toISOString();
        threads.push({ ...threads[0], id: payload.threadId, projectId: payload.projectId, title: payload.title, modelSelection: payload.modelSelection, runtimeMode: payload.runtimeMode, status: 'idle', activityRunStatus: null, activeRunId: null, latestRunId: null,
          latestRunCompletedAt: null, latestVisibleMessage: null, lastVisitedAt: now, createdAt: now, updatedAt: now, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: payload.threadId } });
        items.set(payload.threadId, []); runs.set(payload.threadId, []);
        calls.push({ type: 'thread.create', title: payload.title, modelSelection: payload.modelSelection });
        return { value: { sequence: 0 } };
      }
      // "refused" turns down option 2's message, as a T3 that rejects one dispatch would.
      if (tag === 'orchestration.dispatchCommand' && payload?.type === 'message.dispatch' && /option 2 of/.test(payload.text ?? '')
        && /refused/i.test(threads.find((thread) => thread.id === payload.threadId)?.title ?? '')) return { error: 'Fixture refused this drawing option.' };
      if (tag === 'orchestration.dispatchCommand' && payload?.type === 'thread.archive') {
        const job = threads.find((thread) => thread.id === payload.threadId && thread.title === AVATAR_DRAWING_JOB);
        if (!job) return null;
        job.archivedAt = new Date().toISOString();
        calls.push({ type: 'thread.archive' });
        return { value: { sequence: 0 } };
      }
      if (tag === 'orchestration.dispatchCommand' && payload?.type === 'thread.fork') {
        const source = threads.find((thread) => thread.id === payload.sourceThreadId);
        if (!source || !payload.sideChat) return { error: 'Fixture forks are side chats of a known thread.' };
        const now = new Date().toISOString();
        // A side chat starts from its source's history; a drawing job has none.
        threads.push({ ...source, archivedAt: null, id: payload.targetThreadId, title: payload.title ?? 'Side chat', status: 'idle', activityRunStatus: null, activeRunId: null, latestRunId: null,
          latestRunCompletedAt: null, lastVisitedAt: now, createdAt: now, updatedAt: now, lineage: { parentThreadId: source.id, relationshipToParent: 'fork', rootThreadId: source.lineage.rootThreadId, sideChat: true } });
        items.set(payload.targetThreadId, []); runs.set(payload.targetThreadId, []);
        if (source.title !== AVATAR_DRAWING_JOB) items.set(payload.targetThreadId, [...(items.get(source.id) ?? [])]);
        calls.push({ type: 'thread.fork', title: payload.title, sourceThreadId: source.id, history: items.get(payload.targetThreadId)!.length });
        return { value: { sequence: 0 } };
      }
      if (tag === 'orchestration.dispatchCommand' && payload?.type === 'thread.delete') {
        const index = threads.findIndex((thread) => thread.id === payload.threadId);
        if (index < 0 || !(threads[index].lineage.sideChat || threads[index].title === AVATAR_DRAWING_JOB)) return { error: 'Fixture deletes only side chats and drawing jobs.' };
        // As in T3, deleting a thread takes its side chats with it.
        for (const doomed of threads.filter((thread) => thread.id === payload.threadId || thread.lineage.parentThreadId === payload.threadId).map((thread) => thread.id)) {
          threads.splice(threads.findIndex((thread) => thread.id === doomed), 1); items.delete(doomed); runs.delete(doomed);
        }
        calls.push({ type: 'thread.delete' });
        return { value: { sequence: 0 } };
      }
      return null;
    },
    /**
     * After a drawing request lands: a valid definition. "broken" answers with an invalid one first and a
     * valid one when asked to fix it; "hopeless" never validates. "slow" takes 30s; the rest take 6s.
     */
    afterMessage(thread: FixtureThread, text: string, publish: () => void) {
      if (!thread.title.startsWith(AVATAR_DRAWING_TITLE)) return;
      calls.push({ type: 'message.dispatch', threadId: thread.id, text, model: thread.modelSelection });
      const option = Number(text.match(/option (\d+) of/)?.[1] ?? 1);
      const fixing = /didn't validate/.test(text);
      const broken = /hopeless/i.test(thread.title) || (/broken/i.test(thread.title) && !fixing);
      const drawn = { ...AVATAR_DRAWN, id: `${AVATAR_DRAWN.id}-${option}`, name: ['Acorn', 'Tall acorn', 'Round acorn'][option - 1] ?? 'Acorn' };
      const reply = broken
        ? 'Here it is:\n\n```json\n' + JSON.stringify({ ...drawn, body: { path: '' } }) + '\n```'
        : 'Here it is:\n\n```json\n' + JSON.stringify(drawn, null, 2) + '\n```';
      setTimeout(() => finish(thread, reply, publish), /slow/i.test(thread.title) ? 30000 : fixing ? 2000 : 6000);
    },
    model,
  };
}

// Bots doing different things at once, for the activity-driven avatars. Alpha walks
// through a scripted turn (thinking, searching, writing, a command, a subagent, a
// message to another Bot) and finishes; the rest hold one shell-level activity, and
// Theta keeps waking up for short runs. Synthetic shells and items only.
export const ACTIVITY_SAMPLES = [
  { slug: 'alpha', name: 'Alpha', shape: 'object:cat', color: 'purple', primary: true },
  { slug: 'beta', name: 'Beta', shape: 'clover', color: 'orange', primary: false, pinned: true },
  { slug: 'gamma', name: 'Gamma', shape: 'sparkle', color: 'purple', primary: false },
  { slug: 'delta', name: 'Delta', shape: 'object:book', color: 'blue', primary: false, pinned: true },
  { slug: 'epsilon', name: 'Epsilon', shape: 'object:lightbulb', color: 'pink', primary: false, pinned: true },
  { slug: 'zeta', name: 'Zeta', shape: 'object:ghost', color: 'teal', primary: false, pinned: true, material: 'fluffy' },
  { slug: 'eta', name: 'Eta', shape: 'object:cloud', color: 'green', primary: false, pinned: true },
  { slug: 'theta', name: 'Theta', shape: 'object:rocket', color: 'teal', primary: false, pinned: true, material: 'glass' },
  { slug: 'iota', name: 'Iota', shape: 't3', color: 'purple', primary: false },
  { slug: 'kappa', name: 'Kappa', shape: 'squircle', color: 'blue', primary: false },
  { slug: 'lambda', name: 'Lambda', shape: 'flower', color: 'pink', primary: false },
  { slug: 'mu', name: 'Mu', shape: 'gem', color: 'orange', primary: false },
  { slug: 'nu', name: 'Nu', shape: 't3', color: 'purple', primary: false },
  { slug: 'xi', name: 'Xi', shape: 'star', color: 'green', primary: false },
];
export const ACTIVITY_STEP_MS = 2600;
const ALPHA_SCRIPT: [string, { title?: string; [key: string]: unknown }][] = [
  ['reasoning', {}],
  ['web_search', { query: 'generic sample query' }],
  ['assistant_message', { text: 'Writing a generic sample reply…', streaming: true }],
  ['command_execution', { command: 'echo sample', title: 'Run a sample command' }],
  ['subagent', { title: 'Sample helper' }],
  ['dynamic_tool', { toolName: 'mcp__t3-code__t3_thread_send' }],
  ['file_change', { fileName: 'notes/sample.md' }],
  ['done', {}],
  ['rest', {}],
];

export function seedActivity({ threads, items, runs, model }: { threads: FixtureThread[]; items: Map<string, FixtureItem[]>; runs: Map<string, FixtureRun[]>; model: FixtureModel }) {
  const now = () => new Date().toISOString();
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const thread = (slug: string) => threads.find((t) => t.id === `thread-${slug}`)!;
  const start = (t: FixtureThread, status = 'running') => {
    const list = runs.get(t.id)!;
    const run: FixtureRun = { id: `${t.id}-run-${list.length + 1}`, ordinal: list.length + 1, status, requestedAt: now(), startedAt: now(), completedAt: null, modelSelection: model };
    list.push(run);
    Object.assign(t, { status, activityRunStatus: status, activeRunId: run.id, latestRunId: run.id, latestRunStartedAt: run.startedAt, latestRunCompletedAt: null, updatedAt: now() });
    return run;
  };
  const finish = (t: FixtureThread, startedAgo = 0) => {
    const at = now();
    for (const run of runs.get(t.id)!) if (run.status === 'running') Object.assign(run, { status: 'completed', completedAt: at });
    Object.assign(t, { status: 'completed', activityRunStatus: null, activeRunId: null, latestRunCompletedAt: at, lastVisitedAt: at, updatedAt: at,
      ...(startedAgo ? { latestRunStartedAt: ago(startedAgo) } : {}) });
  };
  for (const t of threads) Object.assign(t, { lastVisitedAt: now(), latestRunCompletedAt: ago(5 * 60_000), latestUserMessageAt: ago(5 * 60_000), createdAt: ago(86_400_000), status: 'completed' });
  for (const slug of ['beta', 'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'zeta']) start(thread(slug));
  start(thread('gamma'), 'starting');
  Object.assign(thread('delta'), { pendingRuntimeRequest: { id: 'fixture-activity-question', kind: 'user_input', blocking: true } });
  Object.assign(thread('epsilon'), { status: 'failed', lastErrorClass: 'provider_error', lastError: 'Synthetic failure for the fixture.' });
  Object.assign(thread('eta'), { latestRunCompletedAt: ago(40 * 60_000), latestUserMessageAt: ago(40 * 60_000) });
  Object.assign(thread('theta'), { latestRunCompletedAt: ago(5 * 3_600_000), latestUserMessageAt: ago(5 * 3_600_000) });

  const alpha = thread('alpha');
  let step = 0;
  let run: FixtureRun | null = null;
  let thetaTicks = 0;
  const advance = () => {
    const [type, extra] = ALPHA_SCRIPT[step % ALPHA_SCRIPT.length];
    const list = items.get(alpha.id)!;
    for (const item of list) if (item.runId && item.status === 'running') Object.assign(item, { status: 'completed', streaming: false, completedAt: now(), updatedAt: now() });
    if (type === 'done') { finish(alpha, 3 * 60_000); run = null; }
    else if (type !== 'rest') {
      if (!run) run = start(alpha);
      const ordinal = Math.max(0, ...list.map((item) => item.ordinal)) + 1;
      list.push({ id: `${alpha.id}-activity-${ordinal}`, threadId: alpha.id, ordinal, type, runId: run.id, status: 'running', title: extra.title ?? null,
        startedAt: now(), completedAt: null, updatedAt: now(), parentItemId: null, ...extra });
    }
    step++;
    // Theta sleeps, wakes for a short run, cheers, and nods off again.
    const theta = thread('theta');
    thetaTicks++;
    if (thetaTicks % 6 === 2) start(theta);
    else if (thetaTicks % 6 === 4) finish(theta);
    else if (thetaTicks % 6 === 0) Object.assign(theta, { latestRunCompletedAt: ago(5 * 3_600_000), latestUserMessageAt: ago(5 * 3_600_000), status: 'completed' });
  };
  advance();
  return {
    start(publish: () => void) {
      const timer = setInterval(() => { advance(); publish(); }, ACTIVITY_STEP_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    },
  };
}

// T3 0.1.8 nightly: 4-byte little-endian options length, options JSON, then 16 kHz mono Float32 PCM (at most 5 minutes).
const SPEECH_MAX_PCM = 16000 * 4 * 300;
export const FIXTURE_SPEECH_MAX_BODY = SPEECH_MAX_PCM + 128000 + 4;
function fixtureTranscribe(body: Buffer): { status: number; body: Record<string, unknown> } {
  const invalid = { status: 400, body: { _tag: 'EnvironmentRequestInvalidError', code: 'invalid_request', reason: 'invalid_audio', traceId: 'fixture' } };
  if (body.length < 4) return invalid;
  const length = body.readUInt32LE(0);
  if (length > 128000 || 4 + length >= body.length) return invalid;
  let options: Record<string, unknown>;
  try { options = JSON.parse(body.subarray(4, 4 + length).toString('utf8')); } catch { return invalid; }
  const keys = ['speechLanguage', 'speechTranslateToEnglish', 'speechCustomWords', 'speechRemoveFillerWords'];
  if (!options || typeof options !== 'object' || keys.some((key) => !(key in options)) || typeof options.speechLanguage !== 'string' || options.speechLanguage.length < 2) return invalid;
  const pcm = body.length - 4 - length;
  if (pcm % 4 || pcm > SPEECH_MAX_PCM) return invalid;
  return { status: 200, body: { text: `Fixture transcript: ${(pcm / 4 / 16000).toFixed(1)} seconds in ${options.speechLanguage}` } };
}

/**
 * The release-notes scenario: a GitHub-API-shaped release list the gateway reads through
 * THREEBOT_RELEASES_URL. The next version has notes in scripts/release-notes.mts's format (T3 Code's);
 * the running one has GitHub's own generated notes, as Threebot's releases had before. Invented content,
 * except the logins, which are this repo's real contributors so their avatars load.
 */
export function fixtureReleases(current: string) {
  const [major, minor, patch] = current.split(/[.-]/).map(Number);
  const next = `${major}.${minor}.${patch + 1}`, previous = `${major}.${minor}.${Math.max(0, patch - 1)}`;
  const repo = 'https://github.com/swk-tools/threebot';
  const pr = (n: number) => `${repo}/pull/${n}`;
  const asset = (v: string, name: string) => ({ name, browser_download_url: `http://127.0.0.1:9/v${v}/${name}` });
  const release = (v: string, body: string, publishedAt: string) => ({ tag_name: `v${v}`, draft: false, prerelease: false, body, html_url: `${repo}/releases/tag/v${v}`, published_at: publishedAt,
    assets: [asset(v, `threebot-${v}.tar.gz`), asset(v, 'SHA256SUMS')] });
  const nextBody = `**v${next}** · 9 changes from 4 contributors

- **Release notes in the app.** See what changed in an update, with who made each change.
- **Web Push.** Get a notification on your phone when a Bot needs you.
- **Mac app.** Run Threebot in its own window on your Mac (beta).

### Plus 6 more changes.

<details>
<summary>Full changelog</summary>

## What's Changed
* Show release notes with their authors in the app by @RokaSwK in ${pr(59)}
* Add Web Push notifications by @cristianbdev in ${pr(41)}
* Mac app: Threebot in a native window by @mertbozkir in ${pr(43)}
* Keep the model picker's favorites per machine by @cristianbdev in ${pr(52)}
* Bump vite from 7.1.0 to 7.1.2 by @dependabot in ${pr(53)}
* Fix the update chip on narrow sidebars by @RokaSwK in ${pr(54)}
* <img src=x onerror="alert('release body')">Release bodies are untrusted text by @RokaSwK in ${pr(55)}
* Show linked machines' threads in search by @t3dotgg in ${pr(56)}
* Threebot ${next} by @RokaSwK in ${pr(57)}

## New Contributors
* @t3dotgg made their first contribution in ${pr(56)}

**Full Changelog**: ${repo}/compare/v${current}...v${next}

</details>
`;
  const currentBody = `## What's Changed
* Landing: show the GitHub star count by @RokaSwK in ${pr(35)}
* Add durable Bot memory by @cristianbdev in ${pr(39)}
* Make memory a Markdown file that the Bot and you both edit by @RokaSwK in ${pr(46)}
* Threebot ${current} by @RokaSwK in ${pr(48)}

**Full Changelog**: ${repo}/compare/v${previous}...v${current}`;
  return {
    next, previous,
    list: [release(next, nextBody, new Date(Date.now() - 2 * 3600_000).toISOString()), release(current, currentBody, new Date(Date.now() - 3 * 86400_000).toISOString())],
  };
}

/** Threebot's Work page, including a routine whose conversation has no Bot parent. */
export function seedWork({ threads, items, runs, model, routineDelegated = false }: {
  routineDelegated?: boolean; threads: FixtureThread[]; items: Map<string, FixtureItem[]>; runs: Map<string, FixtureRun[]>; model: FixtureModel;
}) {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const present = (thread: FixtureThread, title: string, status: string, minutes: number) => {
    const at = ago(minutes);
    const live = status === 'running' || status === 'waiting';
    const run = { id: `run-${thread.id}`, ordinal: 1, status, requestedAt: at, startedAt: at, completedAt: live ? null : at, modelSelection: model };
    Object.assign(thread, { title, status, latestRunId: run.id, activeRunId: live ? run.id : null, latestRunStartedAt: at, latestRunCompletedAt: run.completedAt, updatedAt: at });
    runs.set(thread.id, [run]);
    return run;
  };
  const alpha = threads.find((thread) => thread.id === 'thread-alpha')!;
  const beta = threads.find((thread) => thread.id === 'thread-beta')!;
  const gamma = threads.find((thread) => thread.id === 'thread-gamma')!;
  const approval = threads.find((thread) => thread.id === 'thread-alpha-child')!;
  const addThread = (id: string, parent: FixtureThread, sideChat = false): FixtureThread => {
    const thread = { ...parent, id, pendingRuntimeRequest: null, lineage: { parentThreadId: sideChat ? parent.id : null, relationshipToParent: sideChat ? 'fork' : null, rootThreadId: sideChat ? parent.id : id, sideChat } };
    threads.push(thread);
    items.set(id, []);
    return thread;
  };
  const side = addThread('thread-work-side', beta, true);
  const routine = addThread('thread-work-routine', gamma);
  const stopped = addThread('thread-work-cancelled', alpha, true);
  const unrelated = addThread('thread-work-personal', gamma);
  const old = addThread('thread-work-old', beta, true);
  const job = present(routine, 'Check the docs links', routineDelegated ? 'completed' : 'running', routineDelegated ? 25 * 60 : 11);
  const task = { id: 'work-docs', title: routine.title, projectId: routine.projectId, threadId: null, threadMode: 'new_thread', enabled: true, schedule: { type: 'interval', everyMs: 3_600_000 } };
  items.get(routine.id)!.push({ id: 'work-routine-message', threadId: routine.id, runId: job.id, type: 'user_message', ordinal: 1, status: 'completed', startedAt: job.startedAt, completedAt: job.startedAt, updatedAt: job.startedAt, text: 'Check the docs links.', scheduledTaskId: task.id });
  present(alpha, 'Draft the release notes', 'running', 4);
  present(beta, 'Update the style guide', 'completed', 24);
  present(gamma, 'Export the inventory', 'failed', 43);
  // Native subagents have a shell but no run. Their parent records the result.
  const finishedAt = ago(56);
  Object.assign(stopped, { title: 'Try the new report layout', updatedAt: finishedAt, latestRunCompletedAt: null });
  stopped.lineage = { parentThreadId: alpha.id, rootThreadId: alpha.id, relationshipToParent: 'subagent' };
  const native = { id: 'work-native', title: stopped.title, status: 'interrupted', childThreadId: stopped.id, startedAt: ago(58), completedAt: finishedAt, updatedAt: finishedAt, result: null };
  const subagents = new Map([[alpha.id, [native]]]);
  present(old, 'Older than a day', 'completed', 25 * 60);
  present(unrelated, 'Personal work in the same project', 'running', 6);
  const requests = new Map<string, FixtureRequest[]>();
  const ask = (thread: FixtureThread, title: string, kind: string, extra: Partial<FixtureItem>) => {
    const run = present(thread, title, 'waiting', 2);
    const request = { id: `request-${thread.id}`, kind, status: 'pending', responseCapability: { type: 'live' }, createdAt: run.startedAt, resolvedAt: null };
    thread.pendingRuntimeRequest = { id: request.id, kind, blocking: true };
    requests.set(thread.id, [request]);
    items.get(thread.id)!.push({ id: `card-${thread.id}`, threadId: thread.id, runId: run.id, ordinal: 1, type: kind === 'user_input' ? 'user_input_request' : 'approval_request', status: 'waiting', startedAt: run.startedAt, updatedAt: run.startedAt, completedAt: null, requestId: request.id, ...extra });
  };
  ask(approval, 'Review the build output', 'command', { requestKind: 'command', title: 'List the files in the build folder', prompt: 'ls ./build', options: [{ decision: 'accept', label: 'Allow once' }, { decision: 'decline', label: 'Deny' }] });
  ask(side, 'Plan the team offsite', 'user_input', { questions: [{ id: 'day', question: 'Which day works for the offsite?', options: [{ label: 'Tuesday' }, { label: 'Thursday' }], allowCustomAnswer: false }] });
  const calls: { threadId: string; requestId: string }[] = [];
  return {
    tasks: [task], requests, subagents, inspect: () => ({ calls }), armFailure: () => false,
    respond(tag: string, payload: { type?: string; threadId?: string; requestId?: string }): FixtureResponse | null {
      if (tag !== 'orchestration.dispatchCommand' || payload.type !== 'runtime-request.respond') return null;
      const thread = threads.find((entry) => entry.id === payload.threadId);
      const request = thread && requests.get(thread.id)?.find((entry) => entry.id === payload.requestId);
      if (!thread || !request || request.status !== 'pending') return { error: 'Unknown work request' };
      request.status = 'resolved';
      thread.pendingRuntimeRequest = null;
      present(thread, thread.title, 'completed', 0);
      calls.push({ threadId: thread.id, requestId: request.id });
      return { ok: true };
    },
  } satisfies FixtureInteractions & { tasks: unknown[]; subagents: unknown };
}

/**
 * Alpha with several conversations of its own (topics), and beside them in the same T3 project every kind of
 * thread that isn't one: routine runs, a room's, a delegated task, a side chat, a worktree, a moved thread.
 * Beta has none. `TOPIC_TITLES` is what Alpha's list shows, in order.
 */
export const TOPIC_TITLES = {
  open: ['Which e-reader to buy', 'Trip to Japan in spring', 'Solar panel quotes', 'Morning brief', 'Questions for the accountant about next year'],
  closed: ['Selling the old laptop', 'Birthday ideas'],
};
export function seedTopics({ threads, items, runs, model }: {
  threads: FixtureThread[]; items: Map<string, FixtureItem[]>; runs: Map<string, FixtureRun[]>; model: FixtureModel;
}) {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const alpha = threads.find((thread) => thread.id === 'thread-alpha')!;
  Object.assign(alpha, { title: 'Alpha', latestUserAuthoredMessageAt: alpha.latestUserMessageAt, createdBy: 'user' });
  items.set(alpha.id, [['user_message', 'What can you keep track of for me?'], ['assistant_message', 'Anything you ask about more than once. Give each subject its own topic and I keep them apart.']].map(([type, text], index) => (
    { ...items.get(alpha.id)![0], id: `${alpha.id}-${index + 1}`, ordinal: index + 1, type, text, attachments: [] })));
  const task = { id: 'topics-brief', title: 'Morning brief', projectId: alpha.projectId, threadId: null, threadMode: 'new_thread', enabled: true, schedule: { type: 'fixed_time', timeOfDay: '08:00' }, runCount: 2, lastRunAt: ago(15), lastRunStatus: 'succeeded' };
  type Turn = { ask: string; answer?: string; routine?: boolean; agent?: boolean };
  const add = (id: string, title: string, minutes: number, turns: Turn[], extra: Partial<FixtureThread> = {}) => {
    const at = (index: number) => ago(minutes + (turns.length - 1 - index) * 30);
    const last = turns.length ? at(turns.length - 1) : null;
    const authored = turns.flatMap((turn, index) => turn.routine || turn.agent ? [] : [at(index)]).at(-1) ?? null;
    const open = turns.length > 0 && !turns.at(-1)!.answer;
    const thread: FixtureThread = { ...alpha, id, title, pendingRuntimeRequest: null, status: turns.length ? open ? 'running' : 'completed' : 'idle',
      activeRunId: open ? `run-${id}-${turns.length}` : null, latestRunId: turns.length ? `run-${id}-${turns.length}` : null, activityRunStatus: open ? 'running' : null,
      latestRunStartedAt: last ?? undefined, latestRunCompletedAt: open ? null : last, latestUserMessageAt: last, latestUserAuthoredMessageAt: authored,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, lastVisitedAt: ago(0), createdAt: turns.length ? at(0) : ago(minutes), updatedAt: last ?? ago(minutes), ...extra };
    threads.push(thread);
    runs.set(id, turns.map((turn, index) => ({ id: `run-${id}-${index + 1}`, threadId: id, userMessageId: `message-${id}-${index + 1}`, ordinal: index + 1, status: turn.answer ? 'completed' : 'running', requestedAt: at(index), startedAt: at(index), completedAt: turn.answer ? at(index) : null, modelSelection: model })));
    items.set(id, turns.flatMap((turn, index) => {
      const base = { threadId: id, runId: `run-${id}-${index + 1}`, status: 'completed', startedAt: at(index), completedAt: at(index), updatedAt: at(index) };
      return [
        { ...base, id: `ask-${id}-${index + 1}`, ordinal: index * 2 + 1, type: 'user_message', messageId: `message-${id}-${index + 1}`, text: turn.ask, createdBy: turn.agent ? 'agent' : 'user', creationSource: turn.agent ? 'mcp' : 'web', ...(turn.routine ? { scheduledTaskId: task.id } : {}), attachments: [] },
        ...(turn.answer ? [{ ...base, id: `answer-${id}-${index + 1}`, ordinal: index * 2 + 2, type: 'assistant_message', text: turn.answer }] : []),
      ];
    }));
    return thread;
  };
  const settled = (minutes: number) => ({ settledOverride: 'settled', settledAt: ago(minutes) });
  const reader = add('topic-reader', 'Which e-reader to buy', 2, [{ ask: 'I read mostly at night and borrow from the library. Which e-reader should I get?' }], { status: 'waiting', activityRunStatus: 'waiting' });
  const request: FixtureRequest = { id: 'topic-reader-question', kind: 'user_input', status: 'pending', responseCapability: { type: 'live' }, createdAt: reader.updatedAt, resolvedAt: null };
  reader.pendingRuntimeRequest = { id: request.id, kind: request.kind, blocking: true };
  items.get(reader.id)!.push({ id: 'topic-reader-card', threadId: reader.id, runId: reader.activeRunId, ordinal: 2, type: 'user_input_request', status: 'waiting', startedAt: reader.updatedAt, completedAt: null, updatedAt: reader.updatedAt, requestId: request.id, questions: [{ id: 'size', question: 'Do you prefer a small one for travel or a bigger screen?', options: [{ label: 'Small' }, { label: 'Bigger screen' }], allowCustomAnswer: false }] });
  add('topic-japan', 'Trip to Japan in spring', 4, [{ ask: 'Compare two weeks in Kyushu with the usual Tokyo and Kyoto route.', answer: 'Kyushu is quieter and cheaper in April. I wrote both routes down with costs.' }, { ask: 'Go deeper on Kyushu, by train.' }]);
  add('topic-solar', 'Solar panel quotes', 26, [{ ask: 'Find three installers near me and compare their quotes.', answer: 'Three quotes compared. The middle one has the best warranty.' }], { lastVisitedAt: ago(60) });
  // A conversation the user started and named like the routine is still theirs.
  add('topic-brief', 'Morning brief', 180, [{ ask: 'Help me decide what a good morning brief should have.', answer: 'Weather, calendar, and the two or three mails that need an answer today.' }]);
  add('topic-tax', 'Questions for the accountant about next year', 60 * 24 * 3, [{ ask: 'Collect my open tax questions for the accountant.', answer: 'Four questions collected, the home office one first.' }]);
  add('topic-laptop', 'Selling the old laptop', 60 * 24 * 12, [{ ask: 'What is my old laptop worth?', answer: 'Around 350 € second hand.' }], settled(60 * 24 * 5));
  add('topic-birthday', 'Birthday ideas', 60 * 24 * 20, [{ ask: 'Ideas for a birthday present under 50 €?', answer: 'A board game for two, or a short cooking class.' }], settled(60 * 24 * 13));
  // None of these is a topic.
  add('not-routine', 'Morning brief', 15, [{ ask: 'Prepare the morning brief.', routine: true, answer: 'Clear day, one meeting at 11.' }]);
  add('not-routine-replied', 'Morning brief', 1500, [{ ask: 'Prepare the morning brief.', routine: true, answer: 'Rain until noon.' }, { ask: 'Thanks. Any mail?', answer: 'Two newsletters.' }]);
  add('threebot-routine:sample', 'Weekly review', 2000, [{ ask: 'Run the weekly review.', answer: 'Nothing pending.' }]);
  add('not-bot-launched', 'Background check', 90, [{ ask: 'Check the sample links.', agent: true, answer: 'All links work.' }]);
  add('not-delegated', 'Delegated research', 80, [{ ask: 'Look into it.', answer: 'Done.' }], { delegatedFrom: { environmentId: 'fixture-peer', threadId: 'thread-peer' } });
  add('not-side-chat', 'Quick aside', 70, [{ ask: 'What was that word?', answer: 'Kyushu.' }], { lineage: { parentThreadId: alpha.id, relationshipToParent: 'fork', rootThreadId: alpha.id, sideChat: true } });
  add('not-worktree', 'Work on a branch', 65, [{ ask: 'Try it on a branch.', answer: 'Done on a branch.' }], { worktreePath: '/sample/worktree' });
  add('not-here', 'Moved to the laptop', 60, [{ ask: 'Continue on the laptop.', answer: 'Moved.' }], { handoff: { state: 'departed', handoffId: 'sample', environmentId: 'fixture-peer', label: 'Laptop' } });
  add('not-archived', 'Archived conversation', 50, [{ ask: 'Old one.', answer: 'Archived.' }], { archivedAt: ago(40) });
  return {
    tasks: [task], requests: new Map([[reader.id, [request]]]), inspect: () => ({ fixtureOnly: true, scenario: 'topics', liveDelivery: false }), armFailure: () => false,
    respond(tag: string, payload: { type?: string; requestId?: string }): FixtureResponse | null {
      if (tag !== 'orchestration.dispatchCommand' || payload.type !== 'runtime-request.respond' || payload.requestId !== request.id) return null;
      const now = new Date().toISOString();
      request.status = 'resolved'; request.resolvedAt = now;
      Object.assign(items.get(reader.id)!.at(-1)!, { status: 'completed', completedAt: now, updatedAt: now });
      Object.assign(runs.get(reader.id)![0], { status: 'completed', completedAt: now });
      Object.assign(reader, { pendingRuntimeRequest: null, status: 'completed', activityRunStatus: null, activeRunId: null, latestRunCompletedAt: now, updatedAt: now });
      return { ok: true };
    },
  } satisfies FixtureInteractions & { tasks: unknown[] };
}

// T3 Code's MCP server settings (late 2026): `mcpServers` and each project's `projectSettingsOverrides[id].mcpServers`,
// `tools.list`, and `provider.mcpSignIn.*`. The same T3 Code (0.1.14+) has `disabledSkills`, skill names off for every
// project, and each project's `disabledSkills` map (`true` off, `false` back on, a missing name inherits). Like T3, a sensitive value moves to a secret store and every
// answer shows it as `{ value: "", valueRedacted: true }`. Every value here is a dummy.
export const MCP_DUMMY_SECRET = 'fixture-mcp-dummy-secret';
export const MCP_SIGN_IN_URL = 'https://auth.fixture.invalid/approve?client=fixture';
// Server icons as T3 sends them: small image data URLs, a PNG and an SVG. Drawn here, so no real logo.
const MCP_ICON_PNG_BYTES = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAAAflBMVEVMaXEOdm4Odm0OdW4Lc2gOdW4OdW4Odm0Pdm0Pdm4PdW8Odm0Pdm4Odm0PdW0PdmwPdW4McnIPdm4MeW0OdW7///8Pdm78/f3W5+Y3jYYUeXGUwr4VeXGXxMDy9/f1+fmVwr+/2tj0+fg4joeZxcLX6Ofz+PiXw8CaxsLB3Nmzf3iQAAAAFXRSTlMA8fTwFvPO8lT+Vc+DzYJShBSBFdDr0xHfAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAqUlEQVQ4y6WTyRaDIAxFnxYF61gtOHce//8HS3XTcyrJwrvNBQ5JHgCIIvbNH36YCExspXEg1VSPjJPIGkIaAq9CYUgy7GkhREALEobhR9Azx/vzSgqW+jXQgtbvgRH0jRPqlhH0iRMaTnhwwmH1E/3ab45Mo84dPayxI4Z1afp2edyOhZF03UPMLW1CCyUTnM0OUFT08m84lec8n8/xrrJ0IT5BWtr78QEdiFN6gu99BwAAAABJRU5ErkJggg==';
export const MCP_ICON_PNG = `data:image/png;base64,${MCP_ICON_PNG_BYTES}`;
export const MCP_ICON_SVG = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#7c3aed"/><path d="M9 11h14v12H9z" fill="#fff"/><path d="M9 14h14" stroke="#7c3aed" stroke-width="2"/></svg>').toString('base64')}`;
/** The gateway list T3's Labs MCP Gateway gives (`mcpGateway.servers`), and the icons its `serverIcons` gives. */
const MCP_GATEWAY_ICONS: Record<string, string> = { docs: MCP_ICON_PNG, calendar: MCP_ICON_SVG };
type McpVariable = { name: string; value: string; sensitive?: boolean; valueRedacted?: boolean };
type McpEntry = { enabled?: boolean; transport?: { type: 'stdio'; command: string; args?: string[]; env?: McpVariable[] } | { type: 'http'; url: string; headers?: McpVariable[]; oauth?: { clientId: string; clientSecret?: Omit<McpVariable, 'name'> } } };
/** A linked machine's servers as its `t3_mcp_servers_read` shows them. */
export const MCP_LINKED_SERVERS = {
  'work-docs': { enabled: true, url: 'https://docs.example.invalid/mcp', headers: { Authorization: { stored: true }, 'X-Team': 'sample' } },
  'work-tracker': { enabled: true, command: 'npx', args: ['-y', 'sample-tracker-mcp'], env: { TRACKER_TOKEN: { stored: true }, TRACKER_REGION: 'eu' } },
  'work-calendar': { enabled: false, url: 'https://calendar.example.invalid/mcp', headers: {}, oauth: { clientId: 'sample-client.apps.example.invalid', clientSecret: { stored: true } } },
};

export function seedMcp({ projects, items, stamp }: { projects: { id: string }[]; items: Map<string, FixtureItem[]>; stamp: string }) {
  // Claude's notice in Alpha's chat that the calendar server needs a sign-in.
  const alpha = items.get('thread-alpha')!;
  alpha.push({ id: 'thread-alpha-mcp-sign-in', threadId: 'thread-alpha', ordinal: alpha.length + 1, type: 'system_notice', status: 'completed', runId: null,
    title: 'MCP server calendar needs a sign-in', message: 'The calendar MCP server needs a sign-in before Claude can use it.', mcpSignIn: { server: 'calendar' },
    providerThreadId: 'provider-alpha', startedAt: stamp, completedAt: stamp, updatedAt: stamp, parentItemId: null });
  alpha.push({ id: 'thread-alpha-mcp-startup', threadId: 'thread-alpha', ordinal: alpha.length + 1, type: 'system_notice', status: 'completed', runId: null,
    title: 'MCP startup warning', message: 'MCP client for `tracker` failed to start: MCP startup failed: handshaking with MCP server failed: Transport [sample::worker] HTTP 500: Internal Server Error',
    startedAt: stamp, completedAt: stamp, updatedAt: stamp, parentItemId: null });
  const vault = new Map<string, string>([['docs/Authorization', `Bearer ${MCP_DUMMY_SECRET}`], ['tracker/TRACKER_TOKEN', MCP_DUMMY_SECRET]]);
  const settings: { mcpServers: Record<string, McpEntry>; disabledSkills: string[]; projectSettingsOverrides: Record<string, { mcpServers?: Record<string, McpEntry>; disabledSkills?: Record<string, boolean> } & Record<string, unknown>> } = {
    disabledSkills: ['fixture-off-everywhere'],
    mcpServers: {
      docs: { enabled: true, transport: { type: 'http', url: 'https://docs.example.invalid/mcp', headers: [{ name: 'Authorization', value: '', sensitive: true, valueRedacted: true }] } },
      tracker: { enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', 'sample-tracker-mcp'], env: [{ name: 'TRACKER_TOKEN', value: '', sensitive: true, valueRedacted: true }, { name: 'TRACKER_REGION', value: 'eu', sensitive: false }] } },
      calendar: { enabled: true, transport: { type: 'http', url: 'https://calendar.example.invalid/mcp', headers: [] } },
      files: { enabled: false, transport: { type: 'stdio', command: 'sample-files-mcp', args: [], env: [] } },
    },
    // Beta keeps the work servers off; Gamma adds one of its own.
    projectSettingsOverrides: {
      'project-beta': { mcpServers: { docs: { enabled: false }, tracker: { enabled: false } }, disabledSkills: { 'fixture-review': false } },
      'project-gamma': { mcpServers: { printer: { enabled: true, transport: { type: 'stdio', command: 'sample-printer-mcp', args: ['--port', '7125'], env: [] } } } },
    },
  };
  const signIns: { step: string; server: string; threadId: string; projectId?: string }[] = [];
  // The agent finishes a sign-in on its own callback page, as when the browser is on its machine:
  // here 2 s after Threebot first checks, so a test (or a screenshot) sees both states.
  const finishedByAgent = new Set<string>();
  const finishing = new Set<string>();
  const secretKey = (owner: string, server: string, name: string) => `${owner === 'environment' ? '' : owner + ':'}${server}/${name}`;
  const store = (owner: string, servers: Record<string, McpEntry | null>) => {
    for (const [server, entry] of Object.entries(servers)) {
      const transport = entry?.transport;
      const variables = !transport ? [] : transport.type === 'stdio' ? transport.env ?? [] : [...(transport.headers ?? []), ...(transport.oauth?.clientSecret ? [{ name: 'clientSecret', ...transport.oauth.clientSecret }] : [])];
      for (const variable of variables) {
        if (!variable.sensitive || (variable.valueRedacted && !variable.value)) continue;
        vault.set(secretKey(owner, server, variable.name), variable.value);
        variable.value = ''; variable.valueRedacted = true;
        if (transport?.type === 'http' && variable.name === 'clientSecret' && transport.oauth?.clientSecret) Object.assign(transport.oauth.clientSecret, { value: '', valueRedacted: true });
      }
    }
  };
  const wire = () => JSON.parse(JSON.stringify({ providerModelPreferences: {}, ...settings }));
  const effective = (projectId?: string) => {
    const own = (projectId && settings.projectSettingsOverrides[projectId]?.mcpServers) || {};
    const names = [...new Set([...Object.keys(settings.mcpServers), ...Object.keys(own)])];
    return names.map((name) => {
      const local = own[name], global = settings.mcpServers[name];
      const transport = local?.transport ?? global?.transport;
      const enabled = (local ?? global)?.enabled !== false;
      return { name, summary: transport?.type === 'stdio' ? [transport.command, ...(transport.args ?? [])].join(' ') : transport?.url ?? '', definedBy: local?.transport ? 'project' : 'settings', settingsEnabled: enabled, enabled };
    }).filter((server) => server.summary);
  };
  return {
    requests: new Map<string, FixtureRequest[]>(),
    inspect: () => ({ secrets: Object.fromEntries(vault), signIns, settings: wire() }),
    armFailure: () => false,
    respond(tag: string, payload: any): FixtureResponse | null {
      if (tag === 'server.getSettings') return { value: wire() };
      if (tag === 'server.updateSettings') {
        const patch = payload?.patch ?? {};
        if (patch.mcpServers) {
          store('environment', patch.mcpServers);
          for (const [name, entry] of Object.entries(patch.mcpServers as Record<string, McpEntry | null>)) {
            if (entry === null) delete settings.mcpServers[name]; else settings.mcpServers[name] = entry;
          }
        }
        for (const [id, entry] of Object.entries((patch.projectSettingsOverrides ?? {}) as Record<string, any>)) {
          if (!projects.some((project) => project.id === id)) return { error: `Unknown project ${id}` };
          if (entry === null) { delete settings.projectSettingsOverrides[id]; continue; }
          store(id, entry.mcpServers ?? {});
          settings.projectSettingsOverrides[id] = entry;
        }
        return { value: wire() };
      }
      if (tag === 'tools.list') return { value: { mcpServers: effective(payload?.projectId), skills: [] } };
      if (tag === 'mcpGateway.serverIcons') return { value: { icons: Object.fromEntries(Object.entries(MCP_GATEWAY_ICONS).filter(([name]) => settings.mcpServers[name])) } };
      if (tag === 'mcpGateway.servers') {
        const projectId = typeof payload?.projectId === 'string' ? payload.projectId : undefined;
        const source = projectId
          ? Object.fromEntries(Object.entries(settings.projectSettingsOverrides[projectId]?.mcpServers ?? {}).filter(([, entry]) => Boolean(entry.transport)))
          : settings.mcpServers;
        return { value: { enabled: true, ...(projectId ? { projectId } : {}), servers: Object.entries(source).sort(([a], [b]) => a.localeCompare(b)).map(([name, entry]) => ({
          name, summary: entry.transport?.type === 'http' ? entry.transport.url : entry.transport?.command ?? '',
          ...(MCP_GATEWAY_ICONS[name] ? { icon: MCP_GATEWAY_ICONS[name] } : {}),
          ...(entry.transport?.type !== 'http' ? { unavailable: 'runs-locally', signIn: 'no-sign-in' } : entry.enabled === false ? { unavailable: 'turned-off', signIn: 'signed-out' } : { signIn: name === 'docs' ? 'signed-in' : 'signed-out' }),
        })) } };
      }
      if (tag === 'mcpGateway.signIn.start') {
        signIns.push({ step: 'gateway-start', server: payload.server, threadId: '', ...(typeof payload.projectId === 'string' ? { projectId: payload.projectId } : {}) });
        return { value: { authorizationUrl: MCP_SIGN_IN_URL } };
      }
      if (tag === 'provider.mcpSignIn.start') {
        if (payload.providerThreadId === 'ended%3Athread') return { error: { _tag: 'ProviderMcpSignInError', server: payload.server,
          detail: 'The agent session has ended. Send a message, then sign in again.' } };
        signIns.push({ step: 'start', server: payload.server, threadId: payload.threadId });
        return { value: { authorizationUrl: MCP_SIGN_IN_URL, signedInAt: null } };
      }
      if (tag === 'provider.mcpSignIn.complete') {
        if (String(payload.callbackUrl) === 'http://[' && !finishing.has(payload.server)) {
          finishing.add(payload.server);
          setTimeout(() => finishedByAgent.add(payload.server), 2000).unref?.();
        }
        // Like T3: a sign-in the agent finished on its own callback page succeeds before the address is read.
        if (finishedByAgent.has(payload.server)) return { value: { signedInAt: '2026-01-01T12:05:00.000Z' } };
        if (!/^https?:\/\/[^[]/.test(String(payload.callbackUrl))) return { error: "That isn't an address. Paste the whole address from your browser." };
        if (!/[?&]code=/.test(String(payload.callbackUrl))) return { error: { _tag: 'ProviderMcpSignInError', server: payload.server,
          detail: `The sign-in to ${payload.server} was declined.` } };
        signIns.push({ step: 'complete', server: payload.server, threadId: payload.threadId });
        return { value: { signedInAt: '2026-01-01T12:05:00.000Z' } };
      }
      return null;
    },
  } satisfies FixtureInteractions;
}
