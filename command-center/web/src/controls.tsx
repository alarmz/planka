// Small shared controls of the PM pages (PM-2; reused by PM-3, PM-4, PM-5): relative time, chip, labelled select, segmented
// buttons, popup menu, checkbox list, filter menu, error with retry. Styles are in pm-tasks.css (loaded by tasks.tsx, which the
// shell always imports).
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';


/** Relative time for lists (PM-CONTRACT §3.3). Written in viewstate.ts so it can be tested without a browser. */
export { ago } from './viewstate';

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]';
export function focusFirst(el: HTMLElement | null, selector: string = FOCUSABLE): void {
  (el?.querySelector<HTMLElement>(selector) ?? el?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
}

/** An applied value with an optional remove button, e.g. 「狀態：執行中、可派工 ✕」. */
export function Chip({ children, onRemove, removeLabel = '移除', testid = 'chip', field }: { children: ReactNode; onRemove?: () => void;
  removeLabel?: string; testid?: string; field?: string }) {
  return (
    <span className="pm-chip" data-testid={testid} data-field={field}>
      <span className="pm-chip-text">{children}</span>
      {onRemove && <button type="button" className="pm-chip-x" aria-label={removeLabel} title={removeLabel} data-testid={`${testid}-remove`} onClick={onRemove}>✕</button>}
    </span>
  );
}

/** A native select with its label on the same line. `disabled` with a `hint` says why it cannot be changed: as the tooltip of
 *  the whole field (a disabled control gets no hover of its own in every browser) and as its description for a screen reader. */
export function SelectField<T extends string>({ label, value, options, onChange, testid, disabled, hint }: { label: string; value: T;
  options: { value: T; label: string }[]; onChange: (v: T) => void; testid?: string; disabled?: boolean; hint?: string }) {
  const hintId = useId();
  return (
    <>
      <label className={`pm-field${disabled ? ' pm-off' : ''}`} title={hint}>
        <span>{label}</span>
        <select data-testid={testid} value={value} disabled={disabled} aria-describedby={hint ? hintId : undefined}
          onChange={(e) => onChange(e.target.value as T)}>
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      {/* outside the label, or the reason would be read as part of the control's name */}
      {hint && <span id={hintId} className="pm-sr" data-testid={testid ? `${testid}-hint` : undefined}>{hint}</span>}
    </>
  );
}

/** Two or more exclusive choices as buttons (清單｜看板). A disabled choice says why in its `title`. */
export function Segmented<T extends string>({ label, value, options, onChange, testid = 'seg' }: { label: string; value: T;
  options: { value: T; label: string; disabled?: boolean; title?: string }[]; onChange: (v: T) => void; testid?: string }) {
  return (
    <div className="pm-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" className={o.value === value ? 'on' : ''} aria-pressed={o.value === value} disabled={o.disabled}
          title={o.title} data-testid={`${testid}-${o.value}`} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

/** A button that opens a panel under it. Esc closes and returns focus to the button; a click or Tab outside closes;
 *  ↑/↓ move between the panel's controls. The open state is the menu's own, so a data refresh of the page does not close it. */
export function Menu({ label, title, testid, align = 'start', onOpen, disabled, hint, children }: { label: ReactNode; title: string;
  testid?: string; align?: 'start' | 'end'; onOpen?: () => void; disabled?: boolean; hint?: string; children: (close: () => void) => ReactNode }) {
  const [isOpen, setOpen] = useState(false);
  const open = isOpen && !disabled; // switched off while open: the panel goes with it
  const hintId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { setOpen(false); button.current?.focus(); }, []);
  const opened = useRef(onOpen);
  opened.current = onOpen;
  useEffect(() => { if (open) opened.current?.(); }, [open]); // each opening: the place to read the choices again
  useEffect(() => {
    if (!open) return;
    if (!panel.current?.contains(document.activeElement)) focusFirst(panel.current);
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (items.length === 0) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    items[e.key === 'ArrowDown' ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1)].focus();
  };
  return (
    <div className="pm-menu" ref={root} onKeyDown={onKeyDown} title={hint}
      onBlur={(e) => { if (open && e.relatedTarget instanceof Node && !root.current?.contains(e.relatedTarget)) setOpen(false); }}>
      <button ref={button} type="button" className="secondary" aria-haspopup="dialog" aria-expanded={open} data-testid={testid}
        disabled={disabled} aria-describedby={hint ? hintId : undefined} onClick={() => setOpen(!open)}>{label}</button>
      {hint && <span id={hintId} className="pm-sr">{hint}</span>}
      {open && (
        <div ref={panel} className={`pm-menu-panel pm-menu-${align}`} role="dialog" aria-label={title} data-testid={testid ? `${testid}-panel` : undefined}>
          {children(close)}
        </div>
      )}
    </div>
  );
}

export type Option = { value: string; label: string; disabled?: boolean; hint?: string };

/** Checkboxes, one per option. `hint` explains a disabled one (「一律顯示」). */
export function CheckList({ options, selected, onToggle, testid = 'check-option', empty = '沒有可選的項目' }: { options: Option[];
  selected: string[]; onToggle: (value: string) => void; testid?: string; empty?: string }) {
  if (options.length === 0) return <p className="muted small pm-menu-note">{empty}</p>;
  return (
    <ul className="pm-checks">
      {options.map((o) => (
        <li key={o.value}>
          <label className="pm-check" title={o.hint}>
            <input type="checkbox" checked={selected.includes(o.value)} disabled={o.disabled} data-testid={testid} data-value={o.value}
              onChange={() => onToggle(o.value)} />
            <span>{o.label}</span>
            {o.hint && <span className="muted small">{o.hint}</span>}
          </label>
        </li>
      ))}
    </ul>
  );
}

/** `status` is for choices that come from the server: `loading` before the first answer, `error` when the last read failed
 *  (the choices shown may be old or missing); `onRetry` reads them again. Fixed choices leave both out. */
export type FilterFieldDef = { key: string; label: string; options: Option[]; status?: 'loading' | 'error'; onRetry?: () => void };

/** 「＋ 篩選」: pick a field, then tick its values (several values of one field are OR). Every tick applies at once and the
 *  menu stays open; 「‹ 欄位」 goes back to the fields. `onOpen` runs each time the menu opens. */
export function FilterMenu({ fields, selected, onToggle, onOpen, testid = 'filter-menu' }: { fields: FilterFieldDef[];
  selected: Record<string, string[]>; onToggle: (field: string, value: string) => void; onOpen?: () => void; testid?: string }) {
  return (
    <Menu label="＋ 篩選" title="篩選" testid={testid} onOpen={onOpen}>
      {() => <FilterBody fields={fields} selected={selected} onToggle={onToggle} />}
    </Menu>
  );
}

function FilterBody({ fields, selected, onToggle }: { fields: FilterFieldDef[]; selected: Record<string, string[]>;
  onToggle: (field: string, value: string) => void }) {
  const [field, setField] = useState<string | null>(null);
  const last = useRef<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // keep the keyboard inside the step that just appeared: the first value, or the field we came back from
    focusFirst(box.current, field ? 'input:not(:disabled)' : last.current ? `[data-field="${last.current}"]` : FOCUSABLE);
    last.current = field;
  }, [field]);
  const def = fields.find((f) => f.key === field);
  const status = def?.status;
  const count = def?.options.length;
  useEffect(() => {
    // the choices arrived or 「重試」 went away while it had the focus: the keyboard must not fall out of the menu
    if (document.activeElement === document.body || document.activeElement === null) focusFirst(box.current, 'input:not(:disabled)');
  }, [status, count]);
  return (
    <div ref={box} className="pm-filter">
      {!def ? (
        <ul className="pm-menu-list">
          {fields.map((f) => {
            const n = (selected[f.key] ?? []).length;
            return (
              <li key={f.key}>
                <button type="button" className="pm-menu-item" data-testid="filter-field" data-field={f.key} onClick={() => setField(f.key)}>
                  <span>{f.label}</span><span className="muted small">{n > 0 ? `已選 ${n} ›` : '›'}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <>
          <div className="pm-menu-head">
            <button type="button" className="link" data-testid="filter-back" onClick={() => setField(null)}>‹ 欄位</button>
            <strong>{def.label}</strong>
          </div>
          {def.status === 'error' && (
            <p className="pm-menu-note pm-menu-error" role="alert" data-testid="filter-options-error">
              <span>選項載入失敗，顯示的可能不完整。</span>
              {def.onRetry && <button type="button" className="link" data-testid="filter-options-retry" onClick={def.onRetry}>重試</button>}
            </p>
          )}
          {def.status === 'loading' && def.options.length === 0 ? <p className="muted small pm-menu-note" data-testid="filter-options-loading">載入中…</p>
            : (def.status !== 'error' || def.options.length > 0)
              && <CheckList options={def.options} selected={selected[def.key] ?? []} onToggle={(v) => onToggle(def.key, v)} testid="filter-option" />}
        </>
      )}
    </div>
  );
}

/** The error state of a page that has nothing to show yet: what happened and a way to try again. */
export function ErrorRetry({ text, onRetry, testid = 'load-error' }: { text: string; onRetry: () => void; testid?: string }) {
  return (
    <div className="banner error pm-error" role="alert" data-testid={testid}>
      <span>{text}</span>
      <button type="button" className="secondary" data-testid={`${testid}-retry`} onClick={onRetry}>重試</button>
    </div>
  );
}
