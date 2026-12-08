import type { ReactNode } from "react";

const inlineTokens = /(`{1,2})([^`\n]+)\1|(!?)\[([^\[\]\n]*)\]\(<?([^\s<>()]+)>?\)|<(https?:\/\/[^\s<>]+)>|<[^<>\n]+>|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|https?:\/\/[^\s<>"'`]+/gi;

function safeHref(value: string) {
  if (!/^https?:\/\//i.test(value)) return;
  try {
    return new URL(value).href;
  } catch {
    return;
  }
}

function inline(text: string) {
  const result: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(inlineTokens)) {
    const { index } = match;
    const [token, , code, image, label, destination, autolink, strong, emphasis] = match;
    result.push(text.slice(end, index));
    end = index + token.length;
    if (code !== undefined) {
      result.push(<code key={index}>{code}</code>);
    } else if (strong !== undefined) {
      result.push(<strong key={index}>{strong}</strong>);
    } else if (emphasis !== undefined) {
      result.push(<em key={index}>{emphasis}</em>);
    } else if (image || (token.startsWith("<") && !autolink)) {
      // Raw HTML and image references stay literal, and never load external content.
      result.push(token);
    } else {
      let bareEnd = token.length;
      if (destination === undefined && autolink === undefined) {
        while (bareEnd && ".,;:!?)]}".includes(token[bareEnd - 1])) bareEnd--;
      }
      const url = destination ?? autolink ?? token.slice(0, bareEnd);
      const href = safeHref(url);
      result.push(href ?
        <a key={index} href={href} target="_blank" rel="noopener noreferrer">{label ?? url}</a> : token);
      if (href && bareEnd < token.length) result.push(token.slice(bareEnd));
    }
  }
  result.push(text.slice(end));
  return result;
}

const codeTokens = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\b(\d+(?:\.\d+)?)\b|\b([a-zA-Z_$][\w$]*)\b/g;
const keywords = new Set((
  "as async await break case catch class const continue def do else elif enum except export extends false finally fn for " +
  "from function if import in int interface let match new nil none null of package pass print private public raise " +
  "return self static string struct super switch this throw true try type use var void while with yield " +
  "select insert update delete create table where join group by order limit into values and or not"
).split(" "));

function highlight(code: string, language: string) {
  if (code.length > 20_000 || /^(?:text|txt|plain|plaintext)$/i.test(language)) return code;
  const result: ReactNode[] = [];
  let end = 0;
  for (const match of code.matchAll(codeTokens)) {
    const [token, comment, string, number, word] = match;
    const kind = comment ? "comment" : string ? "string" : number ? "number" :
      word && keywords.has(word.toLowerCase()) ? "keyword" : null;
    if (!kind) continue;
    result.push(code.slice(end, match.index), <span className={`code-${kind}`} key={match.index}>{token}</span>);
    end = match.index + token.length;
    if (result.length >= 2_000) break;
  }
  result.push(code.slice(end));
  return result;
}

const fenceStart = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/;
const fenceEnd = /^ {0,3}(`{3,}|~{3,})\s*$/;
const headingStart = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const listStart = /^ {0,3}([-+*]|\d{1,9}[.)])[ \t]+(.+)$/;
const quoteStart = /^ {0,3}> ?(.*)$/;
const headings = ["h2", "h3", "h4", "h5", "h6", "h6"] as const;

export function DropMarkdown({ text }: { text: string }) {
  const lines = text.split(/\r\n?|\n/);
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const key = i;
    const line = lines[i++];
    if (!line.trim()) continue;

    const fence = fenceStart.exec(line);
    const heading = headingStart.exec(line);
    const list = listStart.exec(line);
    const quote = quoteStart.exec(line);
    if (fence) {
      const [, marker, language] = fence;
      const start = i;
      while (i < lines.length) {
        const closing = fenceEnd.exec(lines[i])?.[1];
        if (closing?.[0] === marker[0] && closing.length >= marker.length) break;
        i++;
      }
      const code = lines.slice(start, i).join("\n");
      if (i < lines.length) i++;
      blocks.push(<pre key={key} aria-label={language ? `${language} code` : "Code"}><code>{highlight(code, language)}</code></pre>);
    } else if (heading) {
      const Heading = headings[heading[1].length - 1];
      blocks.push(<Heading key={key}>{inline(heading[2])}</Heading>);
    } else if (list) {
      const ordered = /^\d/.test(list[1]);
      const items = [<li key={key}>{inline(list[2])}</li>];
      while (i < lines.length) {
        const next = listStart.exec(lines[i]);
        if (!next || /^\d/.test(next[1]) !== ordered) break;
        items.push(<li key={i++}>{inline(next[2])}</li>);
      }
      blocks.push(ordered ? <ol key={key} start={parseInt(list[1], 10)}>{items}</ol> : <ul key={key}>{items}</ul>);
    } else if (quote) {
      const quoted = [quote[1]];
      while (i < lines.length) {
        const next = quoteStart.exec(lines[i]);
        if (!next) break;
        quoted.push(next[1]);
        i++;
      }
      blocks.push(<blockquote key={key}>{inline(quoted.join("\n"))}</blockquote>);
    } else {
      while (i < lines.length && lines[i].trim() &&
        !fenceStart.test(lines[i]) && !headingStart.test(lines[i]) && !listStart.test(lines[i]) && !quoteStart.test(lines[i])) i++;
      blocks.push(<p key={key}>{inline(lines.slice(key, i).join("\n"))}</p>);
    }
  }
  return <div className="drop-markdown">{blocks}</div>;
}
