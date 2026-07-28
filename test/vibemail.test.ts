import { describe, expect, test } from "bun:test";
import { VibeMail, VibeMailError, VibeMailTimeoutError, VERSION } from "../src/index.ts";

type Call = { url: string; method: string; headers: Record<string, string>; body: any };

/**
 * A fetch stand-in that records calls and replays queued responses. Testing
 * against this rather than the live API keeps the suite runnable in CI without
 * credentials, and lets us assert the exact bytes we put on the wire.
 */
function mockFetch(responses: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const queue = [...responses];
  const impl = (async (url: any, init: any = {}) => {
    calls.push({
      url: String(url),
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const next = queue.shift() ?? { status: 200, body: {} };
    const payload = next.body === undefined ? "" : JSON.stringify(next.body);
    return new Response(payload, {
      status: next.status ?? 200,
      headers: { "Content-Type": "application/json", ...(next.headers ?? {}) },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const client = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) =>
  new VibeMail({ apiKey: "vm_test", fetch: fetchImpl, maxRetries: 0, ...extra });

describe("construction", () => {
  test("requires an api key", () => {
    expect(() => new VibeMail({ apiKey: "" })).toThrow("apiKey is required");
  });

  test("defaults to the production base url", () => {
    expect(new VibeMail({ apiKey: "k" }).baseUrl).toBe("https://vibemail.ai");
  });

  test("strips trailing slashes so paths do not double up", () => {
    expect(new VibeMail({ apiKey: "k", baseUrl: "http://localhost:8080///" }).baseUrl)
      .toBe("http://localhost:8080");
  });
});

describe("send", () => {
  test("posts to /v1/emails with auth and identifying user agent", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: { id: "e1", status: "queued" } }]);
    const res = await client(impl).send({ to: "a@example.com", subject: "Hi", text: "yo" });

    expect(res).toEqual({ id: "e1", status: "queued" });
    expect(calls[0].url).toBe("https://vibemail.ai/v1/emails");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.Authorization).toBe("Bearer vm_test");
    expect(calls[0].headers["User-Agent"]).toBe(`vibemail-node/${VERSION}`);
  });

  test("omits keys the caller never set", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: {} }]);
    await client(impl).send({ to: "a@example.com", subject: "Hi" });

    expect(calls[0].body).toEqual({ to: "a@example.com", subject: "Hi" });
    expect("html" in calls[0].body).toBe(false);
    expect("tags" in calls[0].body).toBe(false);
  });

  test("maps camelCase options to the wire format", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: {} }]);
    await client(impl).send({
      to: "a@example.com",
      subject: "Hi",
      trackOpens: false,
      trackClicks: true,
      template: "welcome",
      variables: { name: "Ada" },
    });

    expect(calls[0].body.track_opens).toBe(false);
    expect(calls[0].body.track_clicks).toBe(true);
    expect(calls[0].body.template).toBe("welcome");
    expect(calls[0].body.variables).toEqual({ name: "Ada" });
  });

  test("accepts a single-element array", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: {} }]);
    await client(impl).send({ to: ["solo@example.com"], subject: "Hi" });
    expect(calls[0].body.to).toBe("solo@example.com");
  });

  // The predecessor silently sent to to[0] and dropped the rest, so a caller
  // addressing five people had four of them vanish with no error anywhere.
  test("refuses several recipients instead of dropping them", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: {} }]);
    await expect(
      client(impl).send({ to: ["a@example.com", "b@example.com"], subject: "Hi" }),
    ).rejects.toThrow(/takes a single address, got 2.*batch/s);
    expect(calls.length).toBe(0);
  });

  test("rejects an empty recipient list", async () => {
    const { impl } = mockFetch([]);
    await expect(client(impl).send({ to: [], subject: "Hi" })).rejects.toThrow(/must contain a recipient/);
  });

  test("sends the idempotency key as a header, not in the body", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: {} }]);
    await client(impl).send({ to: "a@example.com", subject: "Hi", idempotencyKey: "key-1" });

    expect(calls[0].headers["Idempotency-Key"]).toBe("key-1");
    expect("idempotencyKey" in calls[0].body).toBe(false);
  });

  test("serializes a Date for scheduled sends", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: {} }]);
    const when = new Date("2030-01-01T12:00:00.000Z");
    await client(impl).send({ to: "a@example.com", subject: "Hi", scheduledAt: when });
    expect(calls[0].body.scheduled_at).toBe("2030-01-01T12:00:00.000Z");
  });

  test("passes a relative offset through untouched", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: {} }]);
    await client(impl).send({ to: "a@example.com", subject: "Hi", scheduledAt: "in 2 hours" });
    expect(calls[0].body.scheduled_at).toBe("in 2 hours");
  });
});

