/**
 * Claude Agent SDK wrapper
 * Provides async generator interface for streaming Claude responses
 *
 * Type Safety Pattern:
 * - Uses `Options` type from SDK for query configuration
 * - SDK message types have strict type checking for content blocks
 * - Content blocks are typed via inline assertions for clarity
 *
 * Authentication:
 * - Credentials reach the subprocess via process.env (host runs only, already
 *   cleaned by stripCwdEnv) PLUS any per-request `requestOptions.env`, merged LAST.
 *   A delivered per-user credential (`userCredentialEnvKeys`) replaces every
 *   install-wide Claude credential, and in Factory work-order mode the granted login
 *   owns the subprocess credential (./credential-env.ts). `buildRequestSubprocessEnv`
 *   logs `claude.credential_input` from that final env: what Archon handed Claude Code,
 *   not which source Claude Code then picks (its settings or a cloud backend can
 *   still decide).
 *
 * Binary resolution:
 * - In compiled binaries, `pathToClaudeCodeExecutable` is resolved from
 *   `CLAUDE_BIN_PATH` env or `assistants.claude.claudeBinaryPath` config;
 *   see ./binary-resolver.ts. In dev mode the resolver returns undefined
 *   and the SDK picks its bundled per-platform native binary (Mach-O/ELF/PE
 *   from `@anthropic-ai/claude-agent-sdk-<platform>` optional dep). See
 *   `shouldPassNoEnvFile` for the `--no-env-file` flag.
 */
