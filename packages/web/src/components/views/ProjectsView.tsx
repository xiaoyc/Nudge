import React, { useEffect, useState } from "react";
import { MessageSquarePlus, Plus } from "lucide-react";
import { toast } from "sonner";
import type { BotProfileRow } from "@nudge/shared";
import { api, type ProviderInfo, type TreeProject } from "../../lib/api.ts";
import { NewSessionModal } from "../modals/NewSessionModal.tsx";

export function ProjectsView({
  bots,
  providers,
  onCreated,
  onOpenSession,
}: {
  bots: BotProfileRow[];
  providers: ProviderInfo[];
  onCreated: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const [projects, setProjects] = useState<TreeProject[]>([]);
  const [projName, setProjName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [newChatProjectId, setNewChatProjectId] = useState<string | null>(null);

  const load = async () => {
    const p = await api.projects();
    setProjects(p.projects);
  };

  useEffect(() => {
    void load();
  }, []);

  const createProj = async () => {
    if (!projName.trim() || !repoPath.trim()) return;
    try {
      await api.createProject({ display_name: projName.trim(), repo_path: repoPath.trim() });
      setProjName("");
      setRepoPath("");
      toast.success("项目已创建（自动初始化默认主线会话）");
      await load();
      onCreated();
    } catch (e: any) {
      toast.error(e.message);
    }
  };

  return (
    <div className="flex-1 overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-3xl space-y-6">
        <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="mb-1 text-sm font-semibold">代码仓库（Projects）</h3>
          <p className="mb-3 text-xs text-zinc-500">
            每个 Project 对应一个 Git 仓库与集成分支。任意 Bot 发起会话时选择项目，即可自动接入该仓库上下文并派发 Worktree 子任务。
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              value={projName}
              onChange={(e) => setProjName(e.target.value)}
              placeholder="项目名称"
              className="rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-sm dark:border-zinc-700"
            />
            <input
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="/srv/repos/my-project"
              className="rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 font-mono text-sm dark:border-zinc-700"
            />
          </div>
          <button
            onClick={() => void createProj()}
            className="mt-2 inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
          >
            <Plus className="h-3.5 w-3.5" /> 添加项目
          </button>

          <div className="mt-4 space-y-2">
            {projects.length === 0 ? (
              <p className="py-4 text-center text-xs text-zinc-400">暂无项目，添加仓库后即可开始协作。</p>
            ) : (
              projects.map((p) => (
                <div
                  key={p.project_id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-50 px-3 py-2.5 text-xs dark:bg-zinc-800/50"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{p.display_name}</span>
                      {p.integration_alert && (
                        <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] text-red-700 dark:bg-red-950/60 dark:text-red-300">
                          集成分支告警
                        </span>
                      )}
                    </div>
                    <div className="truncate font-mono text-[11px] text-zinc-500">
                      {p.repo_path} · {p.integration_branch}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      onClick={() => setNewChatProjectId(p.project_id)}
                      className="inline-flex items-center gap-1 rounded bg-zinc-900 px-2 py-1 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      <MessageSquarePlus className="h-3 w-3" /> 发起会话
                    </button>
                    <button
                      onClick={() =>
                        api
                          .syncUpstream(p.project_id)
                          .then((r) => toast.success(`同步结果: ${r.outcome}`))
                          .catch((e) => toast.error(e.message))
                      }
                      className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700"
                    >
                      Sync
                    </button>
                    <button
                      onClick={() =>
                        api
                          .promoteProject(p.project_id, "pr")
                          .then(() => toast.success("已发起 Promote PR"))
                          .catch((e) => toast.error(e.message))
                      }
                      className="rounded bg-emerald-600 px-2 py-1 text-white"
                    >
                      Promote
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {newChatProjectId && (
        <NewSessionModal
          bots={bots}
          projects={projects}
          providers={providers}
          initialProjectId={newChatProjectId}
          onClose={() => setNewChatProjectId(null)}
          onCreated={(sid) => {
            onCreated();
            onOpenSession(sid);
          }}
          onProvidersRefresh={onCreated}
        />
      )}
    </div>
  );
}
