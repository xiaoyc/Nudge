import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShellCommand } from "../src/platform/index.ts";
import { LocalTransport } from "../src/transport/index.ts";

describe("LocalTransport (cross-platform)", () => {
  test("runs 3 concurrent isolated stdio streams and separates stdout/stderr", async () => {
    const t = new LocalTransport();
    const script =
      "for await (const c of Bun.stdin.stream()) { const s = new TextDecoder().decode(c).trim(); console.log('OUT:' + s); console.error('ERR:' + s); }";
    const handles = await Promise.all(
      [1, 2, 3].map((i) =>
        t.spawn("local", {
          cwd: tmpdir(),
          argv: [process.execPath, "-e", script],
          mode: "stdio",
          env: { ID: String(i) },
        })
      )
    );
    const logs = new Map<string, string[]>();
    const donePromises = handles.map((h, i) => {
      const arr: string[] = [];
      logs.set(h.runtimeId, arr);
      return new Promise<void>((resolve) => {
        t.onEvent(h, (ev) => {
          arr.push(`${ev.stream}:${ev.line}`);
          if (arr.length === 2) resolve();
        });
        t.send(h, `msg-${i + 1}`);
      });
    });

    await Promise.all(donePromises);
    for (let i = 0; i < handles.length; i++) {
      const arr = logs.get(handles[i]!.runtimeId)!;
      expect(arr).toContain(`stdout:OUT:msg-${i + 1}`);
      expect(arr).toContain(`stderr:ERR:msg-${i + 1}`);
    }
    await Promise.all(handles.map((h) => t.kill(h)));
  });

  test("reaps detached child process tree on kill", async () => {
    const t = new LocalTransport();
    const spawner =
      "const p = Bun.spawn([process.execPath, '-e', 'setInterval(()=>{},1000)'], { stdin: 'ignore' }); console.log(p.pid); await p.exited;";
    const h = await t.spawn("local", {
      cwd: tmpdir(),
      argv: [process.execPath, "-e", spawner],
      mode: "stdio",
    });
    const childPid = await new Promise<number>((resolve) => {
      t.onEvent(h, (ev) => {
        if (ev.stream === "stdout" && /^\d+$/.test(ev.line)) resolve(Number(ev.line));
      });
    });
    await t.kill(h, "SIGTERM");
    await Bun.sleep(200);
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  test("exec closes stdin and put validates sha256", async () => {
    const t = new LocalTransport();
    const res = await t.exec("local", buildShellCommand("echo done"));
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("done");

    const dir = mkdtempSync(join(tmpdir(), "nudge-put-"));
    try {
      const src = join(dir, "a.txt");
      const dst = join(dir, "nested/b.txt");
      writeFileSync(src, "hello nudge");
      const digest = createHash("sha256").update("hello nudge").digest("hex");
      await expect(t.put("local", src, dst, "0".repeat(64))).rejects.toThrow(/sha256 mismatch/);
      await t.put("local", src, dst, digest);
      expect(readFileSync(dst, "utf8")).toBe("hello nudge");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("round-trips stdio through a wrapper script without hanging", async () => {
    const t = new LocalTransport();
    const dir = mkdtempSync(join(tmpdir(), "nudge-wrapper-"));
    let handle: Awaited<ReturnType<LocalTransport["spawn"]>> | null = null;
    try {
      const scriptPath = join(dir, "echo-line.ts");
      writeFileSync(
        scriptPath,
        [
          "const decoder = new TextDecoder();",
          "let buf = '';",
          "for await (const chunk of Bun.stdin.stream()) {",
          "  buf += decoder.decode(chunk, { stream: true });",
          "  let idx;",
          "  while ((idx = buf.indexOf('\\n')) >= 0) {",
          "    const line = buf.slice(0, idx).replace(/\\r$/, '');",
          "    buf = buf.slice(idx + 1);",
          "    if (line === '__exit__') process.exit(0);",
          "    process.stdout.write(line + '\\n');",
          "  }",
          "}",
        ].join("\n"),
        "utf8"
      );

      let argv: string[];
      if (process.platform === "win32") {
        const wrapperPath = join(dir, "echo-shim.cmd");
        writeFileSync(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
        argv = [wrapperPath];
      } else {
        const wrapperPath = join(dir, "echo-shim.sh");
        writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
          encoding: "utf8",
          mode: 0o755,
        });
        argv = [wrapperPath];
      }

      handle = await t.spawn("local", {
        cwd: dir,
        argv,
        mode: "stdio",
      });
      const h = handle;

      const line = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("wrapper stdio round-trip timed out")), 3000);
        t.onEvent(h, (ev) => {
          if (ev.stream === "stdout" && ev.line.includes("ping-wrapper")) {
            clearTimeout(timer);
            resolve(ev.line);
          }
        });
        void t.send(h, "ping-wrapper").catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      expect(line.trim()).toBe("ping-wrapper");
      const exited = new Promise<void>((resolve) => {
        t.onExit(h, () => resolve());
      });
      await t.send(h, "__exit__");
      await Promise.race([exited, Bun.sleep(1000)]);
      handle = null;
    } finally {
      if (handle) {
        await t.kill(handle).catch(() => {});
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