import type {
  CredentialStatus,
  ProviderCredentialInput,
  ProviderDiagnostics,
} from '@archon/provider-contract';
import {
  query,
  type Options,
  type HookCallback,
  type PostToolUseFailureHookInput,
  type PostToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import { createQueryInput } from './query-input';
import type {
  IAgentProvider,
  SendQueryOptions,
  MessageChunk,
  ProviderCapabilities,
} from '../types';
import { sessionPreview, systemPromptText, truncateToolOutput } from '@archon/provider-contract';
import { parseClaudeConfig, resolveSettingSources } from './config';
import { CLAUDE_CAPABILITIES } from './capabilities';
import { buildContainerSpawn } from './container-spawn';
import { checkClaudeNativeAuth } from './native-auth';
import {
  buildClaudeSubprocessEnv,
  CLOUD_SELECTOR_KEYS,
  COMPETING_AUTH_KEYS,
  deliveredClaudeCredential,
  managedClaudeSettings,
} from './credential-env';
import { resolveClaudeBinaryPath, resolveClaudeBinaryWithSource } from './binary-resolver';
import { ClassifiedProviderError } from '../shared/failure';
import { buildArchonMcpServer, ARCHON_TOOL_SERVER } from './native-tools';
import { readSessionSpendBaseline } from './session-spend-reader';
import { markStaleResume } from './stale-resume';
import { createLogger } from '@archon/paths';
import {
  collectCredentialValues,
  MIN_SECRET_LENGTH,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { trustedHostEnv } from '@archon/paths/work-order-env';
import { withResumedOutcome, resumedOutcome } from '../shared/resumed';
import { closeOpenToolCalls } from '../shared/tool-calls';
import { diagnoseBinary } from '../shared/binary-diagnostics';
import {
  buildPluginListCommand,
  type PluginScope,
  readClaudePluginInventory,
  withPluginScopeCheck,
} from './plugins';
import type { SETTING_SOURCES } from '@archon/paths/skills';
import { ClaudeFirstEventTimeoutError, thrownErrorChunks } from './failure';
import { applyNodeConfig } from './node-config';
import { requireMcpConnections } from '../mcp/readiness';
import { streamClaudeMessages, type ToolResultEntry } from './stream';
import { holdTurnEndWhileSubtasksRun, OpenSubtasks } from './structured-output-hold';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.claude');
  return cachedLog;
}

/**
 * Logs the credential input in the final subprocess env: key names only, never values.
 * The fields are the contract's `ProviderCredentialInput`, so the event crosses the
 * provider process boundary to the host log.
 */
function logCredentialInput(env: NodeJS.ProcessEnv, delivered: string | undefined): void {
  // Names every forwarded key; which one Claude Code uses is its precedence, not Archon's.
  const credentialKeys = delivered
    ? [delivered]
    : [...COMPETING_AUTH_KEYS, ...CLOUD_SELECTOR_KEYS].filter(key => env[key]);
  const credentialInput: ProviderCredentialInput = delivered
    ? 'delivered'
    : credentialKeys.length > 0
      ? 'forwarded'
      : 'none';
  getLog().info({ credentialInput, credentialKeys }, 'claude.credential_input');
}

export function buildRequestSubprocessEnv(
  requestOptions: SendQueryOptions | undefined
): NodeJS.ProcessEnv {
  // A delivered per-user credential, or in work-order mode the Factory's granted login, is
  // bound here and replaces every other credential (./credential-env.ts).
  const env = buildClaudeSubprocessEnv(requestOptions);
  logCredentialInput(env, deliveredClaudeCredential(requestOptions));
  // Without this, Claude Code reports some refusals to start (an invalid proxy URL, for
  // one) only on stderr and exits 1, which reads as a crashed process and is retried.
  // With it, every refusal with a known cause also ends in an error result carrying
  // `startup_failure_reason`, which classifyClaudeErrorResult turns into a failure class.
  env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = '1';
  return env;
}

/**
 * Opt the system prompt out of the SDK's recording, on by default since 0.3.267.
 * A recorded prompt is re-sent verbatim when the session is resumed, ignoring the
 * prompt passed on that request until compaction. Archon changes the prompt
 * within a session: a workflow node that resumes or forks another node's session
 * brings its own `systemPrompt`, and a chat turn's append lists the codebases
 * and workflows as they are now.
 */
function claudeSystemPrompt(requestOptions: SendQueryOptions | undefined): Options['systemPrompt'] {
  if (requestOptions?.systemPrompt !== undefined) {
    return {
      type: 'custom',
      prompt: systemPromptText(requestOptions.systemPrompt),
      snapshot: false,
    };
  }
  const { appendSystemPrompt } = requestOptions ?? {};
  return {
    type: 'preset',
    preset: 'claude_code',
    ...(appendSystemPrompt !== undefined ? { append: appendSystemPrompt } : {}),
    snapshot: false,
  };
}

function getFirstEventTimeoutMs(): number {
  const raw = process.env.ARCHON_CLAUDE_FIRST_EVENT_TIMEOUT_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 60_000;
}

function buildFirstEventHangDiagnostics(
  subprocessEnv: Record<string, string>,
  model: string | undefined
): Record<string, unknown> {
  return {
    subprocessEnvKeys: Object.keys(subprocessEnv),
    parentClaudeKeys: Object.keys(process.env).filter(
      k => k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k.startsWith('ANTHROPIC_')
    ),
    model,
    platform: process.platform,
    uid: getProcessUid(),
    isTTY: process.stdout.isTTY ?? false,
    claudeCode: process.env.CLAUDECODE,
    claudeCodeEntrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
  };
}

class FirstEventTimeoutError extends Error {}

/**
 * Resolves `pending` only if it settles within `timeoutMs`. Otherwise aborts the
 * controller and throws a ClaudeFirstEventTimeoutError: the CLI produced nothing.
 */
async function withinFirstEventDeadline<T>(
  pending: Promise<T>,
  controller: AbortController,
  timeoutMs: number,
  diagnostics: Record<string, unknown>
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          reject(new FirstEventTimeoutError());
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    if (err instanceof FirstEventTimeoutError) {
      controller.abort();
      getLog().error({ ...diagnostics, timeoutMs }, 'claude.first_event_timeout');
      throw new ClaudeFirstEventTimeoutError(
        'Claude Code subprocess produced no output within ' +
          timeoutMs +
          'ms. ' +
          'See logs for claude.first_event_timeout diagnostic dump. ' +
          'Details: https://github.com/coleam00/Archon/issues/1067'
      );
    }
    throw err;
  } finally {
    clearTimeout(timerId);
  }
}

/**
 * Wraps an async generator so that the first call to .next() must resolve
 * within `timeoutMs`. If it doesn't, aborts the controller and throws.
 */
export async function* withFirstMessageTimeout<T>(
  gen: AsyncGenerator<T>,
  controller: AbortController,
  timeoutMs: number,
  diagnostics: Record<string, unknown>
): AsyncGenerator<T> {
  const firstValue = await withinFirstEventDeadline(gen.next(), controller, timeoutMs, diagnostics);
  if (firstValue.done) return;
  yield firstValue.value;
  yield* gen;
}

/**
 * Returns the current process UID, or undefined on platforms that don't support it.
 */
export function getProcessUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

// ─── Base Options Builder ────────────────────────────────────────────────

/** Bun-runnable JS extensions. `.ts`/`.tsx`/`.jsx` are excluded — the SDK has
 * never shipped those as entry points, so accepting them would only widen the
 * surface for misconfiguration. */
