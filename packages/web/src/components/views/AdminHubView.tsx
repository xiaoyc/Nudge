import React, { useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/utils.ts";

export function AdminHubView() {
  const [sub, setSub] = useState<"memory" | "skills" | "tickets">("memory");
  const [userMd, setUserMd] = useState("");
  const [docs, setDocs] = useState<any[]>([]);
  const [skills, setSkills] = useState<any[]>([]);
  const [tickets, setTickets] = useState<any[]>([]);

  const load = async () => {
    const [d, s, t] = await Promise.all([api.memoryDocs(), api.skills(), api.tickets()]);
    setDocs(d.docs);
    const u = d.docs.find((x: any) => x.scope === "shared" && x.rel_path === "USER.md");
    if (u) setUserMd(u.content);
    setSkills(s.skills);
    setTickets(t.tickets);
  };

  useEffect(() => {
    void load();
  }, []);

  return (
    <div className="flex-1 overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">全局管理中心</h2>
          <div className="flex rounded-lg border border-zinc-200 bg-white p-0.5 text-xs dark:border-zinc-800 dark:bg-zinc-900">
            {(
              [
                { id: "memory", label: "全局记忆" },
                { id: "skills", label: "Skill 市场" },
                { id: "tickets", label: "跨 Bot 工单" },
              ] as const
            ).map((it) => (
              <button
                key={it.id}
                onClick={() => setSub(it.id)}
                className={cn(
                  "rounded-md px-3 py-1 transition",
                  sub === it.id && "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                )}
              >
                {it.label}
              </button>
            ))}
          </div>
        </div>

        {sub === "memory" && (
          <div className="space-y-4">
            <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
              <h3 className="mb-2 text-sm font-semibold">共享 USER.md（SQLite SSOT）</h3>
              <textarea
                value={userMd}
                onChange={(e) => setUserMd(e.target.value)}
                rows={6}
                className="w-full rounded-lg border border-zinc-300 bg-transparent p-2 font-mono text-xs dark:border-zinc-700"
              />
              <button
                onClick={() =>
                  api
                    .saveMemoryDoc({
                      scope: "shared",
                      kind: "user_profile",
                      relPath: "USER.md",
                      title: "USER.md",
                      content: userMd,
                    })
                    .then(() => {
                      toast.success("已保存 USER.md 并导出镜像");
                      void load();
                    })
                    .catch((e) => toast.error(e.message))
                }
                className="mt-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
              >
                保存并导出镜像
              </button>
            </section>
            <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
              <h3 className="mb-2 text-sm font-semibold">全部记忆文档（{docs.length}）</h3>
              <div className="space-y-1.5 text-xs">
                {docs.map((d) => (
                  <div
                    key={d.doc_id}
                    className="flex justify-between rounded bg-zinc-50 px-3 py-1.5 dark:bg-zinc-800/50"
                  >
                    <span className="font-mono">
                      [{d.scope}] {d.rel_path}
                    </span>
                    <span className="text-zinc-500 tabular-nums">
                      v{d.version} · {d.byte_size} B
                    </span>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {sub === "skills" && (
          <div className="space-y-2">
            {skills.length === 0 ? (
              <p className="text-xs text-zinc-500">暂无已导入 Skill。</p>
            ) : (
              skills.map((s) => (
                <div
                  key={`${s.skill_id}@${s.version}`}
                  className="flex items-center justify-between rounded-xl border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                >
                  <div>
                    <div className="font-semibold">
                      {s.name} ({s.skill_id}@{s.version})
                    </div>
                    <div className="font-mono text-[10px] text-zinc-500">
                      sha256: {s.content_hash.slice(0, 16)}… · {s.status}
                    </div>
                  </div>
                  <div className="flex gap-1.5">
                    <button
                      onClick={() =>
                        api.setSkillStatus(s.skill_id, s.version, "approved").then(() => void load())
                      }
                      className="rounded bg-emerald-600 px-2 py-1 text-white"
                    >
                      批准
                    </button>
                    <button
                      onClick={() =>
                        api.setSkillStatus(s.skill_id, s.version, "disabled").then(() => void load())
                      }
                      className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700"
                    >
                      禁用
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {sub === "tickets" && (
          <div className="space-y-2">
            {tickets.length === 0 ? (
              <p className="text-xs text-zinc-500">暂无跨 Bot 协作工单。</p>
            ) : (
              tickets.map((tk) => (
                <div
                  key={tk.ticket_id}
                  className="flex items-center justify-between rounded-xl border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                >
                  <div>
                    <div className="font-semibold">{tk.title}</div>
                    <div className="font-mono text-[11px] text-zinc-500">
                      {tk.from_instance_id} → {tk.to_instance_id} · {tk.status}
                    </div>
                  </div>
                  {(tk.status === "open" || tk.status === "in_progress") && (
                    <button
                      onClick={() =>
                        api.cancelTicket(tk.ticket_id).then(() => {
                          toast.success("已取消并解挂");
                          void load();
                        })
                      }
                      className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700"
                    >
                      取消并解挂
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
