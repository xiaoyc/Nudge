import React, { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, Globe } from "lucide-react";
import { toast } from "sonner";
import type { BotProfileRow } from "@nudge/shared";
import { api, type TreeInstance, type TreeProject } from "../../lib/api.ts";

export function BotTab({
  bot,
  project,
  instance,
  onOpenBotProfile,
}: {
  bot: BotProfileRow | null;
  project: TreeProject | null;
  instance: TreeInstance | null;
  onOpenBotProfile: (botId: string) => void;
}) {
  const [memory, setMemory] = useState("");
  const [proposals, setProposals] = useState<any[]>([]);
  const [skills, setSkills] = useState<any[]>([]);
  const [botBindings, setBotBindings] = useState<any[]>([]);
  const [instBindings, setInstBindings] = useState<any[]>([]);

  const isGlobal = project === null || instance === null;

  const load = useCallback(async () => {
    if (!bot) return;
    const [docsRes, propRes, skillRes] = await Promise.all([
      api.memoryDocs(),
      api.memoryProposals(),
      api.skills(),
    ]);

    if (isGlobal) {
      const memDoc = docsRes.docs.find(
        (d) => d.scope === "global" && d.bot_id === bot.bot_id && d.rel_path === "MEMORY.md"
      );
      setMemory(memDoc?.content ?? "");
      setProposals(
        propRes.proposals.filter((p) => p.bot_id === bot.bot_id && p.instance_id === null)
      );
    } else {
      const memDoc = docsRes.docs.find(
        (d) =>
          d.scope === "project" &&
          d.bot_id === bot.bot_id &&
          d.project_id === project.project_id &&
          d.rel_path === "MEMORY.md"
      );
      setMemory(memDoc?.content ?? "");
      setProposals(propRes.proposals.filter((p) => p.instance_id === instance.instance_id));
    }

    setSkills(skillRes.skills.filter((s) => s.status === "approved"));
    setBotBindings(skillRes.botBindings.filter((b) => b.bot_id === bot.bot_id));
    setInstBindings(
      instance ? skillRes.bindings.filter((b) => b.instance_id === instance.instance_id) : []
    );
  }, [bot?.bot_id, project?.project_id, instance?.instance_id, isGlobal]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!bot) {
    return (
      <div className="p-6 text-center text-xs text-zinc-500">请先选择一个会话以管理对应 Bot。</div>
    );
  }

  return (
    <div className="flex-1 space-y-4 overflow-auto p-3 text-xs">
      {/* Compact Bot Identity Card */}
      <section className="flex items-center gap-3 rounded-xl border border-zinc-200 bg-zinc-50/50 p-3 dark:border-zinc-800 dark:bg-zinc-900/50">
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white"
          style={{ backgroundColor: bot.avatar_color || "#18181b" }}
        >
          {[...bot.display_name].slice(0, 1).join("").toUpperCase() || "B"}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold text-zinc-900 dark:text-zinc-100">
            {bot.display_name}
          </div>
          <div className="truncate text-[10px] text-zinc-500">
            {isGlobal ? (
              <span className="inline-flex items-center gap-1">
                <Globe className="h-2.5 w-2.5" /> 全局会话上下文
              </span>
            ) : (
              `${bot.role_title ? `${bot.role_title} · ` : ""}${project.display_name}`
            )}
          </div>
        </div>
        <button
          onClick={() => onOpenBotProfile(bot.bot_id)}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[10px] font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
        >
          完整档案 <ArrowUpRight className="h-3 w-3" />
        </button>
      </section>

      {/* Memory editor (Global or Project depending on session scope) */}
      <section className="space-y-1.5 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
        <div className="font-semibold">
          {isGlobal ? "全局记忆（MEMORY.md）" : `项目记忆 · ${project.display_name}（MEMORY.md）`}
        </div>
        <textarea
          value={memory}
          onChange={(e) => setMemory(e.target.value)}
          rows={5}
          placeholder={
            isGlobal
              ? "记录跨项目通用的偏好与长期决策..."
              : "记录本项目架构约束与关键决策..."
          }
          className="w-full rounded-lg border border-zinc-300 bg-transparent p-2 font-mono text-[11px] dark:border-zinc-700"
        />
        <button
          onClick={() =>
            api
              .saveMemoryDoc(
                isGlobal
                  ? {
                      scope: "global",
                      botId: bot.bot_id,
                      kind: "memory",
                      relPath: "MEMORY.md",
                      title: `${bot.display_name} · 全局记忆`,
                      content: memory,
                    }
                  : {
                      scope: "project",
                      botId: bot.bot_id,
                      projectId: project.project_id,
                      kind: "memory",
                      relPath: "MEMORY.md",
                      title: "MEMORY.md",
                      content: memory,
                    }
              )
              .then(() => {
                toast.success(isGlobal ? "已保存全局记忆" : "已保存项目记忆");
                void load();
              })
              .catch((e) => toast.error(e.message))
          }
          className="rounded-md bg-zinc-900 px-2.5 py-1 text-[11px] text-white dark:bg-zinc-100 dark:text-zinc-900"
        >
          保存记忆
        </button>
      </section>

      {/* Pending proposals */}
      <section className="space-y-2 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
        <div className="font-semibold">
          {isGlobal ? "全局记忆提案" : "本项目记忆提案"}（
          {proposals.filter((p) => p.status === "pending").length}）
        </div>
        {proposals.length === 0 ? (
          <p className="text-[11px] text-zinc-400">暂无提案</p>
        ) : (
          proposals.slice(0, 6).map((mp) => (
            <div key={mp.proposal_id} className="rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[10px]">
                  {mp.action_type} · {mp.status}
                </span>
                {mp.status === "pending" && (
                  <div className="flex gap-1">
                    <button
                      onClick={() =>
                        api.approveProposal(mp.proposal_id).then((r) => {
                          toast.success(r.outcome);
                          void load();
                        })
                      }
                      className="rounded bg-emerald-600 px-2 py-0.5 text-[10px] text-white"
                    >
                      批准
                    </button>
                    <button
                      onClick={() => api.rejectProposal(mp.proposal_id).then(() => void load())}
                      className="rounded border border-zinc-300 px-2 py-0.5 text-[10px] dark:border-zinc-600"
                    >
                      驳回
                    </button>
                  </div>
                )}
              </div>
              {mp.diff_preview && (
                <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-zinc-500">
                  {mp.diff_preview}
                </pre>
              )}
            </div>
          ))
        )}
      </section>

      {/* Skills */}
      <section className="space-y-1.5 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
        <div className="font-semibold">
          {isGlobal ? "全局 Skills" : "Skills（继承全局 + 本项目覆盖）"}
        </div>
        {skills.length === 0 ? (
          <p className="text-[11px] text-zinc-400">暂无已批准 Skill，可在管理中心导入与审核。</p>
        ) : (
          skills.map((s) => {
            const botBound = botBindings.some((b) => b.skill_id === s.skill_id);
            const instRow = instBindings.find((b) => b.skill_id === s.skill_id);
            const active = instRow ? instRow.enabled === 1 : botBound;

            return (
              <div
                key={`${s.skill_id}@${s.version}`}
                className="flex items-center justify-between gap-2 rounded bg-zinc-50 px-2 py-1.5 dark:bg-zinc-800/50"
              >
                <div className="min-w-0">
                  <div className="truncate font-mono text-[10px]">
                    {s.skill_id}@{s.version}
                  </div>
                  {!isGlobal && botBound && !instRow && (
                    <div className="text-[9px] text-zinc-400">继承自 Bot 全局</div>
                  )}
                  {!isGlobal && instRow?.enabled === 0 && (
                    <div className="text-[9px] text-amber-600">已在当前项目停用</div>
                  )}
                </div>

                {isGlobal ? (
                  botBound ? (
                    <button
                      onClick={() =>
                        api.unbindSkillFromBot(bot.bot_id, s.skill_id).then(() => void load())
                      }
                      className="text-[10px] text-zinc-500 hover:text-red-500"
                    >
                      解绑
                    </button>
                  ) : (
                    <button
                      onClick={() =>
                        api
                          .bindSkillToBot(bot.bot_id, s.skill_id, s.version, "both")
                          .then(() => {
                            toast.success("已绑定全局 Skill");
                            void load();
                          })
                          .catch((e) => toast.error(e.message))
                      }
                      className="rounded border border-zinc-300 px-1.5 py-0.5 text-[10px] dark:border-zinc-600"
                    >
                      绑定
                    </button>
                  )
                ) : active ? (
                  <button
                    onClick={() =>
                      (botBound
                        ? api.disableSkillOnInstance(instance.instance_id, s.skill_id, s.version)
                        : api.unbindSkill(instance.instance_id, s.skill_id)
                      ).then(() => {
                        toast.success("已在当前项目停用");
                        void load();
                      })
                    }
                    className="text-[10px] text-emerald-600 hover:text-red-500"
                  >
                    已启用 · 停用
                  </button>
                ) : (
                  <button
                    onClick={() =>
                      api
                        .bindSkill(instance.instance_id, s.skill_id, s.version, "both")
                        .then(() => {
                          toast.success("已在当前项目启用");
                          void load();
                        })
                        .catch((e) => toast.error(e.message))
                    }
                    className="rounded border border-zinc-300 px-1.5 py-0.5 text-[10px] dark:border-zinc-600"
                  >
                    启用
                  </button>
                )}
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}
