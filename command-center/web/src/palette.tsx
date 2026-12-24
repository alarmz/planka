// PM-8: Ctrl+K 指令選單、Space 預覽、快捷鍵說明. Placeholder from the integrator; the PM-8 work order replaces the body (docs/dev/PM-CONTRACT.md §2).
/** Mounted once in the shell; renders nothing until opened. */
export function Palette({ go }: { go: (p: string) => void }) {
  void go;
  return null;
}