const BUN_JS_EXTENSIONS = ['.js', '.mjs', '.cjs'] as const;

/**
 * Decide whether the Claude subprocess should be spawned with `--no-env-file`.
 *
 * `--no-env-file` is a Bun flag (consumed by the Bun runtime, not by Claude
 * Code itself) that prevents auto-loading `.env` from the target repo cwd
 * into the spawned process. It only does anything when the SDK spawns a
 * Bun-runnable JS file via `bun cli.js …` — Bun parses the flag and skips
 * its env autoload. For native Claude Code binaries the flag is meaningless
 * and, worse, gets handed to the binary which rejects unknown options.
 *
 * Dev mode (`cliPath === undefined`) resolves to the SDK's native binary, so
 * only an explicit Bun-runnable JS path (`.js`/`.mjs`/`.cjs`) the operator
 * pointed Archon at returns `true`.
 *
 * Safety: target-repo `.env` leaks are prevented by `stripCwdEnv()` in
 * `@archon/paths` (#1067), which deletes CWD `.env` keys from
 * `process.env` at every Archon entry point before any subprocess is
 * spawned. The native Claude binary does not auto-load `.env` from its
 * cwd either (verified end-to-end with sentinel keys). `--no-env-file`
 * was belt-and-suspenders for the JS-via-Bun case only.
 *
 * Exported so the decision can be unit-tested without needing to mock
 * `BUNDLED_IS_BINARY` or run the full provider sendQuery pathway.
 */
export function shouldPassNoEnvFile(cliPath: string | undefined): boolean {
  if (cliPath === undefined) return false;
  return BUN_JS_EXTENSIONS.some(ext => cliPath.endsWith(ext));
}

/**
 * Build base Claude SDK options from cwd, request options, and assistant defaults.
 * Does not include nodeConfig translation — that is handled by applyNodeConfig.
 */
function buildBaseClaudeOptions(
  cwd: string,
  requestOptions: SendQueryOptions | undefined,
  assistantDefaults: ReturnType<typeof parseClaudeConfig>,
  controller: AbortController,
  stderrLines: string[],
  toolResultQueue: ToolResultEntry[],
  openSubtasks: OpenSubtasks,
  env: NodeJS.ProcessEnv,
  cliPath: string | undefined,
  settingSources: (typeof SETTING_SOURCES)[number][],
  redact: (text: string) => string
): Options {
  const isJsExecutable = shouldPassNoEnvFile(cliPath);
  getLog().debug({ cliPath: cliPath ?? null, isJsExecutable }, 'claude.subprocess_env_file_flag');
  // The CLI's stderr can carry the credential it was given (a verbose fetch log prints its
  // Authorization header), so every line is redacted before it is kept, logged or becomes
  // failure evidence. A short value such as "1" under a secret-sounding name is no
  // credential; `collectCredentialValues` leaves it out.
  const stderrSecrets = collectCredentialValues(env);

  // The SDK resolves a native host binary before calling the spawn hook unless
  // an executable path is supplied. This placeholder is never executed: the
  // container hook ignores the SDK command and uses the runner image's Claude.
  const containerExecContext =
    requestOptions?.execContext?.kind === 'container' ? requestOptions.execContext : undefined;
  const spawnOverride = containerExecContext
    ? {
        pathToClaudeCodeExecutable: 'claude',
        spawnClaudeCodeProcess: buildContainerSpawn(containerExecContext),
      }
    : {};

  return {
    cwd,
    // In compiled binaries, the resolver supplies an absolute executable path;
    // in dev mode it returns undefined and the SDK resolves from node_modules.
    ...(cliPath !== undefined && containerExecContext === undefined
      ? { pathToClaudeCodeExecutable: cliPath }
      : {}),
    ...(isJsExecutable && containerExecContext === undefined
      ? { executableArgs: ['--no-env-file'] }
      : {}),
    ...spawnOverride,
    env,
    model: requestOptions?.model ?? assistantDefaults.model,
    abortController: controller,
    ...(requestOptions?.outputFormat !== undefined
      ? { outputFormat: requestOptions.outputFormat }
      : {}),
    ...(requestOptions?.maxBudgetUsd !== undefined
      ? { maxBudgetUsd: requestOptions.maxBudgetUsd }
      : {}),
    ...(requestOptions?.fallbackModel !== undefined
      ? { fallbackModel: requestOptions.fallbackModel }
      : {}),
    ...(requestOptions?.forkSession !== undefined
      ? { forkSession: requestOptions.forkSession }
      : {}),
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    systemPrompt: claudeSystemPrompt(requestOptions),
    settingSources,
    // Opt into the SDK's hook lifecycle frames so that tool-scoped hooks
    // (PreToolUse / PostToolUse / Stop / etc.) reach the workflow audit
    // stream as `hook` events (#2324). SessionStart and Setup remain
    // emitted regardless. The provider maps the SDK's `hook_started` and
    // `hook_response`; the third subtype the SDK
    // enables (`hook_progress`) falls through — it is only emitted for
    // async hooks, which Archon does not register today.
    includeHookEvents: true,
    hooks: {
      ...buildToolCaptureHooks(toolResultQueue, redact),
      ...(requestOptions?.outputFormat !== undefined
        ? { Stop: [holdTurnEndWhileSubtasksRun(openSubtasks)] }
        : {}),
    },
    stderr: collectStderr(stderrLines, stderrSecrets),
  };
}

