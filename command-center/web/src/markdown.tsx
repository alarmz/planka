// Inert Markdown (ADR-0012 §8): a tiny subset rendered as React text nodes only. Raw HTML stays text, links are kept
// only for http(s) and same-origin paths, images in Markdown are never fetched (attachments render separately).
import type { ReactNode } from 'react';

const SAFE_HREF = /^(https?:\/\/|\/(?!\/))/i;

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*([^*]+)\*\*|`([^`]+)`|!?\[([^\]]*)\]\(([^)\s]*)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${i++}`;
    if (m[2] !== undefined) out.push(<strong key={k}>{m[2]}</strong>);
    else if (m[3] !== undefined) out.push(<code key={k}>{m[3]}</code>);
    else if (m[0].startsWith('!')) out.push(<span key={k} className="muted">［圖：{m[4]}］</span>);
    else if (SAFE_HREF.test(m[5] ?? '')) out.push(<a key={k} href={m[5]} rel="noopener noreferrer nofollow" target="_blank">{m[4]}</a>);
    else out.push(<span key={k}>{m[0]}</span>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const blocks = text.replace(/\r\n/g, '\n').split(/\n{2,}/);
  return (
    <div className="md">
      {blocks.map((b, bi) => {
        const lines = b.split('\n');
        if (lines.every((l) => /^\s*[-*] /.test(l))) {
          return <ul key={bi}>{lines.map((l, li) => <li key={li}>{inline(l.replace(/^\s*[-*] /, ''), `${bi}-${li}`)}</li>)}</ul>;
        }
        const h = /^(#{1,3}) (.*)$/.exec(lines[0]);
        if (h && lines.length === 1) {
          const body = inline(h[2], `${bi}`);
          return h[1].length === 1 ? <h4 key={bi}>{body}</h4> : <h5 key={bi}>{body}</h5>;
        }
        return <p key={bi}>{lines.flatMap((l, li) => (li ? [<br key={`br${li}`} />, ...inline(l, `${bi}-${li}`)] : inline(l, `${bi}-${li}`)))}</p>;
      })}
    </div>
  );
}
