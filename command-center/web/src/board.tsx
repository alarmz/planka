// PM-3 看板 (ADR-0028 §2): the tasks of the task page as six stage columns. Read-only: a task's state belongs to the Engine, so
// nothing here can be dragged. 需處理／失敗 are not a stage: they are a warning row above the columns, shown only when there are
// any. 取消中／已取消 are not on the board. Which state goes where, how many cards a column draws and where 「還有 N 個」 leads
// are pure functions in viewstate.ts (tests/web-unit/board.spec.ts); tasks.tsx reads the data and shows this in `layout=board`.
import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { STATE_LABEL } from './common';
import { isTyping } from './hotkeys';
import { boardModel, type TaskItem, type ViewState } from './viewstate';
import './pm-board.css';

type Go = (p: string) => void;

/** One task as a card: title (two lines at most), state, 等待回答, project, agent, priority. The card is the keyboard target
 *  (Tab reaches every card, Enter opens the task, Space previews it); the link and 預覽 inside are for the mouse. */
export function BoardCard({ task: t, go, onPeek }: { task: TaskItem; go: Go; onPeek: (taskId: string) => void }) {
  const to = `/tasks/${t.id}`;
  const onClick = (e: MouseEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('button')) return; // 預覽 has its own handler
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // new tab / new window on the title stay the browser's
    e.preventDefault();
    go(to);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target as HTMLElement)) return;
    if (e.key === 'Enter') { e.preventDefault(); go(to); }
    if (e.key === ' ') { e.preventDefault(); onPeek(t.id); } // not a page scroll
  };
  return (
    <article className="board-card" data-testid="board-card" data-task-id={t.id} data-state={t.state} tabIndex={0} draggable={false}
      aria-label={`${t.title}，${STATE_LABEL[t.state] ?? t.state}`} onClick={onClick} onKeyDown={onKeyDown} onDragStart={(e) => e.preventDefault()}>
      <a className="board-card-title" href={to} title={t.title} tabIndex={-1} draggable={false} data-testid="board-card-link">{t.title}</a>
      <div className="board-card-tags">
        <span className={`pill st-${t.state}`} data-testid="board-card-state">{STATE_LABEL[t.state] ?? t.state}</span>
        {t.open_question_id && <span className="pill at-needs_input" data-testid="board-card-question">等待回答</span>}
      </div>
      <div className="board-card-meta">
        <span className="board-clip" title={t.project_name} data-testid="board-card-project">{t.project_name}</span>
        {t.agent_unix_user && <span className="board-clip" title={`Agent：${t.agent_unix_user}`} data-testid="board-card-agent">{t.agent_unix_user}</span>}
      </div>
      <div className="board-card-foot">
        <span title="優先度" data-testid="board-card-priority">P{t.priority}</span>
        <button type="button" className="link board-peek" tabIndex={-1} data-testid="board-card-peek" aria-label={`預覽：${t.title}`}
          onClick={() => onPeek(t.id)}>預覽</button>
      </div>
    </article>
  );
}

/** `items` are the tasks to show, in the order of the sort. Optional: `counts` — tasks per state in the whole result, for the
 *  column numbers (else a column counts its cards); `view` — the page's conditions, kept in the links to the list;
 *  `alertOpen` — whether the warning row starts expanded. */
export function Board({ items, go, onPeek, counts, view, alertOpen = false }: { items: TaskItem[]; go: Go; onPeek: (taskId: string) => void;
  counts?: Record<string, number>; view?: ViewState; alertOpen?: boolean }) {
  const [open, setOpen] = useState(alertOpen);
  const { columns, alert } = boardModel(items, counts, view);
  const toList = (href: string) => (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    go(href);
  };
  return (
    <div className="board" data-testid="board">
      {alert.count > 0 && (
        <div className="board-alert" data-testid="board-alert" data-count={alert.count} data-open={open}>
          <button type="button" className="board-alert-btn" data-testid="board-alert-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span aria-hidden="true">{open ? '▾' : '▸'}</span>
            <strong data-testid="board-alert-text">{alert.count} 個任務需要處理</strong>
            <span className="board-alert-hint">{open ? '收合' : '展開查看'}</span>
          </button>
          {open && (
            <div className="board-alert-cards" data-testid="board-alert-cards">
              {alert.cards.map((t) => <BoardCard key={t.id} task={t} go={go} onPeek={onPeek} />)}
              {alert.rest > 0 && (
                <a className="board-more" href={alert.restHref} draggable={false} data-testid="board-alert-more" onClick={toList(alert.restHref)}>還有 {alert.rest} 個</a>
              )}
            </div>
          )}
        </div>
      )}
      <div className="board-cols" data-testid="board-columns">
        {columns.map((c) => (
          <section key={c.key} className="board-col" data-testid="board-column" data-stage={c.key} data-count={c.count} aria-label={`${c.label}，${c.count} 個任務`}>
            <h3 className="board-col-head">
              <span data-testid="board-column-label">{c.label}</span>
              <span className="board-col-count" data-testid="board-column-count">{c.count}</span>
            </h3>
            <div className="board-cards">
              {c.cards.map((t) => <BoardCard key={t.id} task={t} go={go} onPeek={onPeek} />)}
              {c.count === 0 && <p className="board-none" data-testid="board-column-empty">沒有任務</p>}
              {c.rest > 0 && (c.key === 'done'
                ? <a className="board-more" href={c.restHref} draggable={false} data-testid="board-done-all" onClick={toList(c.restHref)}>在清單檢視看全部</a>
                : <a className="board-more" href={c.restHref} draggable={false} data-testid="board-more" onClick={toList(c.restHref)}>還有 {c.rest} 個</a>)}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
