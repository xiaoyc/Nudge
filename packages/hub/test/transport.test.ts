import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalTransport } from "../src/transport/index.ts";

describe("LocalTransport", () => {
  test("runs 3 concurrent isolated stdio streams and separates stdout/stderr", async () => {
    const t = new LocalTransport();
    const script =
      "for await (const c of Bun.stdin.stream()) { const s = new TextDecoder().decode(c).trim(); console.log('OUT:' + s); console.error('ERR:' + s); }";
    const handles = await Promise.all(
      [1, 2, 3].map((i) =>
        t.spawn("local", {
          cwd: tmpdir(),
          argv: ["bun", "-e", script],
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

  test("reaps detached child process group on kill(-pid)", async () => {
    const t = new LocalTransport();
    const h = await t.spawn("local", {
      cwd: tmpdir(),
      argv: ["sh", "-c", "sleep 60 & echo $!; wait"],
      mode: "stdio",
    });
    const childPid = await new Promise<number>((resolve) => {
      t.onEvent(h, (ev) => {
        if (ev.stream === "stdout" && /^\d+$/.test(ev.line)) resolve(Number(ev.line));
      });
    });
    await t.kill(h, "SIGTERM");
    await Bun.sleep(100);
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
    const res = await t.exec("local", ["sh", "-c", "cat; echo done"]);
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
});
