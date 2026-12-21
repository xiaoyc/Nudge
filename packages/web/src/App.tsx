import React, { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { LoginView } from "./components/LoginView.tsx";
import { WorkspaceShell } from "./layout/WorkspaceShell.tsx";
import { api } from "./lib/api.ts";

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);

  useEffect(() => {
    api
      .me()
      .then((r) => setAuthed(r.authenticated))
      .catch(() => setAuthed(false));
  }, []);

  return (
    <>
      <Toaster richColors closeButton position="top-right" />
      {authed === null ? (
        <div className="flex min-h-screen items-center justify-center text-xs text-zinc-500">
          加载中...
        </div>
      ) : !authed ? (
        <LoginView onSuccess={() => setAuthed(true)} />
      ) : (
        <WorkspaceShell onLogout={() => void api.logout().then(() => setAuthed(false))} />
      )}
    </>
  );
}
