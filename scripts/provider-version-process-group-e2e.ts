import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sourceText } from "@openbot/i18n/source";
import { Effect } from "effect";

// Linux only. Drives the real ProviderRuntime with one fake Codex CLI. The fake CLI starts a
// background child that ignores SIGTERM and holds the version command's pipes.
// Usage: bun scripts/provider-version-process-group-e2e.ts [early-exit|worker-output|failed-wrapper|timeout|quit]...
// Exit 0: all selected cases passed. Exit 1: a case failed. Exit 2: wrong mode or platform.

const OUT = resolve(import.meta.dirname, "../.openbot-build/provider-version-process-group-e2e");
const MODES = ["early-exit", "worker-output", "failed-wrapper", "timeout", "quit"] as const;
type Mode = (typeof MODES)[number];
const isMode = (value: string): value is Mode => MODES.some((mode) => mode === value);
const VERSION = "0.156.0";
const SHUTDOWN_LIMIT_MS = 5_000;
const BASE_EXPECTATION: Record<Mode, string> = {
  "early-exit": "Fails on base: the child keeps the pipes open and survives the version deadline.",
  "worker-output": "Passes on base: the worker writes the version after the wrapper exits.",
  "failed-wrapper": "Fails on base: the failed wrapper leaves its worker alive while the next CLI is checked.",
  timeout: "Fails on base: the child stays after the version deadline.",
  quit: "Fails on base: the wrapper and child stay after quit.",
};

const requested = process.argv.slice(2);
const modes = requested.length === 0 ? [...MODES] : requested.filter(isMode);
if (process.platform !== "linux" || modes.length < requested.length) {
  process.stderr.write(`Linux only. Modes: ${MODES.join(", ")} (default: all).\n`);
  process.exit(2);
}

await mkdir(OUT, { recursive: true });
const root = await mkdtemp(join(OUT, "run-"));
process.env.HOME = join(root, "home");
process.env.SHELL = "/bin/sh";
process.env.OPENBOT_VERSION_FIXTURE_BUN = process.execPath;
await mkdir(process.env.HOME, { recursive: true });

const { ConversationRuntime } = await import("../src/backend/agent/conversation-runtime");
const { ProviderRuntime } = await import("../src/backend/agent/provider-runtime");
const { providerLabel } = await import("../src/backend/agent/thread-items");
const { AgentStore } = await import("../src/backend/agent-store");
const { resolveCodexCli } = await import("../src/backend/cli");
const { runCauseEffect } = await import("../src/backend/effect-boundary");
const { OpenBotDatabase } = await import("../src/backend/openbot-database");
const { BUILT_IN_PROVIDER_DRIVERS, NO_PROVIDER_CREDENTIALS } = await import("../src/backend/provider-drivers");

const CHILD = [
  'const { readFileSync, writeFileSync } = require("node:fs");',
  'process.on("SIGTERM", () => {});',
  "const marker = process.env.OPENBOT_VERSION_FIXTURE_PID_FILE;",
  'setTimeout(() => { writeFileSync(marker + ".expired", "1"); process.exit(0); }, 30000);',
  'writeFileSync(marker, process.argv[1] + " " + process.pid);',
  'if (process.argv[2] === "worker-output") {',
  "  const probe = setInterval(() => {",
  '    let stat = "";',
  '    try { stat = readFileSync("/proc/" + process.argv[1] + "/stat", "utf8"); } catch {}',
  '    if (stat && !/^[ZX] /.test(stat.slice(stat.lastIndexOf(")") + 2))) return;',
  "    clearInterval(probe);",
  `    process.stdout.write("codex-cli ${VERSION}\\n", () => process.exit(0));`,
  "  }, 20);",
  "}",
].join(" ");

function fakeCodex(mode: Mode): string {
  const ending =
    mode === "early-exit" || mode === "worker-output" || mode === "failed-wrapper"
      ? [
          'while [ ! -s "$OPENBOT_VERSION_FIXTURE_PID_FILE" ]; do sleep 0.05; done',
          ...(mode === "early-exit" ? [`echo "codex-cli ${VERSION}"`] : []),
          mode === "failed-wrapper" ? "exit 13" : "exit 0",
        ]
      : ["wait"];
  return [
    "#!/bin/sh",
    '[ "$1" = "--version" ] || exit 47',
    `"$OPENBOT_VERSION_FIXTURE_BUN" --no-env-file -e '${CHILD}' "$$" ${mode} "$0" &`,
    ...ending,
    "",
  ].join("\n");
}

async function recordedPids(marker: string): Promise<number[] | undefined> {
  const text = await readFile(marker, "utf8").catch(() => "");
  return /^\d+ \d+$/u.test(text) ? text.split(" ").map(Number) : undefined;
}

async function until<T>(check: () => Promise<T | undefined>, timeout: number): Promise<T | undefined> {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const found = await check();
    if (found !== undefined) return found;
    await delay(20);
  }
}

async function running(pid: number): Promise<boolean> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return Boolean(stat && !/^[ZX] /u.test(stat.slice(stat.lastIndexOf(")") + 2)));
}

function killOwned(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process ended after its command line was read.
  }
}

interface CaseReport {
  mode: Mode;
  baseExpectation: string;
  passed: boolean;
  started?: boolean;
  workerLifetimeExpired?: boolean;
  usedFallback?: boolean;
  bothRunning?: boolean;
  quitCompleted?: boolean;
  elapsedMs?: number | undefined;
  version?: string | null;
  state?: string;
  message?: string | null;
  wrapperAlive?: boolean;
  childAlive?: boolean;
  error?: string;
}