describe("errors", () => {
  test("raises VibeMailError carrying status and parsed detail", async () => {
    const { impl } = mockFetch([{ status: 422, body: { error: "'to' and 'subject' are required" } }]);
    try {
      await client(impl).send({ to: "a@example.com" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VibeMailError);
      const e = err as VibeMailError;
      expect(e.status).toBe(422);
      expect(e.detail).toBe("'to' and 'subject' are required");
      expect(e.isRetryable).toBe(false);
    }
  });

  test("survives a non-JSON error body", async () => {
    const { impl } = mockFetch([]);
    const bad = (async () => new Response("<html>502</html>", { status: 502 })) as unknown as typeof fetch;
    await expect(client(bad).send({ to: "a@example.com", subject: "x" })).rejects.toBeInstanceOf(VibeMailError);
    void impl;
  });

  test("marks 429 and 5xx retryable, 4xx not", () => {
    expect(new VibeMailError(429, "{}").isRetryable).toBe(true);
    expect(new VibeMailError(503, "{}").isRetryable).toBe(true);
    expect(new VibeMailError(400, "{}").isRetryable).toBe(false);
    expect(new VibeMailError(403, "{}").isRetryable).toBe(false);
  });

  test("exposes Retry-After from a throttled response", async () => {
    const { impl } = mockFetch([{ status: 429, body: { error: "slow down" }, headers: { "Retry-After": "7" } }]);
    try {
      await client(impl).send({ to: "a@example.com", subject: "x" });
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as VibeMailError).retryAfter).toBe(7);
    }
  });

  test("times out rather than hanging forever", async () => {
    const slow = (async (_u: any, init: any) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      })) as unknown as typeof fetch;
    const vm = new VibeMail({ apiKey: "k", fetch: slow, timeout: 30, maxRetries: 0 });
    await expect(vm.send({ to: "a@example.com", subject: "x" })).rejects.toBeInstanceOf(VibeMailTimeoutError);
  });
});

describe("retries", () => {
  test("retries a 503 and returns the eventual success", async () => {
    const { impl, calls } = mockFetch([
      { status: 503, body: { error: "upstream" } },
      { status: 202, body: { id: "e9", status: "queued" } },
    ]);
    const vm = new VibeMail({ apiKey: "k", fetch: impl, maxRetries: 2 });
    expect(await vm.send({ to: "a@example.com", subject: "x" })).toEqual({ id: "e9", status: "queued" });
    expect(calls.length).toBe(2);
  });

  // Retrying a rejected request cannot succeed and only multiplies load.
  test("does not retry a 422", async () => {
    const { impl, calls } = mockFetch([
      { status: 422, body: { error: "bad" } },
      { status: 202, body: {} },
    ]);
    const vm = new VibeMail({ apiKey: "k", fetch: impl, maxRetries: 3 });
    await expect(vm.send({ to: "a@example.com", subject: "x" })).rejects.toBeInstanceOf(VibeMailError);
    expect(calls.length).toBe(1);
  });

  test("gives up after maxRetries and reports the last error", async () => {
    const { impl, calls } = mockFetch([
      { status: 500, body: { error: "1" } },
      { status: 500, body: { error: "2" } },
      { status: 500, body: { error: "3" } },
    ]);
    const vm = new VibeMail({ apiKey: "k", fetch: impl, maxRetries: 2 });
    await expect(vm.send({ to: "a@example.com", subject: "x" })).rejects.toThrow(/500/);
    expect(calls.length).toBe(3);
  });

  test("a retried send reuses the caller's idempotency key", async () => {
    const { impl, calls } = mockFetch([
      { status: 500, body: {} },
      { status: 202, body: {} },
    ]);
    const vm = new VibeMail({ apiKey: "k", fetch: impl, maxRetries: 1 });
    await vm.send({ to: "a@example.com", subject: "x", idempotencyKey: "stable" });
    expect(calls.map((c) => c.headers["Idempotency-Key"])).toEqual(["stable", "stable"]);
  });
});

