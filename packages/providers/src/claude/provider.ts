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
 * - Credentials reach the subprocess via process.env (already cleaned by
 *   stripCwdEnv) PLUS any per-request `requestOptions.env` (per-user delivered
 *   keys/subscriptions), merged LAST so it wins. `buildProviderSubprocessEnv` does NOT
 *   filter tokens. Explicit per-request credentials and Factory work-order grants
 *   own the Claude subprocess credential.
 * - CLAUDE_USE_GLOBAL_AUTH is an Archon-only boot sentinel (set for solo
 *   installs with no creds — see server/src/boot/claude-auth-posture.ts). The
 *   Claude CLI itself ignores it; it neither gates nor filters env here.
 *
 * Binary resolution:
 * - In compiled binaries, `pathToClaudeCodeExecutable` is resolved from
 *   `CLAUDE_BIN_PATH` env or `assistants.claude.claudeBinaryPath` config;
 *   see ./binary-resolver.ts. In dev mode the resolver returns undefined
 *   and the SDK picks its bundled per-platform native binary (Mach-O/ELF/PE
 *   from `@anthropic-ai/claude-agent-sdk-<platform>` optional dep). Pre-0.2.x
 *   SDKs shipped `cli.js` in the package and dev mode resolved that JS file;
 *   the SDK switched to native binaries in the 0.2.x series. See
 *   `shouldPassNoEnvFile` for the implications on the `--no-env-file` flag.
 */
import type { CredentialStatus, ProviderDiagnostics } from '@archon/provider-contract';
import {
  query,
  type Options,
  type HookCallback,
  type PostToolUseFailureHookInput,
  type PostToolUseHookInput,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  IAgentProvider,
  SendQueryOptions,
  MessageChunk,
  ProviderCapabilities,
} from '../types';
import { sessionPreview, truncateToolOutput } from '@archon/provider-contract';
import { parseClaudeConfig, resolveSettingSources } from './config';
import { CLAUDE_CAPABILITIES } from './capabilities';
import { buildContainerSpawn } from './container-spawn';
import { checkClaudeNativeAuth } from './native-auth';
import { buildClaudeSubprocessEnv, managedClaudeSettings } from './credential-env';
import { resolveClaudeBinaryPath, resolveClaudeBinaryWithSource } from './binary-resolver';
import { ClassifiedProviderError } from '../shared/failure';
import { buildArchonMcpServer, ARCHON_TOOL_SERVER } from './native-tools';
import { readSessionSpendBaseline } from './session-spend-reader';
import { markStaleResume } from './stale-resume';
import { createLogger } from '@archon/paths';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { withResumedOutcome, resumedOutcome } from '../shared/resumed';
import { closeOpenToolCalls } from '../shared/tool-calls';
import { diagnoseBinary } from '../shared/binary-diagnostics';
import { buildPluginListCommand, readClaudePluginIds, withPluginScopeCheck } from './plugins';
import type { SETTING_SOURCES } from '@archon/paths/skills';
import { ClaudeFirstEventTimeoutError, thrownErrorChunks } from './failure';
import { applyNodeConfig, isWorkflowNode } from './node-config';
import { requireMcpConnections } from '../mcp/readiness';
import { streamClaudeMessages, type ToolResultEntry } from './stream';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.claude');
  return cachedLog;
}

