/**
 * Official VibeMail SDK for TypeScript, Node and Bun.
 *
 * The surface here is limited to endpoints the API actually serves. Webhooks
 * and analytics are still absent rather than broken, and will return when the
 * endpoints do.
 */

export const VERSION = "1.2.0";

function qs(opts: Record<string, unknown>): string {
  const parts = Object.entries(opts)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

const DEFAULT_BASE_URL = "https://vibemail.ai";

export type SendEmailInput = {
  /**
   * Recipient address.
   *
   * One per message: the API delivers to a single recipient and derives
   * per-domain rate limiting from it. An array is accepted for ergonomics but
   * must hold exactly one address — see `batch()` to send many at once.
   */
  to: string | string[];
  /** Sender. Must be an address your account owns. Defaults to the account address. */
  from?: string;
  subject?: string;
  text?: string;
  html?: string;
  /** Name or id of a stored template. `subject`/`html`/`text` override its fields. */
  template?: string;
  /** Values substituted into the template. */
  variables?: Record<string, string>;
  tags?: string[];
  /** Open tracking for HTML sends: injects a 1x1 pixel. Defaults to on. */
  trackOpens?: boolean;
  /** Click tracking for HTML sends: rewrites links through the redirector. Defaults to on. */
  trackClicks?: boolean;
  /**
   * ISO 8601 timestamp, a Date, or a relative offset such as "in 2 hours".
   * Up to 30 days ahead. Scheduled sends can be withdrawn with `cancel()`.
   */
  scheduledAt?: string | Date;
  /**
   * A React element to render as the message body — React Email components, or
   * any React tree.
   *
   * Rendered in your process, not on our servers. Your component may close over
   * anything in your application, and shipping it elsewhere to execute would
   * mean sending us your code and your data; what leaves here is plain HTML you
   * can inspect.
   *
   * Requires `@react-email/render`, imported only when this field is used so the
   * SDK stays dependency-free for everyone sending plain HTML. A plain-text
   * alternative is generated unless you pass `text` — HTML with no text part
   * measurably hurts deliverability.
   */
  react?: unknown;
  /**
   * Idempotency key. A retry carrying the same key returns the original result
   * instead of sending a second copy, which matters because a client that times
   * out cannot otherwise tell whether the message went out.
   */
  idempotencyKey?: string;
};

export type SendEmailResult = {
  id: string;
  status: "queued" | "sent" | "scheduled" | "delayed" | string;
  scheduled_at?: string;
};

export type BatchResult = {
  data: Array<SendEmailResult | { error: string; status: string }>;
};

export type Template = {
  id: number;
  name: string;
  subject: string;
  html_body?: string;
  text_body?: string;
};

/** A page of results. `total` counts everything matching, not just this page. */
export type Page<T> = {
  object: "list";
  total: number;
  limit: number;
  offset: number;
  data: T[];
};

export type ListOptions = {
  /** Defaults to 50, capped at 100. */
  limit?: number;
  offset?: number;
};

export type DnsRecord = {
  type: string;
  /** The record name to create, fully qualified. */
  host: string;
  value: string;
  priority?: number;
};

/** Keyed by purpose: `verification`, `mx`, `spf`, `dmarc`. */
export type DnsRecords = Record<string, DnsRecord>;

export type Domain = {
  object: "domain";
  id: number;
  domain: string;
  is_verified: boolean;
  verification_token?: string;
  created_at?: string;
  /** Present on `get` and `create`: what to publish to verify the domain. */
  dns_records?: DnsRecords;
};

export type Contact = {
  object: "contact";
  id: number;
  email: string;
  name?: string | null;
  notes?: string | null;
  created_at?: string;
};

export type Suppression = {
  object: "suppression";
  email: string;
  reason?: string | null;
  created_at?: string;
};

export type Deleted<K extends string> = { object: K; deleted: true } & Record<string, unknown>;

export type VibeMailOptions = {
  apiKey: string;
  /** Defaults to https://vibemail.ai */
  baseUrl?: string;
  /** Per-request timeout in milliseconds. Defaults to 30000. */
  timeout?: number;
  /**
   * Retries for transient failures — 429 and 5xx only, never for a request the
   * server rejected on its merits. Defaults to 2.
   */
  maxRetries?: number;
  fetch?: typeof fetch;
};

/** An error response from the API. */
export class VibeMailError extends Error {
  readonly status: number;
  readonly body: string;
  /** Parsed `error` field when the body was JSON. */
  readonly detail?: string;
  /** For 429s, seconds the server asked us to wait. */
  readonly retryAfter?: number;

  constructor(status: number, body: string, retryAfter?: number) {
    let detail: string | undefined;
    try {
      detail = JSON.parse(body)?.error;
    } catch {
      detail = undefined;
    }
    super(`VibeMail API ${status}: ${detail ?? body.slice(0, 200)}`);
    this.name = "VibeMailError";
    this.status = status;
    this.body = body;
    this.detail = detail;
    this.retryAfter = retryAfter;
  }

  /** True when retrying the same request could plausibly succeed. */
  get isRetryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

/** Raised when a request exceeds the configured timeout. */
export class VibeMailTimeoutError extends Error {
  constructor(ms: number) {
    super(`VibeMail request timed out after ${ms}ms`);
    this.name = "VibeMailTimeoutError";
  }
}

function oneRecipient(to: string | string[]): string {
  if (typeof to === "string") return to;
  if (to.length === 1) return to[0]!;
  throw new TypeError(
    to.length === 0
      ? "`to` must contain a recipient address."
      : `\`to\` takes a single address, got ${to.length}. Use batch() to send to several recipients — ` +
        "sending one message addressed to many would disclose the list to all of them.",
  );
}

function serializeScheduledAt(value: string | Date | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * Render a React element to HTML and a plain-text alternative.
 *
 * `@react-email/render` resolves at call time rather than at import, so the SDK
 * carries no hard dependency on React for the majority who never use this path.
 */
async function renderReact(node: unknown): Promise<{ html: string; text: string }> {
  let render: (n: unknown, o?: unknown) => Promise<string> | string;
  try {
    // Indirected through a variable so bundlers do not try to resolve an
    // optional peer dependency that is usually absent.
    const specifier = "@react-email/render";
    ({ render } = (await import(/* @vite-ignore */ specifier)) as {
      render: (n: unknown, o?: unknown) => Promise<string> | string;
    });
  } catch {
    throw new Error(
      "Sending `react` requires @react-email/render. Install it with: npm i @react-email/render react",
    );
  }
  const html = await render(node);
  let text = "";
  try {
    // A separate pass rather than a strip of the HTML: it keeps link targets
    // and list structure, which a regex over markup cannot.
    text = await render(node, { plainText: true });
  } catch {
    text = "";
  }
  return { html, text };
}

/**
 * The wire payload.
 *
 * An explicitly passed `html` or `text` always beats the rendered React output:
 * someone supplying both has a reason, and overwriting it would be surprising.
 */
async function payloadFrom(input: SendEmailInput): Promise<Record<string, unknown>> {
  let { html, text } = input;
  if (input.react) {
    const rendered = await renderReact(input.react);
    html = html ?? rendered.html;
    text = text ?? (rendered.text || undefined);
  }
  return {
    to: oneRecipient(input.to),
    from: input.from,
    subject: input.subject,
    text,
    html,
    template: input.template,
    variables: input.variables,
    tags: input.tags,
    track_opens: input.trackOpens,
    track_clicks: input.trackClicks,
    scheduled_at: serializeScheduledAt(input.scheduledAt),
  };
}

/** Drop undefined keys so the request body carries only what the caller set. */
function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class VibeMail {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeout: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(optsOrKey: VibeMailOptions | string, extra: Omit<VibeMailOptions, "apiKey"> = {}) {
    const opts: VibeMailOptions =
      typeof optsOrKey === "string" ? { apiKey: optsOrKey, ...extra } : optsOrKey;
    if (!opts?.apiKey) {
      throw new Error(
        "apiKey is required. Pass it directly, new VibeMail(process.env.VIBEMAIL_API_KEY), "
        + "or as an option, new VibeMail({ apiKey }).",
      );
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeout = opts.timeout ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 2;
    // Bound rather than wrapped: an unbound `fetch` throws "Illegal invocation"
    // in browsers, and a wrapper would drop properties hung off the function
    // (Bun puts `preconnect` there).
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    let lastError: VibeMailError | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      // A fresh signal per attempt — an aborted controller stays aborted.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeout);
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: "application/json",
            "User-Agent": `vibemail-node/${VERSION}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            ...extraHeaders,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if ((err as Error)?.name === "AbortError") throw new VibeMailTimeoutError(this.timeout);
        throw err;
      } finally {
        clearTimeout(timer);
      }

      const text = await res.text();
      if (res.ok) return text ? (JSON.parse(text) as T) : ({} as T);

      const retryAfterHeader = res.headers?.get?.("Retry-After");
      const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : undefined;
      lastError = new VibeMailError(res.status, text, Number.isFinite(retryAfter) ? retryAfter : undefined);

      if (!lastError.isRetryable || attempt === this.maxRetries) throw lastError;

      // Honour Retry-After when the server sets it; otherwise back off
      // exponentially. Capped so a long server-side hint cannot hang a caller
      // for minutes without them choosing that.
      const waitMs = lastError.retryAfter !== undefined
        ? Math.min(lastError.retryAfter * 1000, 30_000)
        : Math.min(500 * 2 ** attempt, 8_000);
      await sleep(waitMs);
    }

    throw lastError;
  }

  emails = {
    /** Send a message. Returns as soon as it is accepted, not once delivered. */
    send: async (input: SendEmailInput): Promise<SendEmailResult> =>
      this.request<SendEmailResult>(
        "POST",
        "/v1/emails",
        compact(await payloadFrom(input)),
        input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : undefined,
      ),

    /**
     * Send several messages in one request. Each is addressed to its own
     * recipient; results come back in the order given, with per-message errors
     * rather than one failure sinking the batch.
     */
    batch: async (
      emails: SendEmailInput[],
      opts?: { idempotencyKey?: string },
    ): Promise<BatchResult> =>
      this.request<BatchResult>(
        "POST",
        "/v1/emails/batch",
        { emails: await Promise.all(emails.map(async (e) => compact(await payloadFrom(e)))) },
        opts?.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : undefined,
      ),

    /** Look up a send by the id returned from `send()`. */
    get: (id: string): Promise<SendEmailResult> =>
      this.request<SendEmailResult>("GET", `/v1/emails/${encodeURIComponent(id)}`),

    /**
     * Withdraw a scheduled send. Only possible while it is still scheduled —
     * once the dispatcher has claimed it the message is on its way out.
     */
    cancel: (id: string): Promise<{ id: string; status: string }> =>
      this.request<{ id: string; status: string }>(
        "POST",
        `/v1/emails/${encodeURIComponent(id)}/cancel`,
      ),
  };

  templates = {
    list: (): Promise<Template[]> => this.request<Template[]>("GET", "/v1/templates"),
  };

  domains = {
    /** Every domain on the account, newest first. */
    list: (opts: ListOptions = {}): Promise<Page<Domain>> =>
      this.request<Page<Domain>>("GET", `/v1/domains${qs(opts)}`),

    /** One domain, including the DNS records that verify it. */
    get: (id: string | number): Promise<Domain> =>
      this.request<Domain>("GET", `/v1/domains/${encodeURIComponent(String(id))}`),

    /**
     * Add a domain. The response carries the DNS records to publish; the domain
     * stays unverified until they resolve.
     */
    create: (domain: string): Promise<Domain> =>
      this.request<Domain>("POST", "/v1/domains", { domain }),

    /** Remove a domain. Mail already sent from it is unaffected. */
    delete: (id: string | number): Promise<Deleted<"domain">> =>
      this.request<Deleted<"domain">>("DELETE", `/v1/domains/${encodeURIComponent(String(id))}`),
  };

  contacts = {
    /** Pass `search` to match against address or name. */
    list: (opts: ListOptions & { search?: string } = {}): Promise<Page<Contact>> =>
      this.request<Page<Contact>>("GET", `/v1/contacts${qs(opts)}`),

    create: (contact: { email: string; name?: string; notes?: string }): Promise<Contact> =>
      this.request<Contact>("POST", "/v1/contacts", compact(contact as Record<string, unknown>)),

    delete: (id: string | number): Promise<Deleted<"contact">> =>
      this.request<Deleted<"contact">>("DELETE", `/v1/contacts/${encodeURIComponent(String(id))}`),
  };

  suppressions = {
    /**
     * Addresses that will not be sent to: hard bounces, complaints and manual
     * blocks. Sending to one of these is dropped rather than attempted.
     */
    list: (opts: ListOptions = {}): Promise<Page<Suppression>> =>
      this.request<Page<Suppression>>("GET", `/v1/suppressions${qs(opts)}`),
  };

  /** Shorthand for `emails.send`. */
  send(input: SendEmailInput): Promise<SendEmailResult> {
    return this.emails.send(input);
  }
}

export default VibeMail;
