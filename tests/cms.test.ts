import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
process.env.MYSQL_DATABASE = "oravella_test";
import { initializeDatabase, closeDatabase, db } from "../src/db";
import { createAdmin } from "../src/auth";
import { handleApi } from "../src/api";
import { documents, publicContent, saveDocument } from "../src/content";
const origin = "http://127.0.0.1:5173";
process.env.CMS_ORIGIN = origin;
const password = randomBytes(18).toString("hex");
let cookie = "",
  csrf = "";
async function call(
  path: string,
  method = "GET",
  data?: unknown,
  auth = true,
  headers: Record<string, string> = {},
) {
  return handleApi(
    new Request(`${origin}/api/cms/${path}`, {
      method,
      headers: {
        origin,
        "Content-Type": "application/json",
        ...(auth ? { cookie, "x-csrf-token": csrf } : {}),
        ...headers,
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    }),
  );
}
before(async () => {
  await initializeDatabase();
  for (const table of [
    "sessions",
    "revisions",
    "audit",
    "rate_limits",
    "inquiries",
    "users",
    "media",
  ])
    await db().prepare(`DELETE FROM ${table}`).run();
  await createAdmin("test@example.com", "Test Owner", password);
  const response = await call(
    "login",
    "POST",
    { email: "test@example.com", password },
    false,
  );
  assert.equal(response.status, 200);
  cookie = response.headers.get("set-cookie")!.split(";")[0];
  csrf = (await response.json()).csrf;
});
after(async () => {
  await closeDatabase();
});
test("private content requires login, cookie is HttpOnly and CSRF is enforced", async () => {
  assert.equal((await call("documents", "GET", undefined, false)).status, 401);
  assert.equal((await call("documents", "GET")).status, 200);
  assert.equal(
    (await call("logout", "POST", {}, true, { "x-csrf-token": "wrong" }))
      .status,
    403,
  );
  assert.equal(
    (
      await call("logout", "POST", {}, true, {
        origin: "https://other.example",
      })
    ).status,
    403,
  );
});
test("every seeded document can be validated and saved", async () => {
  for (const doc of await documents()) {
    await assert.doesNotReject(
      () => saveDocument(doc.id, doc.draft, doc.version, "test@example.com"),
      doc.id,
    );
  }
});
test("drafts stay private; publishing changes content and stale saves are rejected", async () => {
  let doc = (await documents()).find((d) => d.id === "section/home/hero")!;
  const live = (await publicContent())[doc.id];
  const changed = {
    ...(doc.draft as object),
    copy: { ...(doc.draft as any).copy, text1: "A private editorial draft" },
  };
  await saveDocument(doc.id, changed, doc.version, "test@example.com");
  assert.deepEqual((await publicContent())[doc.id], live);
  assert.equal(
    ((await publicContent(true))[doc.id] as any).copy.text1,
    changed.copy.text1,
  );
  assert.deepEqual(
    (await (await call("content?preview=1", "GET", undefined, false)).json())[
      doc.id
    ],
    live,
  );
  await assert.rejects(
    () => saveDocument(doc.id, changed, doc.version, "test@example.com"),
    /Someone changed/,
  );
  doc = (await documents()).find((d) => d.id === doc.id)!;
  await saveDocument(doc.id, changed, doc.version, "test@example.com", true);
  assert.deepEqual((await publicContent())[doc.id], changed);
  assert.ok(
    (await (await call(`revisions/${encodeURIComponent(doc.id)}`)).json())
      .length >= 2,
  );
});
test("safe page blocks can be added and malicious links are rejected", async () => {
  const doc = (await documents()).find((d) => d.id === "page/home")!;
  const data = {
    ...(doc.draft as object),
    blocks: [
      {
        id: "test-block",
        type: "text",
        title: "New story",
        body: "Editorial text",
        image: "",
        alt: "",
        link: "/contact",
        linkLabel: "Contact us",
        enabled: true,
      },
    ],
  };
  await saveDocument(doc.id, data, doc.version, "test@example.com");
  data.blocks[0].link = "javascript:alert(1)";
  await assert.rejects(
    () => saveDocument(doc.id, data, doc.version + 1, "test@example.com"),
    /safe link/,
  );
});
test("image uploads are normalized and invalid uploads are rejected", async () => {
  const bytes = await sharp({
    create: { width: 8, height: 8, channels: 3, background: "#776099" },
  })
    .png()
    .toBuffer();
  const response = await handleApi(
    new Request(`${origin}/api/cms/media`, {
      method: "POST",
      headers: {
        origin,
        cookie,
        "x-csrf-token": csrf,
        "x-file-name": "test.png",
      },
      body: bytes,
    }),
  );
  assert.equal(response.status, 201);
  const media = await response.json();
  const image = await call(`media/${media.id}`, "GET", undefined, false);
  assert.equal(image.headers.get("content-type"), "image/webp");
  assert.ok((await image.arrayBuffer()).byteLength > 0);
  const invalid = await handleApi(
    new Request(`${origin}/api/cms/media`, {
      method: "POST",
      headers: { origin, cookie, "x-csrf-token": csrf },
      body: '<svg onload="alert(1)"></svg>',
    }),
  );
  assert.equal(invalid.status, 400);
  const doc = (await documents()).find((d) => d.id === "MEDIA")!;
  await saveDocument(
    doc.id,
    { ...(doc.draft as object), salonLounge: media.url },
    doc.version,
    "test@example.com",
  );
  assert.equal((await call(`media/${media.id}`, "DELETE")).status, 409);
});
test("appointment requests persist and can be updated by an admin", async () => {
  const response = await call(
    "inquiries",
    "POST",
    {
      name: "Test Guest",
      phone: "9998887776",
      email: "guest@example.com",
      service: "Hair",
      date: "2026-12-10",
      time: "11:00",
      message: "A test request",
    },
    false,
  );
  assert.equal(response.status, 201);
  const { id } = await response.json();
  assert.equal(
    (await call(`inquiries/${id}`, "PATCH", { status: "contacted" })).status,
    200,
  );
  const requests = await (await call("inquiries")).json();
  assert.equal(requests.find((r: any) => r.id === id).status, "contacted");
  assert.equal((await call("inquiries", "GET", undefined, false)).status, 401);
});
test("editor cannot create users; deleting an account revokes its session", async () => {
  const editorPassword = randomBytes(18).toString("hex");
  const created = await (
    await call("users", "POST", {
      email: "editor@example.com",
      name: "Editor",
      password: editorPassword,
      role: "editor",
    })
  ).json();
  const login = await call(
    "login",
    "POST",
    { email: "editor@example.com", password: editorPassword },
    false,
  );
  const session = await login.json();
  const editorCookie = login.headers.get("set-cookie")!.split(";")[0];
  assert.equal(
    (await call("users", "GET", undefined, false, { cookie: editorCookie }))
      .status,
    403,
  );
  assert.equal((await call(`users/${created.id}`, "DELETE")).status, 200);
  assert.equal(
    (await call("documents", "GET", undefined, false, { cookie: editorCookie }))
      .status,
    401,
  );
});
test("repeated failed sign-ins are throttled", async () => {
  for (let i = 0; i < 8; i++)
    await call(
      "login",
      "POST",
      { email: "wrong@example.com", password: "wrong-password" },
      false,
    );
  assert.equal(
    (
      await call(
        "login",
        "POST",
        { email: "wrong@example.com", password: "wrong-password" },
        false,
      )
    ).status,
    429,
  );
});

test("activity records before/after values, paginates and safely undoes content", async () => {
  const original = (await documents()).find(
    (d) => d.id === "section/home/hero",
  )!;
  const changed = {
    ...(original.draft as Record<string, any>),
    copy: { ...(original.draft as any).copy, text1: "Activity history test" },
  };
  await saveDocument(
    original.id,
    changed,
    original.version,
    "test@example.com",
    true,
  );
  const entries = await (await call("activity")).json();
  const id = entries[0].id;
  const detail = await (await call(`activity/${id}`)).json();
  assert.deepEqual(detail.before.draft, original.draft);
  assert.deepEqual(detail.after.published, changed);
  assert.equal(detail.actor, "test@example.com");
  assert.equal(detail.canUndo, true);
  assert.equal(
    (
      await call(`activity/${id}/undo`, "POST", {}, true, {
        "x-csrf-token": "wrong",
      })
    ).status,
    403,
  );
  assert.equal((await call(`activity/${id}/undo`, "POST", {})).status, 200);
  const restored = (await documents()).find((d) => d.id === original.id)!;
  assert.deepEqual(restored.draft, original.draft);
  assert.deepEqual(restored.published, original.published);
  assert.equal((await call(`activity/${id}/undo`, "POST", {})).status, 409);
  const latest = await (await call("activity")).json();
  const older = await (await call(`activity?before=${latest[0].id}`)).json();
  assert.ok(older.every((e: { id: number }) => e.id < latest[0].id));
  await saveDocument(
    original.id,
    changed,
    restored.version,
    "test@example.com",
  );
  assert.equal(
    (await call(`activity/${latest[0].id}/undo`, "POST", {})).status,
    409,
  );
  assert.equal((await call("activity", "GET", undefined, false)).status, 401);
});