export function buildRequestSubprocessEnv(
  requestOptions: SendQueryOptions | undefined
): NodeJS.ProcessEnv {
  const env = buildClaudeSubprocessEnv(requestOptions);
  if (requestOptions?.execContext?.kind !== 'container') {
    const authMode =
      managedClaudeSettings(env) ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN ||
      process.env.CLAUDE_API_KEY
        ? 'explicit'
        : 'global';
    getLog().info(
      { authMode },
      authMode === 'global' ? 'using_global_auth' : 'using_explicit_tokens'
    );
  }
  // Ask Claude Code to report recognized startup refusals as structured results.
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
export function withPerRequestSystemPrompt(
  systemPrompt: Options['systemPrompt']
): Options['systemPrompt'] {
  if (systemPrompt === undefined) return undefined;
  if (typeof systemPrompt === 'string' || Array.isArray(systemPrompt)) {
    return { type: 'custom', prompt: systemPrompt, snapshot: false };
  }
  return { ...systemPrompt, snapshot: false };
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
 * The dev-mode `cliPath === undefined` path used to imply "JS executable"
 * because the SDK shipped `cli.js` inside its package. SDK 0.2.x switched
 * to per-platform native binaries (e.g. `@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`),
 * so dev mode now resolves to a native executable and the historical
 * `undefined → true` heuristic is unsafe. Only return `true` when we have
 * an explicit Bun-runnable JS path (`.js`/`.mjs`/`.cjs`) — i.e. when the
 * operator pointed Archon at a legacy Bun/Node-runnable cli script.
 * Otherwise return `false`.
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
  env: NodeJS.ProcessEnv,
  cliPath: string | undefined,
  settingSources: (typeof SETTING_SOURCES)[number][]
): Options {
  const isJsExecutable = shouldPassNoEnvFile(cliPath);
  getLog().debug({ cliPath: cliPath ?? null, isJsExecutable }, 'claude.subprocess_env_file_flag');
  // The CLI's stderr can carry the credential it was given (a verbose fetch log prints its
  // Authorization header), so every line is redacted before it is kept, logged or becomes
  // failure evidence.
  // A short value such as "1" under a secret-sounding name is no credential; masking it would only
  // blank every "1" in the output.
  const stderrSecrets = collectCredentialValues(env).filter(value => value.length >= 8);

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
    systemPrompt: requestOptions?.systemPrompt ?? {
      type: 'preset',
      preset: 'claude_code',
      ...(requestOptions?.appendSystemPrompt !== undefined
        ? { append: requestOptions.appendSystemPrompt }
        : {}),
    },
    settingSources,
    // Opt into the SDK's hook lifecycle frames so that tool-scoped hooks
    // (PreToolUse / PostToolUse / Stop / etc.) reach the workflow audit
    // stream as `hook` events (#2324). SessionStart and Setup remain
    // emitted regardless. The provider maps the SDK's `hook_started` and
    // `hook_response`; the third subtype the SDK
    // enables (`hook_progress`) falls through — it is only emitted for
    // async hooks, which Archon does not register today.
    includeHookEvents: true,
    hooks: buildToolCaptureHooks(toolResultQueue),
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

/** A copy of `value` with every credential value, and every cut piece of a `fragments` value,
 * removed from every string in it. */
function redactDeep(
  value: unknown,
  secrets: readonly string[],
  fragments: readonly string[],
  depth = 0
): unknown {
  if (typeof value === 'string') {
    const whole = redactCredentialValues(value, secrets);
    return fragments.length === 0 ? whole : maskCredentialFragments(whole, fragments);
  }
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
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      redactDeep(item, secrets, fragments, depth + 1),
    ])
  );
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
    .filter(value => value.length >= 8)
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

function reportStderrLine(stderrLines: string[], output: string): void {
  if (!output) return;
  stderrLines.push(output);

  const isError =
    output.toLowerCase().includes('error') ||
    output.toLowerCase().includes('fatal') ||
    output.toLowerCase().includes('failed') ||
    output.toLowerCase().includes('exception') ||
    output.includes('at ') ||
    output.includes('Error:');

  const isInfoMessage =
    output.includes('Spawning Claude Code') ||
    output.includes('--output-format') ||
    output.includes('--permission-mode');

  if (isError && !isInfoMessage) {
    getLog().error({ stderr: output }, 'subprocess_error');
  }
}

// ─── Tool Capture Hooks ──────────────────────────────────────────────────

/**
 * Build SDK hooks that capture tool use results into a shared queue.
 * The queue is drained during stream normalization.
 */
function buildToolCaptureHooks(toolResultQueue: ToolResultEntry[]): Options['hooks'] {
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
                ...truncateToolOutput(text),
              };
              toolResultQueue.push(update);
            } catch (e) {
              getLog().error({ err: e, input }, 'claude.post_tool_use_hook_error');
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
                ...truncateToolOutput(input.error),
              };
              toolResultQueue.push(update);
            } catch (e) {
              getLog().error({ err: e, input }, 'claude.post_tool_use_failure_hook_error');
            }
            return { continue: true };
          }) as HookCallback,
        ],
      },
    ],
  };
}

/** The per-query state the SDK options write into. */
interface QueryRun {
  controller: AbortController;
  stderrLines: string[];
  toolResultQueue: ToolResultEntry[];
}

/**
 * The SDK options for one query: base options, the node's config, delivered
 * credentials, native tools and the resume target. Yields the node config's warnings.
 */
