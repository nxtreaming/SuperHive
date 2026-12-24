import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { serverText, zhText, type RuntimeLoginSession, type ServerText } from "@superhive/protocol";

export type RuntimeLoginLaunchSpec = {
  provider: "claude";
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
};

export type RuntimeLoginChild = {
  kill(signal?: NodeJS.Signals | number): boolean | void;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown;
};

export type RuntimeLoginSpawner = (spec: RuntimeLoginLaunchSpec) => RuntimeLoginChild;

export type RuntimeLoginManagerOptions = {
  prepare: (provider: "claude") => Promise<RuntimeLoginLaunchSpec>;
  checkLogin: (provider: "claude") => Promise<"yes" | "no" | "unknown">;
  spawn?: RuntimeLoginSpawner;
  onSucceeded?: (provider: "claude") => void;
  timeoutMs?: number;
  /** 进程尚未退出但已检测到登录态时的宽限时间，避免在 CLI 写完文件前提前结束进程 */
  graceMs?: number;
  now?: () => number;
};

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_GRACE_MS = 1_500;
const FORCE_KILL_DELAY_MS = 2_000;

const defaultSpawn: RuntimeLoginSpawner = (spec) => {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  // 丢弃输出，避免子进程写满缓冲区后卡死，也不把输出内容暴露到接口或日志里
  child.stdout?.resume();
  child.stderr?.resume();
  return child;
};

type Entry = {
  session: RuntimeLoginSession;
  child?: RuntimeLoginChild | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
  forceKillTimer?: ReturnType<typeof setTimeout> | undefined;
  loggedInSeenAt?: number | undefined;
};

function withError(
  base: RuntimeLoginSession,
  errorText: ServerText,
  finishedAt: string,
): RuntimeLoginSession {
  return {
    ...base,
    finishedAt,
    error: zhText(errorText),
    errorText,
  };
}

/**
 * 在后台运行官方 CLI 登录命令（目前支持 `claude auth login`），让 CLI 直接拉起系统浏览器完成登录，
 * 同时跟踪进程退出、超时、取消与重新打开，并在登录完成后识别本机登录态。
 */
export class RuntimeLoginManager {
  private readonly prepare: RuntimeLoginManagerOptions["prepare"];
  private readonly checkLogin: RuntimeLoginManagerOptions["checkLogin"];
  private readonly spawn: RuntimeLoginSpawner;
  private readonly onSucceeded: RuntimeLoginManagerOptions["onSucceeded"];
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<"claude", Entry>();

  constructor(options: RuntimeLoginManagerOptions) {
    this.prepare = options.prepare;
    this.checkLogin = options.checkLogin;
    this.spawn = options.spawn ?? defaultSpawn;
    this.onSucceeded = options.onSucceeded;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.now = options.now ?? Date.now;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private clearTimers(entry: Entry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.forceKillTimer) {
      clearTimeout(entry.forceKillTimer);
      entry.forceKillTimer = undefined;
    }
  }