describe("batch", () => {
  test("wraps messages under an emails key", async () => {
    const { impl, calls } = mockFetch([{ status: 202, body: { data: [] } }]);
    await client(impl).emails.batch([
      { to: "a@example.com", subject: "One" },
      { to: "b@example.com", subject: "Two" },
    ]);

    expect(calls[0].url).toBe("https://vibemail.ai/v1/emails/batch");
    expect(calls[0].body.emails).toHaveLength(2);
    expect(calls[0].body.emails[1]).toEqual({ to: "b@example.com", subject: "Two" });
  });

  test("returns per-message outcomes", async () => {
    const { impl } = mockFetch([
      { status: 202, body: { data: [{ id: "a", status: "queued" }, { error: "suppressed", status: "failed" }] } },
    ]);
    const res = await client(impl).emails.batch([{ to: "a@e.com" }, { to: "b@e.com" }]);
    expect(res.data).toHaveLength(2);
    expect((res.data[1] as { error: string }).error).toBe("suppressed");
  });
});

describe("get, cancel and templates", () => {
  test("get encodes the id into the path", async () => {
    const { impl, calls } = mockFetch([{ status: 200, body: { id: "a/b", status: "sent" } }]);
    await client(impl).emails.get("a/b");
    expect(calls[0].url).toBe("https://vibemail.ai/v1/emails/a%2Fb");
    expect(calls[0].method).toBe("GET");
  });

  test("get sends no body", async () => {
    const { impl, calls } = mockFetch([{ status: 200, body: {} }]);
    await client(impl).emails.get("e1");
    expect(calls[0].body).toBeUndefined();
    expect(calls[0].headers["Content-Type"]).toBeUndefined();
  });

  test("cancel posts to the cancel path", async () => {
    const { impl, calls } = mockFetch([{ status: 200, body: { id: "e1", status: "canceled" } }]);
    const res = await client(impl).emails.cancel("e1");
    expect(calls[0].url).toBe("https://vibemail.ai/v1/emails/e1/cancel");
    expect(calls[0].method).toBe("POST");
    expect(res.status).toBe("canceled");
  });

  test("templates.list reads /v1/templates", async () => {
    const { impl, calls } = mockFetch([{ status: 200, body: [{ id: 1, name: "welcome", subject: "Hi" }] }]);
    const out = await client(impl).templates.list();
    expect(calls[0].url).toBe("https://vibemail.ai/v1/templates");
    expect(out[0].name).toBe("welcome");
  });

  test("an empty 200 body does not blow up the parser", async () => {
    const { impl } = mockFetch([{ status: 200, body: undefined }]);
    expect(await client(impl).emails.cancel("e1")).toEqual({} as any);
  });
});

