/**
 * Workers-compatible stand-in for the Fastify subset used by @proofmeter/tenant, @proofmeter/provider-api and
 * @proofmeter/ops-indexer. Fastify's router (find-my-way) compiles matchers with `new Function`, which the
 * Workers runtime forbids; this keeps the same programming model without code generation.
 *
 * Supported: get/post (+ automatic HEAD for GET) with ":param" and trailing "*" routes; global hooks onRequest
 * and onClose; route options onRequest / preHandler / onResponse / onRequestAbort; setErrorHandler; decorate;
 * reply.code/status/header/send; req.ip with Fastify's trustProxy rules (list of addresses/CIDRs, walking
 * X-Forwarded-For from the right); JSON bodies with bodyLimit (413) and invalid JSON (400); inject(); ready();
 * close(); listen() (Node only, for tests).
 */

type Hook = (req: Req, reply: Reply) => unknown;
type Handler = (req: Req, reply: Reply) => unknown;
type ErrorHandler = (err: unknown, req: Req, reply: Reply) => unknown;

interface RouteOpts {
  onRequest?: Hook | Hook[];
  preHandler?: Hook | Hook[];
  onResponse?: Hook | Hook[];
  onRequestAbort?: Hook | Hook[];
}
interface Route {
  method: string;
  path: string;
  parts: string[];
  opts: RouteOpts;
  handler: Handler;
}

export interface FastifyOptions {
  logger?: boolean;
  bodyLimit?: number;
  trustProxy?: string[] | false | boolean;
}

export class FastifyError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export interface Req {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  ip: string;
  socket: { remoteAddress: string };
  [k: string]: unknown;
}

export class Reply {
  statusCode = 200;
  sent = false;
  payload: unknown = undefined;
  private readonly hdrs: Record<string, string> = {};
  code(n: number): this {
    this.statusCode = n;
    return this;
  }
  status(n: number): this {
    return this.code(n);
  }
  header(k: string, v: string | number): this {
    this.hdrs[k.toLowerCase()] = String(v);
    return this;
  }
  headers(h: Record<string, string>): this {
    for (const [k, v] of Object.entries(h)) this.header(k, v);
    return this;
  }
  getHeader(k: string): string | undefined {
    return this.hdrs[k.toLowerCase()];
  }
  type(t: string): this {
    return this.header("content-type", t);
  }
  send(p?: unknown): this {
    this.payload = p;
    this.sent = true;
    return this;
  }
  /** Serialised body and final headers. */
  serialise(): { body: string; headers: Record<string, string> } {
    const h = { ...this.hdrs };
    let body = "";
    const p = this.payload;
    if (p === undefined || p === null) body = "";
    else if (typeof p === "string") {
      body = p;
      h["content-type"] ??= "text/plain; charset=utf-8";
    } else if (p instanceof Uint8Array) {
      body = new TextDecoder().decode(p);
      h["content-type"] ??= "application/octet-stream";
    } else {
      body = JSON.stringify(p);
      h["content-type"] ??= "application/json; charset=utf-8";
    }
    h["content-length"] = String(new TextEncoder().encode(body).length);
    return { body, headers: h };
  }
}

const arr = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

function ipv4ToInt(ip: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return undefined;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return undefined;
  return (
    (((p[0] as number) << 24) | ((p[1] as number) << 16) | ((p[2] as number) << 8) | (p[3] as number)) >>> 0
  );
}
function normaliseIp(ip: string): string {
  return ip.startsWith("::ffff:") && ipv4ToInt(ip.slice(7)) !== undefined ? ip.slice(7) : ip;
}
function trusted(list: string[], ip: string): boolean {
  const a = normaliseIp(ip);
  for (const entry of list) {
    const [net, bits] = entry.split("/");
    if (bits === undefined) {
      if (normaliseIp(net as string) === a) return true;
      continue;
    }
    const n = ipv4ToInt(normaliseIp(net as string));
    const x = ipv4ToInt(a);
    if (n === undefined || x === undefined) continue;
    const b = Number(bits);
    const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
    if ((n & mask) === (x & mask)) return true;
  }
  return false;
}

export interface InjectOptions {
  method?: string;
  url: string;
  headers?: Record<string, string | undefined>;
  payload?: unknown;
  remoteAddress?: string;
  query?: Record<string, string>;
}
export interface InjectResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  payload: string;
  rawPayload: Uint8Array;
  json(): any;
}

export class FastifyShim {
  private readonly routes: Route[] = [];
  private readonly onRequestHooks: Hook[] = [];
  private readonly onCloseHooks: Array<() => unknown> = [];
  private errorHandler?: ErrorHandler;
  private closed = false;
  server?: any;
  readonly log: {
    info: (...a: unknown[]) => void;
    warn: (...a: unknown[]) => void;
    error: (...a: unknown[]) => void;
    debug: (...a: unknown[]) => void;
  };
  [k: string]: unknown;

