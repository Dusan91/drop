import type { IncomingMessage } from "node:http";

export const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parseAuthority(value: string, defaultPort: number) {
  const match = /^([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/i.exec(value);
  if (!match || match[0] !== value) return;
  const host = match[1].toLowerCase();
  const port = match[2] ? Number(match[2]) : defaultPort;
  if (host.length > 253 || !host.split(".").every((label) => dnsLabel.test(label)) || port > 65535) return;
  return { host, port };
}

function parseOrigin(value: string) {
  const match = /^(https?):\/\/(.+)$/.exec(value);
  if (!match || match[0] !== value) return;
  const scheme = match[1];
  const defaultPort = scheme === "https" ? 443 : 80;
  const authority = parseAuthority(match[2], defaultPort);
  if (authority) return { ...authority, scheme, defaultPort };
}

function singleHeader(request: IncomingMessage, name: string): string | undefined | null {
  // Node can discard or join duplicates in `headers`. Check the raw occurrences.
  let value: string | undefined;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() === name) {
      if (value !== undefined) return null;
      value = request.rawHeaders[index + 1];
    }
  }
  return value;
}

export function createRequestGuards(externalOrigin: string, development: boolean) {
  const origin = parseOrigin(externalOrigin);
  if (development) {
    if (!origin || origin.scheme !== "http" || origin.host !== "127.0.0.1") {
      throw new Error("The development origin must be HTTP on 127.0.0.1.");
    }
  } else if (!origin || origin.scheme !== "https" || !/\.[a-z0-9-]*[a-z][a-z0-9-]*$/.test(origin.host)) {
    throw new Error("DROP_EXTERNAL_ORIGIN must be an HTTPS origin with a fully qualified DNS name.");
  }

  return {
    allowsHost(request: IncomingMessage) {
      // Only accept origin-form targets; an absolute URI carries another authority.
      if (!request.url?.startsWith("/") || request.url.startsWith("//")) return false;
      const host = singleHeader(request, "host");
      const authority = host ? parseAuthority(host, origin.defaultPort) : undefined;
      return authority?.host === origin.host && authority.port === origin.port;
    },
    allowsOrigin(request: IncomingMessage, required: boolean) {
      const header = singleHeader(request, "origin");
      if (header === undefined) return !required;
      const supplied = header ? parseOrigin(header) : undefined;
      return supplied?.scheme === origin.scheme && supplied.host === origin.host && supplied.port === origin.port;
    }
  };
}