  private terminate(entry: Entry): void {
    this.clearTimers(entry);
    const child = entry.child;
    entry.child = undefined;
    if (!child) return;
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    if (process.platform !== "win32") {
      const killer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 进程已退出
        }
      }, FORCE_KILL_DELAY_MS);
      killer.unref?.();
      entry.forceKillTimer = killer;
    }
  }

  async start(
    provider: "claude",
    options: { reopen?: boolean | undefined } = {},
  ): Promise<RuntimeLoginSession> {
    const existing = this.entries.get(provider);
    if (existing?.session.state === "pending") {
      if (!options.reopen) {
        return this.status(provider);
      }
      this.terminate(existing);
      this.entries.delete(provider);
    }

    const at = this.stamp();
    if ((await this.checkLogin(provider)) === "yes") {
      const session: RuntimeLoginSession = {
        provider,
        state: "succeeded",
        id: randomUUID(),
        startedAt: at,
        finishedAt: at,
      };
      this.entries.set(provider, { session });
      this.onSucceeded?.(provider);
      return { ...session };
    }

    const id = randomUUID();
    let spec: RuntimeLoginLaunchSpec;
    try {
      spec = await this.prepare(provider);
    } catch {
      const session = withError(
        { provider, state: "failed", id, startedAt: at },
        serverText("error.runtimeProfiles.loginFailed"),
        this.stamp(),
      );
      this.entries.set(provider, { session });
      return { ...session };
    }

    let child: RuntimeLoginChild;
    try {
      child = this.spawn(spec);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const text =
        code === "ENOENT"
          ? serverText("error.runtimeProfiles.loginCliMissing", { command: "claude" })
          : serverText("error.runtimeProfiles.loginFailed");
      const session = withError(
        { provider, state: "failed", id, startedAt: at },
        text,
        this.stamp(),
      );
      this.entries.set(provider, { session });
      return { ...session };
    }

    const entry: Entry = {
      session: { provider, state: "pending", id, startedAt: at },
      child,
    };
    this.entries.set(provider, entry);

    const isCurrentPending = () =>
      this.entries.get(provider) === entry && entry.session.state === "pending";

    entry.timer = setTimeout(() => {
      if (!isCurrentPending()) return;
      this.terminate(entry);
      entry.session = withError(
        { ...entry.session, state: "timed_out" },
        serverText("error.runtimeProfiles.loginTimedOut"),
        this.stamp(),
      );
    }, this.timeoutMs);
    entry.timer.unref?.();

    child.once("error", (error) => {
      this.clearTimers(entry);
      entry.child = undefined;
      if (!isCurrentPending()) return;
      const text =
        error.code === "ENOENT"
          ? serverText("error.runtimeProfiles.loginCliMissing", { command: "claude" })
          : serverText("error.runtimeProfiles.loginFailed");
      entry.session = withError({ ...entry.session, state: "failed" }, text, this.stamp());
    });

    child.once("exit", (code) => {
      this.clearTimers(entry);
      entry.child = undefined;
      if (!isCurrentPending()) return;
      if (code === 0) {
        void this.checkLogin(provider).then(
          (login) => {
            if (!isCurrentPending()) return;
            if (login !== "no") {
              entry.session = {
                ...entry.session,
                state: "succeeded",
                finishedAt: this.stamp(),
              };
              this.onSucceeded?.(provider);
            } else {
              entry.session = withError(
                { ...entry.session, state: "failed" },
                serverText("error.runtimeProfiles.loginNotDetected"),
                this.stamp(),
              );
            }
          },
          () => {
            if (!isCurrentPending()) return;
            entry.session = withError(
              { ...entry.session, state: "failed" },
              serverText("error.runtimeProfiles.loginFailed"),
              this.stamp(),
            );
          },
        );
        return;
      }
      entry.session = withError(
        { ...entry.session, state: "failed" },
        serverText("error.runtimeProfiles.loginFailed"),
        this.stamp(),
      );
    });

    return { ...entry.session };
  }

  async status(provider: "claude"): Promise<RuntimeLoginSession> {
    const entry = this.entries.get(provider);
    if (!entry) return { provider, state: "idle" };
    if (entry.session.state === "pending") {
      const login = await this.checkLogin(provider).catch(() => "no" as const);
      if (this.entries.get(provider) !== entry || entry.session.state !== "pending") {
        return { ...(this.entries.get(provider)?.session ?? { provider, state: "idle" }) };
      }
      if (login === "yes") {
        if (entry.loggedInSeenAt === undefined) {
          entry.loggedInSeenAt = this.now();
        } else if (this.now() - entry.loggedInSeenAt >= this.graceMs) {
          this.terminate(entry);
          entry.session = {
            ...entry.session,
            state: "succeeded",
            finishedAt: this.stamp(),
          };
          this.onSucceeded?.(provider);
        }
      } else {
        entry.loggedInSeenAt = undefined;
      }
    }
    return { ...entry.session };
  }

  cancel(provider: "claude"): RuntimeLoginSession {
    const entry = this.entries.get(provider);
    if (!entry) return { provider, state: "idle" };
    if (entry.session.state === "pending") {
      this.terminate(entry);
      entry.session = {
        ...entry.session,
        state: "cancelled",
        finishedAt: this.stamp(),
      };
    }
    return { ...entry.session };
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.terminate(entry);
    }
    this.entries.clear();
  }
}
