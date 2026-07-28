# Astro

Send from an Astro server endpoint. The API key stays on the server — Astro only
exposes variables prefixed `PUBLIC_` to the browser, and an email API key must
never be one of them.

`.env`:

```
VIBEMAIL_API_KEY=vm_live_...
```

`src/pages/api/send-welcome.ts`:

```ts
import type { APIRoute } from "astro";
import { VibeMail, VibeMailError } from "@vibemailai/sdk";

const vibemail = new VibeMail({ apiKey: import.meta.env.VIBEMAIL_API_KEY });

export const POST: APIRoute = async ({ request }) => {
  const { email, name } = await request.json();

  if (typeof email !== "string" || !email.includes("@")) {
    return new Response(JSON.stringify({ error: "A valid email is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await vibemail.send({
      from: "hello@yourdomain.com",
      to: email,
      subject: "Welcome",
      text: `Hi ${name ?? "there"} — glad you're here.`,
      html: `<p>Hi ${name ?? "there"} — glad you're here.</p>`,
      // Keyed on the recipient so a double-submitted form sends one email.
      idempotencyKey: `welcome:${email}`,
    });

    return new Response(JSON.stringify({ id: result.id }), {
      status: 202,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    // Don't hand the API's error text to the browser; log it and answer plainly.
    const status = err instanceof VibeMailError ? err.status : 500;
    console.error("welcome email failed", err);
    return new Response(JSON.stringify({ error: "Could not send the email" }), {
      status: status === 429 ? 429 : 500,
      headers: { "Content-Type": "application/json" },
    });
  }
};
```

This route must run on the server. With `output: "static"` in `astro.config.mjs`,
add `export const prerender = false;` to the file, or the endpoint is evaluated
at build time and your key ends up baked into the output.