async function* buildQueryOptions(
  cwd: string,
  resumeSessionId: string | undefined,
  requestOptions: SendQueryOptions | undefined,
  run: QueryRun
): AsyncGenerator<MessageChunk, { options: Options; env: NodeJS.ProcessEnv; mcpNames: string[] }> {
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
    env,
    resolvedCliPath,
    [...settingSources]
  );

  if (requestOptions?.nodeConfig) {
    const skillSearch = {
      env,
      includeProject: settingSources.includes('project'),
      includeUser: !isContainerRun && settingSources.includes('user'),
      isContainer: isContainerRun,
    };
    const nodeConfigWarnings = await applyNodeConfig(
      options,
      requestOptions.nodeConfig,
      cwd,
      skillSearch,
      () =>
        readClaudePluginIds(
          buildPluginListCommand({
            cliPath: resolvedCliPath,
            cwd,
            env,
            execContext: requestOptions.execContext,
          })
        )
    );
    for (const warning of nodeConfigWarnings) {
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
  options.systemPrompt = withPerRequestSystemPrompt(options.systemPrompt);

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
  return { options, env, mcpNames };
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

function trackSubtask(
  openSubtaskIds: Set<string>,
  chunk: Extract<MessageChunk, { type: 'subtask' }>
): void {
  if (chunk.status === 'started' || chunk.status === 'running') openSubtaskIds.add(chunk.taskId);
  else openSubtaskIds.delete(chunk.taskId);
}

function createQueryInput(
  prompt: string,
  resumeSessionId: string | undefined,
  signal: AbortSignal
): {
  messages: AsyncGenerator<SDKUserMessage>;
  admit: () => void;
  close: () => void;
} {
  const admission = Promise.withResolvers<boolean>();
  const closed = Promise.withResolvers<void>();
  async function* messages(): AsyncGenerator<SDKUserMessage> {
    if (!(await admission.promise) || signal.aborted) return;
    yield {
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
      session_id: resumeSessionId ?? '',
    };
    await closed.promise;
  }
  return {
    messages: messages(),
    admit: () => admission.resolve(true),
    close: () => {
      admission.resolve(false);
      closed.resolve();
    },
  };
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
    const openSubtaskIds = new Set<string>();
    let callEnvSecrets: string[] = [];
    let callLoginValues: string[] = [];

    try {
      if (requestOptions?.abortSignal?.aborted) {
        throw new Error('Query aborted');
      }
      const toolResultQueue: ToolResultEntry[] = [];
      const { options, env, mcpNames } = yield* buildQueryOptions(
        cwd,
        resumeSessionId,
        requestOptions,
        {
          controller,
          stderrLines,
          toolResultQueue,
        }
      );
      callEnvSecrets = collectCredentialValues(env).filter(value => value.length >= 8);
      callLoginValues = claudeLoginValues(env);

      const input = createQueryInput(prompt, resumeSessionId, controller.signal);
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
        yield* awaitMcpReadiness(rawEvents, mcpNames, controller, firstEventTimeoutMs, diagnostics);
      }
      input.admit();
      const nodeConfig = requestOptions?.nodeConfig;
      const events = withFirstMessageTimeout(
        isWorkflowNode(nodeConfig)
          ? withPluginScopeCheck(rawEvents, nodeConfig.plugins ?? [])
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
          streamClaudeMessages(events, toolResultQueue, spendBaseline, closeInput),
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
        else if (chunk.type === 'subtask') trackSubtask(openSubtaskIds, chunk);
        // What the agent and its commands print (tool output, text, results) can carry the bound
        // login, which an agent's command can read from its parent's environment: every chunk is
        // redacted against the call's credential values before Archon stores or shows it.
        yield redactChunk(chunk, callEnvSecrets, callLoginValues);
      }
    } catch (error) {
      // The SDK appends its own copy of the CLI's last stderr to the errors it raises; that copy
      // is redacted here, before the error is logged or becomes failure evidence.
      redactThrownError(
        error,
        [...callEnvSecrets, ...collectCredentialValues(process.env)],
        callLoginValues
      );
      yield* thrownErrorChunks(error, {
        callerAborted: requestOptions?.abortSignal?.aborted === true,
        controller,
        stderr: stderrLines.join('\n'),
        hostCwd,
        resultReported,
        subtasksOpen: openSubtaskIds.size > 0,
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