  /** Fastify's default when no bodyLimit is configured: 1 MiB. */
  get bodyLimit(): number {
    return this.o.bodyLimit ?? 1024 * 1024;
  }

  constructor(private readonly o: FastifyOptions = {}) {
    const on = !!o.logger;
    const w =
      (lvl: "info" | "warn" | "error" | "debug") =>
      (...a: unknown[]) => {
        if (on) console[lvl === "debug" ? "log" : lvl](...a);
      };
    this.log = { info: w("info"), warn: w("warn"), error: w("error"), debug: w("debug") };
  }

  private add(method: string, path: string, a: RouteOpts | Handler, b?: Handler) {
    const opts = typeof a === "function" ? {} : a;
    const handler = (typeof a === "function" ? a : b) as Handler;
    this.routes.push({ method, path, parts: path.split("/"), opts, handler });
    return this;
  }
  get(path: string, a: RouteOpts | Handler, b?: Handler) {
    return this.add("GET", path, a, b);
  }
  post(path: string, a: RouteOpts | Handler, b?: Handler) {
    return this.add("POST", path, a, b);
  }
  addHook(name: string, fn: Hook | (() => unknown)) {
    if (name === "onRequest") this.onRequestHooks.push(fn as Hook);
    else if (name === "onClose") this.onCloseHooks.push(fn as () => unknown);
    else throw new Error(`fastify shim: unsupported global hook ${name}`);
    return this;
  }
  setErrorHandler(fn: ErrorHandler) {
    this.errorHandler = fn;
    return this;
  }
  decorate(name: string, v: unknown) {
    this[name] = v;
    return this;
  }
  async ready() {
    return this;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const h of this.onCloseHooks) await h();
    const s = this.server;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  private match(method: string, path: string): { route: Route; params: Record<string, string> } | undefined {
    const segs = path.split("/");
    const want = method === "HEAD" ? "GET" : method;
    for (const r of this.routes) {
      if (r.method !== want) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < r.parts.length; i++) {
        const p = r.parts[i] as string;
        if (p === "*") {
          params["*"] = segs.slice(i).join("/");
          break;
        }
        const s = segs[i];
        if (s === undefined) {
          ok = false;
          break;
        }
        if (p.startsWith(":")) {
          if (s === "") {
            ok = false;
            break;
          }
          params[p.slice(1)] = decodeURIComponent(s);
        } else if (p !== s) {
          ok = false;
          break;
        }
        if (i === r.parts.length - 1 && segs.length !== r.parts.length) ok = false;
      }
      if (ok) return { route: r, params };
    }
    return undefined;
  }

  private clientIp(remote: string, xff: string | undefined): string {
    const t = this.o.trustProxy;
    if (!t) return remote;
    const chain = [
      remote,
      ...(xff
        ? xff
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .reverse()
        : []),
    ];
    if (t === true) return chain[chain.length - 1] as string;
    let i = 0;
    while (i < chain.length - 1 && trusted(t, chain[i] as string)) i++;
    return chain[i] as string;
  }

  private async handleError(err: unknown, req: Req, reply: Reply) {
    if (this.errorHandler) {
      try {
        const r = await this.errorHandler(err, req, reply);
        if (!reply.sent && r !== undefined && r !== reply) reply.send(r);
        if (reply.sent) return;
      } catch (e) {
        err = e;
      }
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    reply.code(status >= 400 ? status : 500).send({
      statusCode: status,
      code: (err as { code?: string }).code,
      error: status === 404 ? "Not Found" : status < 500 ? "Bad Request" : "Internal Server Error",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  /** Core request pipeline (used by inject and by the Worker / Durable Object adapter). */
  async dispatch(o: {
    method: string;
    url: string;
    headers: Record<string, string | undefined>;
    rawBody: string | undefined;
    remoteAddress: string;
    /** The host stopped reading the body because it exceeded bodyLimit (never buffered in full). */
    bodyTooLarge?: boolean;
  }): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
    const u = new URL(o.url, "http://localhost");
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(o.headers)) if (v !== undefined) headers[k.toLowerCase()] = String(v);
    const req: Req = {
      method: o.method.toUpperCase(),
      url: u.pathname + u.search,
      headers,
      params: {},
      query: Object.fromEntries(u.searchParams),
      body: undefined,
      ip: this.clientIp(o.remoteAddress, headers["x-forwarded-for"]),
      socket: { remoteAddress: o.remoteAddress },
    };
    const reply = new Reply();
    const m = this.match(req.method, u.pathname);
    let routeHooks: RouteOpts = {};
    try {
      for (const h of this.onRequestHooks) {
        await h(req, reply);
        if (reply.sent) return this.finish(req, reply, routeHooks);
      }
      if (!m) {
        reply.code(404).send({
          message: `Route ${req.method}:${u.pathname} not found`,
          error: "Not Found",
          statusCode: 404,
        });
        return this.finish(req, reply, routeHooks);
      }
      routeHooks = m.route.opts;
      req.params = m.params;
      for (const h of arr(m.route.opts.onRequest)) {
        await h(req, reply);
        if (reply.sent) return this.finish(req, reply, routeHooks);
      }
      // body (after onRequest, like Fastify)
      if (o.bodyTooLarge && req.method !== "GET" && req.method !== "HEAD")
        throw new FastifyError("Request body is too large", 413, "FST_ERR_CTP_BODY_TOO_LARGE");
      if (o.rawBody !== undefined && o.rawBody !== "" && req.method !== "GET" && req.method !== "HEAD") {
        const limit = this.bodyLimit;
        if (new TextEncoder().encode(o.rawBody).length > limit)
          throw new FastifyError("Request body is too large", 413, "FST_ERR_CTP_BODY_TOO_LARGE");
        const ct = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
        if (ct === "application/json") {
          try {
            req.body = JSON.parse(o.rawBody);
          } catch {
            throw new FastifyError("Body is not valid JSON", 400, "FST_ERR_CTP_INVALID_JSON_BODY");
          }
        } else if (ct === "text/plain" || ct === "") req.body = o.rawBody;
        else throw new FastifyError(`Unsupported Media Type: ${ct}`, 415, "FST_ERR_CTP_INVALID_MEDIA_TYPE");
      } else if (
        req.method === "POST" &&
        (headers["content-type"] ?? "").startsWith("application/json") &&
        o.rawBody === ""
      )
        throw new FastifyError(
          "Body cannot be empty when content-type is set to 'application/json'",
          400,
          "FST_ERR_CTP_EMPTY_JSON_BODY",
        );
      for (const h of arr(m.route.opts.preHandler)) {
        await h(req, reply);
        if (reply.sent) return this.finish(req, reply, routeHooks);
      }
      const r = await m.route.handler(req, reply);
      if (!reply.sent && r !== reply) reply.send(r);
    } catch (e) {
      await this.handleError(e, req, reply);
    }
    return this.finish(req, reply, routeHooks);
  }

  private async finish(req: Req, reply: Reply, opts: RouteOpts) {
    const { body, headers } = reply.serialise();
    for (const h of arr(opts.onResponse)) {
      try {
        await h(req, reply);
      } catch (e) {
        this.log.error(e);
      }
    }
    return { statusCode: reply.statusCode, headers, body: req.method === "HEAD" ? "" : body };
  }

  async inject(o: InjectOptions | string): Promise<InjectResponse> {
    const opts: InjectOptions = typeof o === "string" ? { url: o } : o;
    let url = opts.url;
    if (opts.query) url += (url.includes("?") ? "&" : "?") + new URLSearchParams(opts.query).toString();
    const headers: Record<string, string | undefined> = { ...(opts.headers ?? {}) };
    let rawBody: string | undefined;
    if (opts.payload !== undefined) {
      if (typeof opts.payload === "string") rawBody = opts.payload;
      else {
        rawBody = JSON.stringify(opts.payload);
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type"))
          headers["content-type"] = "application/json";
      }
    }
    const r = await this.dispatch({
      method: opts.method ?? "GET",
      url,
      headers,
      rawBody,
      remoteAddress: opts.remoteAddress ?? "127.0.0.1",
    });
    return {
      statusCode: r.statusCode,
      headers: r.headers,
      body: r.body,
      payload: r.body,
      rawPayload: new TextEncoder().encode(r.body),
      json: () => JSON.parse(r.body),
    };
  }

  /** Node only (tests and local runs): a real HTTP listener in front of dispatch(). */
  async listen(o: { port?: number; host?: string } = {}): Promise<string> {
    const http = (process as unknown as { getBuiltinModule(m: string): any }).getBuiltinModule("node:http");
    const server = http.createServer((req: any, res: any) => {
      const chunks: Uint8Array[] = [];
      req.on("data", (c: Uint8Array) => chunks.push(c));
      req.on("end", async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const r = await this.dispatch({
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawBody: raw === "" ? undefined : raw,
          remoteAddress: req.socket.remoteAddress ?? "",
        });
        res.writeHead(r.statusCode, r.headers);
        res.end(r.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(o.port ?? 0, o.host ?? "127.0.0.1", resolve));
    this.server = server;
    const a = server.address();
    return `http://${a.address}:${a.port}`;
  }
}

export type FastifyInstance = FastifyShim;
export type FastifyRequest = Req;
export type FastifyReply = Reply;

export default function Fastify(o?: FastifyOptions): FastifyShim {
  return new FastifyShim(o);
}
