import React from "react";
import { Drawer } from "vaul";

export function MobileBottomSheet({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-40 bg-black/40 lg:hidden" />
        <Drawer.Content className="fixed bottom-0 left-0 right-0 z-50 flex max-h-[85vh] flex-col rounded-t-2xl border-t border-zinc-200 bg-white outline-none lg:hidden dark:border-zinc-800 dark:bg-zinc-900">
          <div className="mx-auto my-2 h-1 w-10 rounded-full bg-zinc-300 dark:bg-zinc-700" />
          <Drawer.Title className="px-4 pb-2 text-xs font-semibold text-zinc-500">
            {title}
          </Drawer.Title>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