/** Lines longer than this are taken as complete, so a stream with no newline cannot grow without end. */
const STDERR_LINE_MAX = 64 * 1024;

/**
 * The SDK's stderr callback. Chunks are not lines: a credential can arrive split across two of
 * them, and redacting each chunk alone would keep both halves. So text is gathered into whole
 * lines and each line is redacted whole. The unfinished last line is kept, redacted, as the last
 * entry of `stderrLines` (so failure evidence includes it) and replaced when more of it arrives;
 * only finished lines are logged.
 */
export function collectStderr(
  stderrLines: string[],
  secrets: readonly string[]
): (data: string) => void {
  let pending = '';
  let pendingShown = false;
  // A forced cut keeps this much of the line back, so no credential straddles the cut.
  const carry = Math.max(0, ...secrets.map(secret => secret.length - 1));
  return (data: string): void => {
    if (pendingShown) {
      stderrLines.pop();
      pendingShown = false;
    }
    pending += data;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    if (pending.length > STDERR_LINE_MAX) {
      // every whole credential is gone before the cut; only a start of one can sit in the carry
      pending = redactCredentialValues(pending, secrets);
      const cut = Math.max(0, pending.length - carry);
      lines.push(pending.slice(0, cut));
      pending = pending.slice(cut);
    }
    for (const line of lines) {
      reportStderrLine(stderrLines, redactCredentialValues(line.trim(), secrets));
    }
    const tail = maskSecretStart(redactCredentialValues(pending.trim(), secrets), secrets);
    if (tail) {
      stderrLines.push(tail);
      pendingShown = true;
    }
  };
}

function redactText(
  text: string,
  secrets: readonly string[],
  fragments: readonly string[]
): string {
  const whole = redactCredentialValues(text, secrets);
  return fragments.length === 0 ? whole : maskCredentialFragments(whole, fragments);
}

/** A copy of `value` with every credential value, and every cut piece of a `fragments` value,
 * removed from every string in it, property names included: a model can put a value it read
 * into a structured output's keys as easily as into its values. */
function redactDeep(
  value: unknown,
  secrets: readonly string[],
  fragments: readonly string[],
  depth = 0
): unknown {
  if (typeof value === 'string') return redactText(value, secrets, fragments);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 12) {
    // Deeper data is redacted as its serialized text, never passed through unredacted.
    try {
      return JSON.parse(redactDeep(JSON.stringify(value), secrets, fragments) as string) as unknown;
    } catch {
      return '[REDACTED: unreadable nested value]';
    }
  }
  if (Array.isArray(value)) {
    return value.map(item => redactDeep(item, secrets, fragments, depth + 1));
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const taken = new Set<string>();
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(value)) {
    const redacted = redactText(key, secrets, fragments);
    // Two keys that redact alike stay two entries: a later one never replaces an earlier one.
    let name = redacted;
    for (let n = 2; taken.has(name); n++) name = `${redacted}#${String(n)}`;
    taken.add(name);
    entries.push([name, redactDeep(item, secrets, fragments, depth + 1)]);
  }
  return Object.fromEntries(entries);
}

/** Shorter pieces than this of a credential are not masked: they could match ordinary text. */
const FRAGMENT_MIN = 12;
/** Claude's own credentials: random keys and tokens, never addresses or words. */
const CLAUDE_CREDENTIAL_KEYS = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_API_KEY',
];

/**
 * The call's Claude credentials, the only values whose cut pieces are masked, in every mode. Every
 * other credential value is still removed whole; masking pieces of an arbitrary value (a database
 * URL, a URL-valued key) would blank ordinary text such as "postgres" or "https://". A value with
 * an address in it is no Claude key and is left to whole-value redaction.
 */
