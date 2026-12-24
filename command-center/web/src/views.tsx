// PM-4: 儲存的 view（任務頁左側清單與儲存按鈕）. Placeholder from the integrator; the X2 work package replaces the bodies
// (docs/dev/PM-CONTRACT.md §4.1). Names and props are fixed: tasks.tsx mounts them.
export function ViewSidebar({ go }: { go: (p: string) => void }) {
  void go;
  return null;
}

export function ViewActions({ go }: { go: (p: string) => void }) {
  void go;
  return null;
}
