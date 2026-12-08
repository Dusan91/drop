const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const maxDepth = 16;

export function parseStrictJson(bytes: Uint8Array): unknown {
  const text = decoder.decode(bytes);
  const containers: (Set<string> | null)[] = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"([ \t\r\n]*:)?|[[\]{}]/g;
  for (const [token, colon] of text.matchAll(tokens)) {
    if (token === "{" || token === "[") {
      if (containers.length >= maxDepth) throw new SyntaxError("JSON nesting limit exceeded.");
      containers.push(token === "{" ? new Set() : null);
    } else if (token === "}" || token === "]") {
      containers.pop();
    } else if (colon) {
      const keys = containers.at(-1);
      const key = JSON.parse(token.slice(0, -colon.length)) as string;
      if (keys?.has(key)) throw new SyntaxError("Duplicate JSON key.");
      keys?.add(key);
    }
  }
  return JSON.parse(text);
}