export function claudeLoginValues(env: NodeJS.ProcessEnv): string[] {
  return CLAUDE_CREDENTIAL_KEYS.map(key => env[key]).filter(
    (value): value is string =>
      typeof value === 'string' && value.length > FRAGMENT_MIN && !value.includes('://')
  );
}

/**
 * `text` with any start or end piece of a credential masked. Tool output is shortened before
 * it reaches here, and a cut can leave the first part of a credential at the end of what is
 * kept and its last part at the start of what follows; neither matches the whole value.
 */
function maskCredentialFragments(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    for (let length = secret.length - 1; length >= FRAGMENT_MIN; length--) {
      result = result
        .replaceAll(secret.slice(0, length), '[REDACTED]')
        .replaceAll(secret.slice(secret.length - length), '[REDACTED]');
    }
  }
  return result;
}

/**
 * The redaction one Claude call applies to everything it captures. It starts, before any setup
 * step runs, from the host environment and the request's env, so a setup failure is already
 * redacted, and grows with the call's own subprocess env once that is built.
 */
export class CallRedaction {
  secrets: string[] = [];
  logins: string[] = [];

  constructor(...envs: Readonly<Record<string, string | undefined>>[]) {
    for (const env of envs) this.add(env);
  }

  add(env: Readonly<Record<string, string | undefined>>): void {
    this.secrets = [...new Set([...this.secrets, ...collectCredentialValues(env)])].sort(
      (a, b) => b.length - a.length
    );
    this.logins = [...new Set([...this.logins, ...claudeLoginValues(env)])];
  }

  /** `text` with every value, and every cut piece of a login, removed. */
  readonly text = (text: string): string => {
    const whole = redactCredentialValues(text, this.secrets);
    return this.logins.length === 0 ? whole : maskCredentialFragments(whole, this.logins);
  };

  readonly chunk = (chunk: MessageChunk): MessageChunk =>
    redactChunk(chunk, this.secrets, this.logins);
}

/** Every chunk `source` yields, redacted; its return value is passed through. */
async function* redactedYields<R>(
  source: AsyncGenerator<MessageChunk, R>,
  redaction: CallRedaction
): AsyncGenerator<MessageChunk, R> {
  for (;;) {
    const step = await source.next();
    if (step.done) return step.value;
    yield redaction.chunk(step.value);
  }
}

/** `chunk` with every credential value, and every cut piece of a `fragments` value, removed from
 * its text; unchanged when there is none. */
export function redactChunk(
  chunk: MessageChunk,
  secrets: readonly string[],
  fragments: readonly string[] = []
): MessageChunk {
  return secrets.length === 0 && fragments.length === 0
    ? chunk
    : (redactDeep(chunk, secrets, fragments) as MessageChunk);
}

/** `error`'s message and stack with every credential value removed, in place, so its class stays. */
export function redactThrownError(
  error: unknown,
  secrets: readonly string[],
  fragments: readonly string[] = []
): void {
  if (!(error instanceof Error)) return;
  const values = [...new Set(secrets)]
    .filter(value => value.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  const clean = (text: string): string => {
    const whole = redactCredentialValues(text, values);
    return fragments.length === 0 ? whole : maskCredentialFragments(whole, fragments);
  };
  try {
    error.message = clean(error.message);
    if (typeof error.stack === 'string') error.stack = clean(error.stack);
  } catch {
    // a frozen error keeps its text; nothing here may replace the original failure
  }
}

/** An unfinished line can end in the first part of a credential still on its way: that part is masked too. */
function maskSecretStart(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    for (let length = Math.min(secret.length - 1, text.length); length >= 4; length--) {
      if (text.endsWith(secret.slice(0, length))) {
        return `${text.slice(0, text.length - length)}[REDACTED]`;
      }
    }
  }
  return text;
}

/** Keeps and logs one finished stderr line, already redacted by the caller. */
function reportStderrLine(stderrLines: string[], output: string): void {
  if (!output) return;
  stderrLines.push(output);
  // One fixed level: stderr is prose, and a failed turn already carries it as evidence.
  getLog().debug({ stderr: output }, 'subprocess_stderr');
}

// ─── Tool Capture Hooks ──────────────────────────────────────────────────

/** A hook failure's log fields: its redacted message and the tool call, never the tool's input or output. */
function hookErrorFields(
  error: unknown,
  toolUseId: string,
  redact: (text: string) => string
): Record<string, string> {
  return {
    error: redact(error instanceof Error ? error.message : String(error)),
    toolUseId,
  };
}