async function runCase(mode: Mode): Promise<CaseReport> {
  const report: CaseReport = { mode, baseExpectation: BASE_EXPECTATION[mode], passed: false };
  const folder = join(root, mode);
  const program = join(folder, "codex");
  const marker = join(folder, "pids");
  const fallback = join(folder, "fallback-codex");
  await mkdir(folder, { recursive: true });
  await writeFile(program, fakeCodex(mode));
  await chmod(program, 0o700);
  if (mode === "failed-wrapper")
    await writeFile(fallback, `#!/bin/sh\nprintf 'codex-cli ${VERSION}\\n'\n`, { mode: 0o700 });
  process.env.OPENBOT_CODEX_PATH = program;
  process.env.OPENBOT_VERSION_FIXTURE_PID_FILE = marker;

  const database = new OpenBotDatabase(join(folder, "profile"));
  const store = new AgentStore(join(folder, "profile"), join(folder, "home"), database);
  let stopping = false;
  let disposal: Promise<void> | undefined;
  const read: { version?: string; executable?: string; ms?: number } = {};
  const began = performance.now();
  const runtime = new ProviderRuntime({
    offProviders: BUILT_IN_PROVIDER_DRIVERS.map((driver) => driver.id).filter((id) => id !== "codex"),
    conversation: new ConversationRuntime(
      store,
      () => undefined,
      () => store.list(),
    ),
    hooks: {
      bindClient: () => undefined,
      onProvidersReady: () => Effect.void,
      onProviderLost: () => undefined,
      onClientStopped: () => Effect.void,
      isStopping: () => stopping,
      isProviderBusy: () => false,
      isAgentBusy: () => false,
      isProviderAssigned: () => true,
      onAgentClientLost: () => Effect.void,
      sharedRoot: () => join(folder, "shared"),
      onProviderResumed: () => undefined,
      onProviderActivated: () => Effect.void,
      captureConfigRevision: () => 0,
    },
    emit: () => undefined,
    emitError: () => undefined,
    requestTimeoutMs: 5_000,
    preferredProvider: "codex",
    // The case ends after the version read; no app-server starts.
    clientFactory: (_provider, cli) => {
      read.version = cli.version;
      read.ms = Math.round(performance.now() - began);
      throw new Error("The fixture stops after the version read.");
    },
    bundledExecutables: { codex: null },
    credentials: NO_PROVIDER_CREDENTIALS,
    redactMcp: (text) => text,
  });

  let pids: number[] = [];
  const dispose = async () => {
    for (const client of await runCauseEffect(runtime.dispose())) await runCauseEffect(client.stop());
  };
  const waitForDeath = () =>
    until(async () => ((await Promise.all(pids.map(running))).some(Boolean) ? undefined : true), SHUTDOWN_LIMIT_MS);
  const started =
    mode === "failed-wrapper"
      ? Effect.runPromiseExit(resolveCodexCli({ systemCandidates: [fallback], bundledExecutable: program })).then(
          (result) => {
            if (result._tag !== "Success") return;
            read.version = result.value.version;
            read.executable = result.value.executable;
            read.ms = Math.round(performance.now() - began);
          },
        )
      : Effect.runPromiseExit(runtime.start());
  try {
    const recorded = await until(() => recordedPids(marker), 15_000);
    report.started = recorded?.every((pid) => pid > 1) ?? false;
    if (!recorded || !report.started) throw new Error("The wrapper and child did not start.");
    pids = recorded;
    const expectsVersion = mode === "early-exit" || mode === "worker-output" || mode === "failed-wrapper";
    if (!expectsVersion) report.bothRunning = (await Promise.all(pids.map(running))).every(Boolean);
    if (mode === "quit") {
      stopping = true;
      disposal = dispose();
      report.quitCompleted = await Promise.race([
        disposal.then(async () => (await waitForDeath()) === true),
        delay(SHUTDOWN_LIMIT_MS, false, { ref: false }),
      ]);
    } else {
      await started;
      await waitForDeath();
    }
    report.elapsedMs = expectsVersion ? read.ms : Math.round(performance.now() - began);
    const [wrapperAlive, childAlive] = await Promise.all(pids.map(running));
    const status = runtime.status().providers?.find(({ id }) => id === "codex");
    Object.assign(report, { wrapperAlive, childAlive, version: read.version ?? null, state: status?.state });
    report.message = status?.message ?? null;
    const label = { provider: providerLabel("codex") };
    const timedOut = [
      sourceText("error.provider.cliTimedOut", label),
      sourceText("error.provider.cliTimedOutRefresh", label),
    ].includes(report.message ?? "");
    report.workerLifetimeExpired = await readFile(`${marker}.expired`).then(
      () => true,
      () => false,
    );
    if (mode === "failed-wrapper") report.usedFallback = read.executable === fallback;
    const ended = !wrapperAlive && !childAlive && !report.workerLifetimeExpired;
    report.passed = expectsVersion
      ? ended && read.version === VERSION && !timedOut && (mode !== "failed-wrapper" || report.usedFallback === true)
      : ended &&
        report.bothRunning === true &&
        read.version === undefined &&
        (mode === "quit" ? report.quitCompleted === true : report.state === "error" && timedOut);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    stopping = true;
    // A scheduled retry can start a new wrapper and child; the marker then holds their PIDs.
    for (const pid of new Set([...pids, ...((await recordedPids(marker)) ?? [])])) {
      const commandLine = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      if (commandLine.split("\0").includes(program)) killOwned(pid);
    }
    await started;
    await (disposal ?? dispose());
    database.close();
  }
  return report;
}

const cases: CaseReport[] = [];
try {
  for (const mode of modes) cases.push(await runCase(mode));
} finally {
  await rm(root, { recursive: true, force: true });
}
const report = { passed: cases.every((entry) => entry.passed), cases };
await writeFile(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(report.passed ? 0 : 1);