describe("constructor", () => {
  test("accepts a bare api key, as Resend does", () => {
    const v = new VibeMail("vm_test");
    expect(v.baseUrl).toBe("https://vibemail.ai");
  });

  test("accepts a bare key with options alongside", () => {
    const v = new VibeMail("vm_test", { baseUrl: "https://example.test/" });
    expect(v.baseUrl).toBe("https://example.test");
  });

  test("still accepts an options object", () => {
    const v = new VibeMail({ apiKey: "vm_test", baseUrl: "https://example.test" });
    expect(v.baseUrl).toBe("https://example.test");
  });

  test("says how to pass the key when it is missing", () => {
    expect(() => new VibeMail({} as never)).toThrow(/apiKey is required/);
    expect(() => new VibeMail("")).toThrow(/new VibeMail\(process\.env/);
  });
});

describe("domains", () => {
  test("lists with paging", async () => {
    const { impl, calls } = mockFetch([{
      body: { object: "list", total: 2, limit: 50, offset: 0, data: [] },
    }]);
    const page = await client(impl).domains.list({ limit: 10, offset: 20 });

    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe("https://vibemail.ai/v1/domains?limit=10&offset=20");
    expect(page.total).toBe(2);
  });

  test("omits empty paging options rather than sending blanks", async () => {
    const { impl, calls } = mockFetch([{ body: { object: "list", data: [] } }]);
    await client(impl).domains.list();
    expect(calls[0]!.url).toBe("https://vibemail.ai/v1/domains");
  });

  test("creates and returns the records to publish", async () => {
    const { impl, calls } = mockFetch([{
      status: 201,
      body: {
        object: "domain", id: 7, domain: "example.com", is_verified: false,
        dns_records: {
          verification: {
            type: "TXT", host: "_vibemail-verify.example.com", value: "vibemail-verify=abc",
          },
          mx: { type: "MX", host: "example.com", value: "mail.vibemail.ai", priority: 10 },
        },
      },
    }]);
    const d = await client(impl).domains.create("example.com");

    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toEqual({ domain: "example.com" });
    expect(d.dns_records?.verification!.type).toBe("TXT");
    expect(d.dns_records?.verification!.host).toBe("_vibemail-verify.example.com");
    expect(d.dns_records?.mx!.priority).toBe(10);
  });

  test("escapes the id in the path", async () => {
    const { impl, calls } = mockFetch([{ body: { object: "domain", deleted: true } }]);
    await client(impl).domains.delete("7 8");
    expect(calls[0]!.url).toBe("https://vibemail.ai/v1/domains/7%208");
    expect(calls[0]!.method).toBe("DELETE");
  });

  test("surfaces a rejected domain as an error", async () => {
    const { impl } = mockFetch([{ status: 400, body: { error: '"nope" is not a domain.' } }]);
    await expect(client(impl).domains.create("nope")).rejects.toThrow("not a domain");
  });

  test("a plan limit comes back as a 402 that is not retried", async () => {
    const { impl, calls } = mockFetch([
      { status: 402, body: { error: "Your plan allows 1 domain.", limit: 1 } },
      { status: 201, body: { object: "domain" } },
    ]);
    const vm = new VibeMail({ apiKey: "k", fetch: impl, maxRetries: 3 });
    await expect(vm.domains.create("second.com")).rejects.toMatchObject({ status: 402 });
    expect(calls.length).toBe(1);
  });
});

describe("contacts", () => {
  test("passes a search term through", async () => {
    const { impl, calls } = mockFetch([{ body: { object: "list", data: [] } }]);
    await client(impl).contacts.list({ search: "a@b.c", limit: 5 });
    expect(calls[0]!.url).toBe("https://vibemail.ai/v1/contacts?limit=5&search=a%40b.c");
  });

  test("drops fields that were not given", async () => {
    const { impl, calls } = mockFetch([{ status: 201, body: { object: "contact", id: 1 } }]);
    await client(impl).contacts.create({ email: "a@b.c" });
    expect(calls[0]!.body).toEqual({ email: "a@b.c" });
  });

  test("sends the optional fields when they are given", async () => {
    const { impl, calls } = mockFetch([{ status: 201, body: { object: "contact", id: 1 } }]);
    await client(impl).contacts.create({ email: "a@b.c", name: "A", notes: "met at a talk" });
    expect(calls[0]!.body).toEqual({ email: "a@b.c", name: "A", notes: "met at a talk" });
  });
});

describe("suppressions", () => {
  test("reads the list", async () => {
    const { impl, calls } = mockFetch([{
      body: {
        object: "list", total: 1, limit: 50, offset: 0,
        data: [{ object: "suppression", email: "bounced@example.com", reason: "hard_bounce" }],
      },
    }]);
    const page = await client(impl).suppressions.list();

    expect(calls[0]!.url).toBe("https://vibemail.ai/v1/suppressions");
    expect(page.data[0]!.reason).toBe("hard_bounce");
  });
});

describe("version", () => {
  test("the exported constant matches package.json", async () => {
    // These drifted once: the constant was bumped and package.json was not, so
    // the tag guard in CI rejected the release at the last step.
    const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
    expect(VERSION).toBe(pkg.version);
  });

  test("the user agent reports that same version", async () => {
    const { impl, calls } = mockFetch([{ body: { id: "e1", status: "queued" } }]);
    await client(impl).send({ to: "a@b.c", subject: "s", text: "t" });
    expect(calls[0]!.headers["User-Agent"]).toContain(VERSION);
  });
});