/**
 * Build SDK hooks that capture tool use results into a shared queue.
 * The queue is drained during stream normalization. Output is redacted before it is
 * shortened: a cut through a credential would leave pieces whole-value redaction misses.
 */
function buildToolCaptureHooks(
  toolResultQueue: ToolResultEntry[],
  redact: (text: string) => string
): Options['hooks'] {
  return {
    PostToolUse: [
      {
        hooks: [
          (async (input: PostToolUseHookInput): Promise<{ continue: true }> => {
            try {
              const response = input.tool_response;
              const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
              const update: ToolResultEntry = {
                type: 'tool_call_update',
                toolCallId: input.tool_use_id,
                status: 'completed',
                ...truncateToolOutput(redact(text)),
              };
              toolResultQueue.push(update);
            } catch (e) {
              getLog().error(
                hookErrorFields(e, input.tool_use_id, redact),
                'claude.post_tool_use_hook_error'
              );
            }
            return { continue: true };
          }) as HookCallback,
        ],
      },
    ],
    PostToolUseFailure: [
      {
        hooks: [
          (async (input: PostToolUseFailureHookInput): Promise<{ continue: true }> => {
            try {
              const update: ToolResultEntry = {
                type: 'tool_call_update',
                toolCallId: input.tool_use_id,
                status: input.is_interrupt === true ? 'cancelled' : 'failed',
                ...truncateToolOutput(redact(input.error)),
              };
              toolResultQueue.push(update);
            } catch (e) {
              getLog().error(
                hookErrorFields(e, input.tool_use_id, redact),
                'claude.post_tool_use_failure_hook_error'
              );
            }
            return { continue: true };
          }) as HookCallback,
        ],
      },
    ],
  };
}

/** The per-query state the SDK options write into or read. */
interface QueryRun {
  controller: AbortController;
  stderrLines: string[];
  toolResultQueue: ToolResultEntry[];
  openSubtasks: OpenSubtasks;
  redaction: CallRedaction;
}

/**
 * The SDK options for one query: base options, the node's config, delivered
 * credentials, native tools and the resume target. Yields the node config's warnings.
 * Returns the plugin scope the session must be checked against when the node
 * config applied one (a workflow node).
 */
async function* buildQueryOptions(
  cwd: string,
  resumeSessionId: string | undefined,
  requestOptions: SendQueryOptions | undefined,
  run: QueryRun
): AsyncGenerator<
  MessageChunk,
  {
    options: Options;
    env: NodeJS.ProcessEnv;
    mcpNames: string[];
    pluginScope: PluginScope | undefined;
  }
> {
  const isContainerRun = requestOptions?.execContext?.kind === 'container';
  const assistantDefaults = parseClaudeConfig(requestOptions?.assistantConfig ?? {});

  // Container runs use the runner image's Claude, so never resolve a host binary.
  const resolvedCliPath = isContainerRun
    ? undefined
    : await resolveClaudeBinaryPath(assistantDefaults.claudeBinaryPath);

  // A container run gets ONLY the Archon-managed bag + a minimal base — host
  // process.env never crosses the boundary (the isolation invariant); the host
  // path inherits the (already-cleaned) process env.
  const env = buildRequestSubprocessEnv(requestOptions);
  run.redaction.add(env);
  // Ask the CLI for its session-state events: `idle` is what tells a finished turn
  // from a result that arrived while background agents still run.
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';
  const settingSources = resolveSettingSources(
    requestOptions?.nodeConfig?.settingSources,
    assistantDefaults
  );

  const options = buildBaseClaudeOptions(
    cwd,
    requestOptions,
    assistantDefaults,
    run.controller,
    run.stderrLines,
    run.toolResultQueue,
    run.openSubtasks,
    env,
    resolvedCliPath,
    [...settingSources],
    run.redaction.text
  );

  let pluginScope: PluginScope | undefined;
  if (requestOptions?.nodeConfig) {
    const skillSearch = {
      env,
      includeProject: settingSources.includes('project'),
      includeUser: !isContainerRun && settingSources.includes('user'),
      isContainer: isContainerRun,
    };
    const applied = await applyNodeConfig(
      options,
      requestOptions.nodeConfig,
      cwd,
      skillSearch,
      () =>
        readClaudePluginInventory(
          buildPluginListCommand({
            cliPath: resolvedCliPath,
            cwd,
            env,
            execContext: requestOptions.execContext,
          })
        )
    );
    pluginScope = applied.pluginScope;
    for (const warning of applied.warnings) {
      yield { type: 'warning', ...warning };
    }
  }

  const managedSettings = managedClaudeSettings(env);
  if (managedSettings) {
    options.settings = {
      ...(typeof options.settings === 'object' ? options.settings : {}),
      ...managedSettings,
    };
  }

  const mcpNames = Object.keys(options.mcpServers ?? {});
  if (requestOptions?.nativeTools && requestOptions.nativeTools.length > 0) {
    if (mcpNames.includes(ARCHON_TOOL_SERVER)) {
      throw new ClassifiedProviderError(
        'misconfigured',
        `MCP server "${ARCHON_TOOL_SERVER}" conflicts with Archon's native tool server`
      );
    }
    registerNativeTools(options, requestOptions.nativeTools);
  }
  setResumeTarget(options, cwd, resumeSessionId, requestOptions?.forkSession);
  return { options, env, mcpNames, pluginScope };
}

