import React, { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api.ts";

export function ProjectsView({ onCreated }: { onCreated: () => void }) {
  const [projects, setProjects] = useState<any[]>([]);
  const [bots, setBots] = useState<any[]>([]);
  const [projName, setProjName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [botName, setBotName] = useState("");
  const [instName, setInstName] = useState("");
  const [selectedBot, setSelectedBot] = useState("");
  const [selectedProj, setSelectedProj] = useState("");

  const load = async () => {
    const [p, b] = await Promise.all([api.projects(), api.bots()]);
    setProjects(p.projects);
    setBots(b.bots);
    if (!selectedProj && p.projects[0]) setSelectedProj(p.projects[0].project_id);
    if (!selectedBot && b.bots[0]) setSelectedBot(b.bots[0].bot_id);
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
      toast.success("项目已创建并初始化 _brain_ro");
      await load();
      onCreated();
    } catch (e: any) {
      toast.error(e.message);
    }
  };

  const createBot = async () => {
    if (!botName.trim()) return;
    try {
      await api.createBot(botName.trim());
      setBotName("");
      toast.success("Bot 角色已创建");
      await load();
    } catch (e: any) {
      toast.error(e.message);
    }
  };

  const createInst = async () => {
    if (!selectedBot || !selectedProj || !instName.trim()) return;
    try {
      await api.createInstance({
        bot_id: selectedBot,
        project_id: selectedProj,
        display_name: instName.trim(),
      });
      setInstName("");
      toast.success("Bot 项目实例已创建");
      onCreated();
    } catch (e: any) {
      toast.error(e.message);
    }
  };

  return (
    <div className="flex-1 overflow-auto p-6">
      <div className="mx-auto max-w-3xl space-y-6">
        <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="mb-3 text-sm font-semibold">新建项目（本地 Git 仓库）</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            <input value={projName} onChange={(e) => setProjName(e.target.value)} placeholder="项目名称" className="rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-sm dark:border-zinc-700" />
            <input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder="/Users/me/code/my-repo" className="rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-sm font-mono dark:border-zinc-700" />
          </div>
          <button onClick={createProj} className="mt-2 inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900">
            <Plus className="h-3.5 w-3.5" /> 添加项目
          </button>
          <div className="mt-3 space-y-2">
            {projects.map((p) => (
              <div key={p.project_id} className="flex items-center justify-between rounded-lg bg-zinc-50 px-3 py-2 text-xs dark:bg-zinc-800/50">
                <div>
                  <div className="font-medium">{p.display_name}</div>
                  <div className="font-mono text-zinc-500">{p.repo_path} · {p.integration_branch}</div>
                </div>
                <div className="flex gap-1.5">
                  <button onClick={() => api.syncUpstream(p.project_id).then((r) => toast.success(`同步结果: ${r.outcome}`)).catch((e) => toast.error(e.message))} className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700">Sync</button>
                  <button onClick={() => api.promoteProject(p.project_id, "pr").then(() => toast.success("已发起 PR")).catch((e) => toast.error(e.message))} className="rounded bg-emerald-600 px-2 py-1 text-white">Promote</button>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="mb-3 text-sm font-semibold">新建 Bot 角色与项目实例</h3>
          <div className="mb-3 flex gap-2">
            <input value={botName} onChange={(e) => setBotName(e.target.value)} placeholder="角色名（如 架构师）" className="flex-1 rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-sm dark:border-zinc-700" />
            <button onClick={createBot} className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900">新建角色</button>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            <select value={selectedBot} onChange={(e) => setSelectedBot(e.target.value)} className="rounded-lg border border-zinc-300 bg-transparent px-2 py-1.5 text-xs dark:border-zinc-700">
              {bots.map((b) => <option key={b.bot_id} value={b.bot_id}>{b.display_name}</option>)}
            </select>
            <select value={selectedProj} onChange={(e) => setSelectedProj(e.target.value)} className="rounded-lg border border-zinc-300 bg-transparent px-2 py-1.5 text-xs dark:border-zinc-700">
              {projects.map((p) => <option key={p.project_id} value={p.project_id}>{p.display_name}</option>)}
            </select>
            <input value={instName} onChange={(e) => setInstName(e.target.value)} placeholder="实例展示名" className="rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-xs dark:border-zinc-700" />
          </div>
          <button onClick={createInst} className="mt-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900">绑定实例</button>
        </section>
      </div>
    </div>
  );
}

export function MemoryView() {
  const [docs, setDocs] = useState<any[]>([]);
  const [proposals, setProposals] = useState<any[]>([]);
  const [userMd, setUserMd] = useState("");
  const load = async () => {
    const [d, p] = await Promise.all([api.memoryDocs(), api.memoryProposals()]);
    setDocs(d.docs);
    setProposals(p.proposals);
    const u = d.docs.find((x) => x.scope === "shared" && x.rel_path === "USER.md");
    if (u) setUserMd(u.content);
  };
  useEffect(() => { void load(); }, []);
  return (
    <div className="flex-1 overflow-auto p-6">
      <div className="mx-auto max-w-3xl space-y-5">
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="mb-2 text-sm font-semibold">共享 USER.md（SQLite SSOT）</h3>
          <textarea value={userMd} onChange={(e) => setUserMd(e.target.value)} rows={4} className="w-full rounded-lg border border-zinc-300 bg-transparent p-2 font-mono text-xs dark:border-zinc-700" />
          <button onClick={() => api.saveMemoryDoc({ scope: "shared", kind: "user_profile", relPath: "USER.md", title: "USER.md", content: userMd }).then(() => { toast.success("已保存 USER.md"); void load(); })} className="mt-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900">保存并导出镜像</button>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="mb-2 text-sm font-semibold">记忆文档（{docs.length}）</h3>
          <div className="space-y-1.5 text-xs">
            {docs.map((d) => (
              <div key={d.doc_id} className="flex justify-between rounded bg-zinc-50 px-3 py-1.5 dark:bg-zinc-800/50">
                <span className="font-mono">[{d.scope}] {d.rel_path}</span>
                <span className="text-zinc-500 tabular-nums">v{d.version} · {d.byte_size} B</span>
              </div>
            ))}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="mb-2 text-sm font-semibold">/review 提案（{proposals.length}）</h3>
          {proposals.map((mp) => (
            <div key={mp.proposal_id} className="mb-2 flex items-center justify-between rounded bg-zinc-50 px-3 py-2 text-xs dark:bg-zinc-800/50">
              <span>{mp.action_type} · {mp.status}</span>
              {mp.status === "pending" && (
                <div className="flex gap-1.5">
                  <button onClick={() => api.approveProposal(mp.proposal_id).then((r) => { toast.success(r.outcome); void load(); })} className="rounded bg-emerald-600 px-2 py-1 text-white">批准</button>
                  <button onClick={() => api.rejectProposal(mp.proposal_id).then(() => void load())} className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700">驳回</button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function SkillsAndTicketsView({ tab }: { tab: "skills" | "tickets" }) {
  const [skills, setSkills] = useState<any[]>([]);
  const [tickets, setTickets] = useState<any[]>([]);
  const load = async () => {
    if (tab === "skills") setSkills((await api.skills()).skills);
    else setTickets((await api.tickets()).tickets);
  };
  useEffect(() => { void load(); }, [tab]);
  return (
    <div className="flex-1 overflow-auto p-6">
      <div className="mx-auto max-w-3xl space-y-3">
        <h2 className="text-base font-semibold">{tab === "skills" ? "中心化 Skill 市场" : "跨 Bot 异步工单"}</h2>
        {tab === "skills" ? (
          skills.length === 0 ? <p className="text-xs text-zinc-500">暂无已导入 Skill。</p> : skills.map((s) => (
            <div key={`${s.skill_id}@${s.version}`} className="flex items-center justify-between rounded-xl border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div>
                <div className="font-semibold">{s.name} ({s.skill_id}@{s.version})</div>
                <div className="font-mono text-[10px] text-zinc-500">sha256: {s.content_hash.slice(0, 16)}… · {s.status}</div>
              </div>
              <div className="flex gap-1.5">
                <button onClick={() => api.setSkillStatus(s.skill_id, s.version, "approved").then(() => void load())} className="rounded bg-emerald-600 px-2 py-1 text-white">批准</button>
                <button onClick={() => api.setSkillStatus(s.skill_id, s.version, "disabled").then(() => void load())} className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700">禁用</button>
              </div>
            </div>
          ))
        ) : (
          tickets.length === 0 ? <p className="text-xs text-zinc-500">暂无跨 Bot 工单。</p> : tickets.map((tk) => (
            <div key={tk.ticket_id} className="flex items-center justify-between rounded-xl border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div>
                <div className="font-semibold">{tk.title}</div>
                <div className="font-mono text-[11px] text-zinc-500">{tk.from_instance_id} → {tk.to_instance_id} · {tk.status}</div>
              </div>
              {(tk.status === "open" || tk.status === "in_progress") && (
                <button onClick={() => api.cancelTicket(tk.ticket_id).then(() => { toast.success("已取消并解挂"); void load(); })} className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700">取消并解挂</button>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
