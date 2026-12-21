import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, post, type Question } from './api';
import { fmt } from './common';

const MAX_ANSWER_LENGTH = 2000;
const QUESTION_STATE: Record<Question['state'], string> = { open: '待回答', answered: '已回答', canceled: '已取消' };

function validationError(question: Question, selected: string[], text: string) {
  if (question.kind === 'text' && !text) return '請輸入回答。';
  if (question.kind === 'single' && selected.length !== 1) return '請選擇一個選項。';
  if (question.kind === 'multi' && (selected.length < question.min_select || selected.length > question.max_select)) {
    return question.min_select === question.max_select ? `請選擇 ${question.min_select} 個選項。`
      : `請選擇 ${question.min_select} 至 ${question.max_select} 個選項。`;
  }
  return null;
}

function answerError(error: unknown, question: Question) {
  if (!(error instanceof ApiError)) return '回答送出失敗，請再試一次。';
  if (error.status === 422) {
    return /\p{Script=Han}/u.test(error.message) ? `伺服器未接受這個回答。${error.message}`
      : '伺服器未接受這個回答，請檢查選項或回答內容。';
  }
  if (error.status === 409) {
    if ('current_version' in (error.details ?? {})) return '問題版本已更新，請確認最新內容後再送出。';
    return '這個問題已結束，請查看問答紀錄。';
  }
  if (error.status === 403) return question.requires_owner ? '只有專案擁有者可以回答這個問題。' : '你沒有此專案的回答權限。';
  if (error.status === 404) return '找不到這個問題，或你沒有此專案的權限。';
  if (error.status === 0) return '目前無法連線，請確認最新問題狀態後再試。';
  return '回答送出失敗，請再試一次。';
}

export function QuestionPanel({ question: q, reload, error, setError }: {
  question: Question; reload: () => void; error?: string; setError: (message: string | null) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [specChange, setSpecChange] = useState(false);
  const [pending, setPending] = useState(false);
  const [submittedVersion, setSubmittedVersion] = useState<number>();
  const submission = useRef<{ payload: string; key: string } | null>(null);
  const locked = !q.can_answer || pending || q.version === submittedVersion;
  const flagSpecChange = specChange && !q.spec_change_requested;

  // The request went through but its response was lost: the note is stored, so it must not stay in the field where a
  // second click would send it as the answer (R8-N1).
  useEffect(() => {
    if (q.spec_change_requested && q.spec_change_note && text.trim() === q.spec_change_note) setText('');
  }, [q.spec_change_requested, q.spec_change_note, text]);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (locked) return;
    const answerText = text.trim();
    const invalid = flagSpecChange ? null : validationError(q, selected, answerText);
    setError(invalid);
    if (invalid) return;
    setPending(true);
    try {
      const body = {
        selected: flagSpecChange ? [] : selected,
        text: answerText || null,
        spec_change: flagSpecChange,
        expected_version: q.version,
      };
      const payload = JSON.stringify(body);
      if (submission.current?.payload !== payload) {
        submission.current = { payload, key: `web-${crypto.randomUUID()}` };
      }
      await post(`/tasks/${q.task_id}/questions/${q.id}/answer`, body, submission.current.key);
      submission.current = null;
      setSubmittedVersion(q.version);
      if (flagSpecChange) setText('');
      setSpecChange(false);
      reload();
    } catch (e) {
      setError(answerError(e, q));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="card pad question-panel" data-testid="question-panel" aria-labelledby="question-title">
      <h3 className="first" id="question-title">待回答的問題</h3>
      <p className="question-content">{q.prompt}</p>
      <p className="muted small">{q.agent_unix_user} 提問於 {fmt(q.asked_at)}</p>
      {!q.can_answer && <p className="muted small">{q.requires_owner ? '只有專案擁有者可以回答。' : '只有此專案的操作員或擁有者可以回答。'}</p>}
      {q.spec_change_requested && <p>需要修改規格。請建立新的規格版本並重新核准。</p>}
      {q.spec_change_note && <p className="question-content">要修改的內容：{q.spec_change_note}</p>}
      <form onSubmit={submit}>
        <fieldset className="question-fields" disabled={locked}>
          {q.kind === 'multi' && <p className="small muted">可選 {q.min_select} 至 {q.max_select} 個選項</p>}
          {q.kind !== 'text' && q.options.map((option) => (
            <label className="question-choice" key={option.key}>
              <input data-testid="question-option" type={q.kind === 'single' ? 'radio' : 'checkbox'} name="question-option" value={option.key}
                checked={selected.includes(option.key)} onChange={(e) => {
                  const checked = e.currentTarget.checked;
                  setSelected((keys) => q.kind === 'single' ? [option.key]
                    : checked ? [...keys, option.key] : keys.filter((key) => key !== option.key));
                }} />
              <span>{option.key}．{option.label}</span>
            </label>
          ))}
          <label>{flagSpecChange ? '要修改的內容' : q.kind === 'text' ? '回答' : '補充說明（選填）'}
            <textarea data-testid="question-text" maxLength={MAX_ANSWER_LENGTH} value={text} onChange={(e) => setText(e.target.value)} rows={3} />
            <span className="muted small">剩餘 {MAX_ANSWER_LENGTH - text.length} 字</span>
          </label>
          <label className="question-choice">
            <input type="checkbox" data-testid="question-spec-change" checked={flagSpecChange}
              disabled={q.spec_change_requested} onChange={(e) => setSpecChange(e.target.checked)} />
            這個回答會改變需求
          </label>
          <button type="submit" data-testid="question-submit">{pending ? '送出中…' : '送出'}</button>
        </fieldset>
        {error && <div className="banner error" data-testid="question-error" role="alert">{error}</div>}
      </form>
    </section>
  );
}

export function QuestionHistory({ items }: { items: Question[] }) {
  return (
    <section data-testid="question-history" aria-labelledby="question-history-title">
      <h3 id="question-history-title">問答紀錄</h3>
      {items.length === 0 ? <p className="muted">尚無問答紀錄。</p> : (
        <ul className="list">
          {items.map((q) => (
            <li key={q.id} className="card pad question-content" data-testid="question-row" data-state={q.state}>
              <span className="pill">{QUESTION_STATE[q.state]}</span>
              {q.spec_change_requested && <span className="pill">需要修改規格</span>}
              <p>{q.prompt}</p>
              {q.spec_change_note && <p>要修改的內容：{q.spec_change_note}</p>}
              <p className="muted small">{q.agent_unix_user} 提問於 {fmt(q.asked_at)}</p>
              {q.answer && <>
                {q.answer.selected.length > 0 && <ul>{q.answer.selected.map((key) => (
                  <li key={key}>{key}．{q.options.find((option) => option.key === key)?.label ?? key}</li>
                ))}</ul>}
                {q.answer.text && <p>{q.answer.text}</p>}
                <p className="muted small">{q.answered_by_username ?? '—'} 回答於 {fmt(q.answered_at)}</p>
              </>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
