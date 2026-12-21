export interface SpawnSpec {
  cwd: string;
  argv: string[];
  env?: Record<string, string | undefined>;
  mode: "stdio";
  wrapper?: string[];
}

export interface RuntimeHandle {
  runtimeId: string;
  machine: string;
  pid: number;
}

export interface TransportLineEvent {
  seq: number;
  stream: "stdout" | "stderr";
  line: string;
}

export interface TransportExitEvent {
  code: number | null;
  signal: string | null;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecutorTransport {
  spawn(machine: string, spec: SpawnSpec): Promise<RuntimeHandle>;
  send(h: RuntimeHandle, line: string): Promise<void>;
  onEvent(h: RuntimeHandle, cb: (ev: TransportLineEvent) => void): void;
  onExit(h: RuntimeHandle, cb: (ev: TransportExitEvent) => void): void;
  kill(h: RuntimeHandle, signal?: NodeJS.Signals): Promise<void>;
  exec(machine: string, argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  put(machine: string, localPath: string, remotePath: string, sha256?: string): Promise<void>;
}