/**
 * Register in-process native tools (e.g. manage_run) as an archon MCP server,
 * alongside the file-based MCP servers.
 */
function registerNativeTools(
  options: Options,
  nativeTools: NonNullable<SendQueryOptions['nativeTools']>
): void {
  const server = buildArchonMcpServer(nativeTools);
  options.mcpServers = { ...(options.mcpServers ?? {}), [ARCHON_TOOL_SERVER]: server };
  options.allowedTools = [...(options.allowedTools ?? []), `mcp__${ARCHON_TOOL_SERVER}__*`];
  getLog().info({ count: nativeTools.length }, 'claude.native_tools_registered');
}

function setResumeTarget(
  options: Options,
  cwd: string,
  resumeSessionId: string | undefined,
  forkSession: boolean | undefined
): void {
  if (resumeSessionId) {
    options.resume = resumeSessionId;
    getLog().debug(
      { sessionIdPreview: sessionPreview(resumeSessionId), forkSession },
      'resuming_session'
    );
  } else {
    getLog().debug({ cwd }, 'starting_new_session');
  }
}

/**
 * A silent CLI never initializes, so initialization is held to the first-event deadline.
 * Server readiness is not: a slow server stays pending until the CLI's own MCP connect
 * timeout resolves it.
 */
async function* awaitMcpReadiness(
  rawEvents: ReturnType<typeof query>,
  mcpNames: string[],
  controller: AbortController,
  firstEventTimeoutMs: number,
  diagnostics: Record<string, unknown>
): AsyncGenerator<MessageChunk> {
  const initialization = rawEvents.initializationResult();
  await withinFirstEventDeadline(initialization, controller, firstEventTimeoutMs, diagnostics);
  yield* requireMcpConnections(
    mcpNames,
    async () =>
      (await rawEvents.mcpServerStatus()).map(({ name, status, error }) => ({
        type: 'mcp_server_status' as const,
        server: name,
        status: status === 'needs-auth' ? ('needs_auth' as const) : status,
        ...(error !== undefined ? { error } : {}),
      })),
    controller.signal
  );
  controller.signal.throwIfAborted();
}

// ─── Claude Provider ───────────────────────────────────────────────────────

/**
 * Claude AI agent provider.
 * Implements IAgentProvider with full SDK integration.
 *
 * sendQuery orchestrates the following internal helpers:
 * - buildQueryOptions: SDK option construction, including applyNodeConfig
 *   (./node-config.ts) for workflow nodeConfig → SDK options + warnings
 * - streamClaudeMessages (./stream.ts): raw SDK event normalization into MessageChunks
 * - thrownErrorChunks (./failure.ts): cancellation or a typed failure for an error the SDK throws
 */
