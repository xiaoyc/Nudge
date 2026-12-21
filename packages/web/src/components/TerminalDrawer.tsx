import React, { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { X } from "lucide-react";

/**
 * Lazy-loaded xterm.js debug terminal drawer (v5.4 §8.5.1, P1B-05).
 */
export default function TerminalDrawer({ onClose, cwd }: { onClose: () => void; cwd?: string }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: "JetBrains Mono, Menlo, monospace",
      theme: { background: "#09090b", foreground: "#e4e4e7" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(ref.current);
    fit.fit();
    term.writeln("\x1b[32m[Nudge Debug Terminal]\x1b[0m");
    term.writeln(`Worktree: ${cwd ?? "(local repo)"}`);
    term.writeln("Hint: Run local shell commands or attach to Phase 3 hc run --bg sessions here.");
    const onResize = () => fit.fit();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      term.dispose();
    };
  }, [cwd]);

  return (
    <div className="flex h-64 flex-col border-t border-zinc-200 bg-zinc-950 dark:border-zinc-800">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5 text-xs text-zinc-400">
        <span>调试终端（xterm.js）</span>
        <button onClick={onClose} className="rounded p-0.5 hover:bg-zinc-800">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div ref={ref} className="flex-1 overflow-hidden p-1" />
    </div>
  );
}
