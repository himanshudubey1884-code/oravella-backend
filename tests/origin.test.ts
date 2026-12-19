import { test } from "node:test";
import assert from "node:assert/strict";
import { checkOrigin } from "../src/auth";
function request(origin?: string) {
  return new Request("http://127.0.0.1:5173/api/cms/login", {
    method: "POST",
    headers: origin ? { origin } : {},
  });
}
test("development allows the local Vite host aliases and fallback port only", () => {
  process.env.NODE_ENV = "development";
  process.env.CMS_ORIGIN = "http://127.0.0.1:5173";
  for (const origin of [
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://localhost:5174",
    "http://127.0.0.1:5174",
  ])
    assert.doesNotThrow(() => checkOrigin(request(origin)));
  for (const origin of [
    undefined,
    "null",
    "https://attacker.example",
    "http://localhost.evil.test:5174",
    "http://localhost:9000",
    "http://localhost:5174/path",
  ])
    assert.throws(() => checkOrigin(request(origin)), /origin is not allowed/);
});
test("production and non-local configured sites require the exact origin", () => {
  process.env.NODE_ENV = "production";
  process.env.CMS_ORIGIN = "http://127.0.0.1:5173";
  assert.doesNotThrow(() => checkOrigin(request("http://127.0.0.1:5173")));
  assert.throws(
    () => checkOrigin(request("http://localhost:5174")),
    /origin is not allowed/,
  );
  process.env.NODE_ENV = "development";
  process.env.CMS_ORIGIN = "https://salon.example";
  assert.doesNotThrow(() => checkOrigin(request("https://salon.example")));
  assert.throws(
    () => checkOrigin(request("http://localhost:5174")),
    /origin is not allowed/,
  );
});
test("Marly preview requires matching host and HTTPS in development", () => {
  process.env.CMS_ORIGIN = "http://127.0.0.1:5173";
  process.env.NODE_ENV = "development";
  const host = "marly-ocreate-demetria.ngrok-free.dev";
  const preview = request("https://" + host);
  assert.throws(() => checkOrigin(preview));
  preview.headers.set("host", host);
  assert.doesNotThrow(() => checkOrigin(preview));
  assert.doesNotThrow(() => checkOrigin(request("http://localhost:5184")));
  preview.headers.set("origin", "http://" + host);
  assert.throws(() => checkOrigin(preview));
  preview.headers.set("origin", "https://" + host);
  process.env.NODE_ENV = "production";
  assert.throws(() => checkOrigin(preview));
});
test("bundled preview requires both the Marly origin and proxy host", () => {
  process.env.CMS_ORIGIN = "http://127.0.0.1:5173";
  process.env.NODE_ENV = "development";
  const host = "marly-ocreate-demetria.ngrok-free.dev";
  const preview = request("https://" + host);
  preview.headers.set("host", "127.0.0.1:4000");
  assert.throws(() => checkOrigin(preview));
  preview.headers.set("x-salon-preview-host", host);
  assert.doesNotThrow(() => checkOrigin(preview));
  preview.headers.set("origin", "https://untrusted.example");
  assert.throws(() => checkOrigin(preview));
});