export class ClaudeProvider implements IAgentProvider {
  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    const config = parseClaudeConfig(request.assistantConfig ?? {});
    return diagnoseBinary(
      'claude-binary',
      'Claude binary',
      () => resolveClaudeBinaryWithSource(config.claudeBinaryPath),
      request.signal
    );
  }

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    return checkClaudeNativeAuth(request, buildRequestSubprocessEnv(request));
  }

  constructor() {
    if (getProcessUid() === 0 && process.env.IS_SANDBOX !== '1') {
      throw new Error(
        'Claude Code SDK does not support bypassPermissions when running as root (UID 0). ' +
          'Run as a non-root user, set IS_SANDBOX=1, or use the Dockerfile which creates a non-root appuser.'
      );
    }
  }

  getCapabilities(): ProviderCapabilities {
    return CLAUDE_CAPABILITIES;
  }

  /**
   * Send a query to Claude and stream responses. One call is one SDK query: a failure
   * ends in a `result` carrying a typed `failure`, and the engine decides whether to
   * try again. Observed completion ends in `settled`. Cancellation throws; lost observation does not settle.
   */
  // No security gate lives here on purpose. Env hygiene for a target repo is
  // structural (the platform strips what must not reach a subprocess before a
  // provider runs), so a provider that scanned or refused would be a second,
  // divergent copy of that policy.
  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    requestOptions?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    const isContainerRun = requestOptions?.execContext?.kind === 'container';
    const hostCwd = isContainerRun ? undefined : cwd;
    const stderrLines: string[] = [];
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort();
    };
    requestOptions?.abortSignal?.addEventListener('abort', onAbort, { once: true });
    let resultReported = false;
    let closeInput: (() => void) | undefined;
    let preparedQuery: ReturnType<typeof query> | undefined;
    const openSubtasks = new OpenSubtasks();
    // Before any setup step: a node-config, plugin-inventory or binding failure is redacted
    // against the host's login and the request's credentials too.
    const redaction = new CallRedaction(trustedHostEnv(), {
      ...process.env,
      ...requestOptions?.env,
    });

    try {
      if (requestOptions?.abortSignal?.aborted) {
        throw new Error('Query aborted');
      }
      const toolResultQueue: ToolResultEntry[] = [];
      // Setup warnings can quote a config value or a command's output.
      const { options, env, mcpNames, pluginScope } = yield* redactedYields(
        buildQueryOptions(cwd, resumeSessionId, requestOptions, {
          controller,
          stderrLines,
          toolResultQueue,
          openSubtasks,
          redaction,
        }),
        redaction
      );

      const input = createQueryInput(
        prompt,
        resumeSessionId,
        controller.signal,
        requestOptions?.turnMessages
      );
      closeInput = input.close;
      controller.signal.addEventListener('abort', closeInput, { once: true });
      const spendBaseline = await readSessionSpendBaseline(resumeSessionId, {
        cwd,
        env,
        execContext: requestOptions?.execContext,
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      const rawEvents = query({ prompt: input.messages, options });
      const diagnostics = buildFirstEventHangDiagnostics(
        options.env as Record<string, string>,
        options.model
      );
      const firstEventTimeoutMs = getFirstEventTimeoutMs();
      if (mcpNames.length > 0) {
        preparedQuery = rawEvents;
        // A server's readiness error can quote its command line or env.
        yield* redactedYields(
          awaitMcpReadiness(rawEvents, mcpNames, controller, firstEventTimeoutMs, diagnostics),
          redaction
        );
      }
      input.admit();
      const events = withFirstMessageTimeout(
        pluginScope
          ? withPluginScopeCheck(rawEvents, pluginScope, requestOptions?.nodeConfig?.nodeId)
          : rawEvents,
        controller,
        firstEventTimeoutMs,
        diagnostics
      );

      // Claude resumes-or-errors: an invalid resume id fails the turn, so reaching
      // the result stream means the prior session was restored. Hence `true`
      // whenever a resume was requested.
      for await (const streamed of withResumedOutcome(
        closeOpenToolCalls(
          streamClaudeMessages(events, toolResultQueue, spendBaseline, closeInput, redaction.text),
          // A result can arrive while background agents still run their tools.
          { resultEndsTurn: false }
        ),
        resumedOutcome(resumeSessionId, true)
      )) {
        const chunk = await markStaleResume(streamed, resumeSessionId, {
          cwd,
          env,
          signal: controller.signal,
          isContainerRun,
        });
        if (chunk.type === 'result') resultReported = true;
        else if (chunk.type === 'subtask') openSubtasks.track(chunk);
        // What the agent and its commands print (tool output, text, results) can carry the bound
        // login, which an agent's command can read from its parent's environment: every chunk is
        // redacted against the call's credential values before Archon stores or shows it.
        yield redaction.chunk(chunk);
      }
    } catch (error) {
      // The SDK appends its own copy of the CLI's last stderr to the errors it raises; that copy
      // is redacted here, before the error is logged or becomes failure evidence.
      redactThrownError(
        error,
        [...redaction.secrets, ...collectCredentialValues(process.env)],
        redaction.logins
      );
      yield* thrownErrorChunks(error, {
        callerAborted: requestOptions?.abortSignal?.aborted === true,
        controller,
        stderr: stderrLines.join('\n'),
        hostCwd,
        resultReported,
        subtasksOpen: openSubtasks.size > 0,
      });
    } finally {
      closeInput?.();
      preparedQuery?.close();
      if (closeInput) controller.signal.removeEventListener('abort', closeInput);
      requestOptions?.abortSignal?.removeEventListener('abort', onAbort);
    }
  }

  getType(): string {
    return 'claude';
  }
}
