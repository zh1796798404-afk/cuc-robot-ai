import React from 'react';
import { openExternalLinkSafe, stripThinkingBlocks } from './types';

interface MarkdownPreviewProps {
  markdown: string;
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(!\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('![')) {
      const imgM = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(token);
      if (imgM && /^https?:\/\//i.test(imgM[2])) {
        nodes.push(
          <img
            key={`${keyPrefix}-img-${idx}`}
            src={imgM[2]}
            alt={imgM[1] || '配图'}
            className="my-2 max-h-[320px] max-w-full rounded-[6px] border border-[rgba(28,31,35,0.08)] object-contain"
          />
        );
      }
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-[#1c1f23]">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={`${keyPrefix}-c-${idx}`}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('[')) {
      const m = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(token);
      if (m) {
        nodes.push(
          <a
            key={`${keyPrefix}-a-${idx}`}
            href={m[2]}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => openExternalLinkSafe(e, m[2])}
          >
            {m[1]}
          </a>
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = pattern.lastIndex;
    idx += 1;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export const MarkdownPreview: React.FC<MarkdownPreviewProps> = ({ markdown }) => {
  const lines = stripThinkingBlocks(markdown).replace(/\r\n/g, '\n').split('\n');
  const elements: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      elements.push(
        <pre key={`code-${i}`}>
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    if (trimmed.startsWith('### ')) {
      elements.push(<h3 key={`h3-${i}`}>{renderInline(trimmed.slice(4), `h3-${i}`)}</h3>);
      i += 1;
      continue;
    }
    if (trimmed.startsWith('## ')) {
      elements.push(<h2 key={`h2-${i}`}>{renderInline(trimmed.slice(3), `h2-${i}`)}</h2>);
      i += 1;
      continue;
    }
    if (trimmed.startsWith('# ')) {
      elements.push(<h1 key={`h1-${i}`}>{renderInline(trimmed.slice(2), `h1-${i}`)}</h1>);
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      elements.push(
        <hr
          key={`hr-${i}`}
          className="my-5"
          style={{ borderColor: 'var(--semi-color-border, rgba(28, 31, 35, 0.08))' }}
        />
      );
      i += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      elements.push(
        <blockquote key={`bq-${i}`}>
          {quoteLines.map((ql, idx) => (
            <p key={idx} className="mb-1 last:mb-0">
              {renderInline(ql, `bq-${i}-${idx}`)}
            </p>
          ))}
        </blockquote>
      );
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      elements.push(
        <ul key={`ul-${i}`} className="list-disc">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ul-${i}-${idx}`)}</li>
          ))}
        </ul>
      );
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      elements.push(
        <ol key={`ol-${i}`} className="list-decimal">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ol-${i}-${idx}`)}</li>
          ))}
        </ol>
      );
      continue;
    }

    const paraLines: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,3}\s|```|>|[-*+]\s|\d+\.\s|---|\*\*\*)/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    elements.push(<p key={`p-${i}`}>{renderInline(paraLines.join(' '), `p-${i}`)}</p>);
  }

  return <div className="semi-prose selectable">{elements}</div>;
};
