import { randomUUID, randomBytes } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import { db, audit, transaction } from "./db";
import {
  HttpError,
  requireAdmin,
  session,
  checkOrigin,
  rateLimit,
  verifyPassword,
  startSession,
  cookie,
  createAdmin,
  hashPassword,
} from "./auth";
import {
  documents,
  publicContent,
  saveDocument,
  undoActivity,
} from "./content";
import type { Json } from "./types";
const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
async function readBody(request: Request, max = 1_100_000) {
  if (Number(request.headers.get("content-length")) > max)
    throw new HttpError(413, "The upload is too large.");
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > max) {
      await reader.cancel();
      throw new HttpError(413, "The upload is too large.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
async function body(request: Request) {
  try {
    return JSON.parse(Buffer.from(await readBody(request)).toString());
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid JSON request.");
  }
}
const userSchema = z.object({
  email: z.string().email().max(254),
  name: z.string().trim().min(1).max(100),
  password: z.string().min(12).max(128),
  role: z.enum(["owner", "editor"]),
});
export async function handleApi(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url),
      path = url.pathname
        .replace(/^\/api\/cms\/?/, "")
        .split("/")
        .map(decodeURIComponent),
      method = request.method;
    if (method === "GET" && path[0] === "content")
      return json(
        await publicContent(
          url.searchParams.get("preview") === "1" && !!(await session(request)),
        ),
      );
    if (method === "GET" && path[0] === "media" && path[1]) {
      const item = await db()
        .prepare("SELECT mime,bytes FROM media WHERE id=?")
        .get(path[1]);
      if (!item) throw new HttpError(404, "Image not found.");
      return new Response(item.bytes as Uint8Array<ArrayBuffer>, {
        headers: {
          "Content-Type": String(item.mime),
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
        },
      });
    }
    if (method === "GET" && path[0] === "session") {
      const user = await session(request);
      return json({
        user: user
          ? { id: user.id, name: user.name, email: user.email, role: user.role }
          : null,
        csrf: user?.csrf ?? null,
        needsSetup: !(await db().prepare("SELECT id FROM users LIMIT 1").get()),
      });
    }
    if (method === "POST" && path[0] === "login") {
      checkOrigin(request);
      await rateLimit("login:global", 100, 15 * 60 * 1000);
      const input = z
        .object({
          email: z.string().trim().min(1).max(254),
          password: z.string().min(1).max(128),
        })
        .parse(await body(request));
      const email = input.email.trim().toLowerCase();
      await rateLimit(`login:${email}`, 8, 15 * 60 * 1000);
      const user = await db()
        .prepare("SELECT * FROM users WHERE email=?")
        .get(email);
      const dummy = `00000000000000000000000000000000:${"0".repeat(128)}`;
      const valid = await verifyPassword(
        input.password,
        String(user?.password_hash ?? dummy),
      );
      if (!user || !valid)
        throw new HttpError(401, "Email or password is incorrect.");
      await db()
        .prepare("DELETE FROM rate_limits WHERE `key`=?")
        .run(`login:${email}`);
      const { token, csrf } = await startSession(String(user.id));
      return json(
        {
          user: {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
          },
          csrf,
        },
        200,
        { "Set-Cookie": cookie(request, token) },
      );
    }
    if (method === "POST" && path[0] === "inquiries") {
      checkOrigin(request);
      await rateLimit("inquiries:global", 100, 60 * 60 * 1000);
      const input = z
        .object({
          name: z.string().trim().min(2).max(100),
          phone: z.string().regex(/^[\d\s+()-]{8,25}$/),
          email: z.union([z.string().email().max(254), z.literal("")]),
          service: z.string().min(1).max(150),
          date: z.string().max(50),
          time: z.string().max(50),
          message: z.string().max(3000),
        })
        .parse(await body(request));
      await rateLimit(`inquiry:${input.phone}`, 5, 60 * 60 * 1000);
      const id = randomUUID();
      await db()
        .prepare(
          "INSERT INTO inquiries (id,name,phone,email,service,date,time,message) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          input.name,
          input.phone,
          input.email,
          input.service,
          input.date,
          input.time,
          input.message,
        );
      return json({ id }, 201);
    }
    const user = await requireAdmin(request);
    if (method === "POST" && path[0] === "logout") {
      await db()
        .prepare("DELETE FROM sessions WHERE token_hash=?")
        .run(user.token_hash);
      return json({ ok: true }, 200, { "Set-Cookie": cookie(request, "", 0) });
    }
    if (method === "GET" && path[0] === "documents")
      return json(await documents());
    if (method === "PUT" && path[0] === "documents" && path[1]) {
      const input = z
        .object({
          data: z.unknown(),
          version: z.number().int().positive(),
          publish: z.boolean().optional(),
        })
        .parse(await body(request));
      return json(
        await saveDocument(
          path.slice(1).join("/"),
          input.data as Json,
          input.version,
          user.email,
          !!input.publish,
        ),
      );
    }
    if (method === "GET" && path[0] === "revisions" && path[1])
      return json(
        (
          await db()
            .prepare(
              "SELECT id,data,actor,action,created_at as createdAt FROM revisions WHERE document_id=? ORDER BY id DESC LIMIT 30",
            )
            .all(path.slice(1).join("/"))
        ).map((r) => ({ ...r, data: JSON.parse(String(r.data)) })),
      );
    if (path[0] === "activity") {
      if (method === "POST" && path[2] === "undo" && /^\d+$/.test(path[1]))
        return json(await undoActivity(Number(path[1]), user.email));
      if (method === "GET" && path[1]) {
        const event = await db()
          .prepare(
            "SELECT a.id,COALESCE(u.email,a.actor) AS actor,a.action,a.target,a.created_at AS createdAt,c.before_state,c.after_state,c.undone_by,(c.undone_by IS NULL AND d.version=c.after_version) AS canUndo FROM audit a LEFT JOIN users u ON u.id=a.actor LEFT JOIN activity_changes c ON c.audit_id=a.id LEFT JOIN documents d ON d.id=a.target WHERE a.id=?",
          )
          .get(path[1]);
        if (!event) throw new HttpError(404, "Activity not found.");
        return json({
          id: event.id,
          actor: event.actor,
          action: event.action,
          target: event.target,
          createdAt: event.createdAt,
          before: event.before_state
            ? JSON.parse(String(event.before_state))
            : null,
          after: event.after_state
            ? JSON.parse(String(event.after_state))
            : null,
          canUndo: !!event.canUndo && (await documents()).some(d => d.id === event.target),
          undone: !!event.undone_by,
        });
      }
      if (method === "GET") {
        const cursor = Number(url.searchParams.get("before") || 0);
        if (!Number.isSafeInteger(cursor) || cursor < 0)
          throw new HttpError(400, "Invalid activity cursor.");
        return json(
          await db()
            .prepare(
              "SELECT a.id,COALESCE(u.email,a.actor) AS actor,a.action,a.target,a.created_at as createdAt FROM audit a LEFT JOIN users u ON u.id=a.actor WHERE (?=0 OR a.id<?) ORDER BY a.id DESC LIMIT 50",
            )
            .all(cursor, cursor),
        );
      }
    }
    if (method === "GET" && path[0] === "media")
      return json(
        (
          await db()
            .prepare(
              "SELECT id,name,alt,mime,size,width,height,created_at as createdAt FROM media ORDER BY created_at DESC",
            )
            .all()
        ).map((m) => ({ ...m, url: `/api/cms/media/${m.id}` })),
      );
    if (method === "POST" && path[0] === "media") {
      const bytes = await readBody(request, 12 * 1024 * 1024);
      let result;
      try {
        const image = sharp(bytes, { limitInputPixels: 40_000_000 });
        const metadata = await image.metadata();
        if (
          !["jpeg", "png", "webp", "avif", "gif"].includes(
            metadata.format ?? "",
          )
        )
          throw new Error();
        result = await image
          .rotate()
          .resize({
            width: 2400,
            height: 2400,
            fit: "inside",
            withoutEnlargement: true,
          })
          .webp({ quality: 84 })
          .toBuffer({ resolveWithObject: true });
      } catch {
        throw new HttpError(
          400,
          "Upload a valid JPG, PNG, WebP, AVIF or GIF image under 12 MB.",
        );
      }
      const id = randomUUID(),
        name = decodeURIComponent(
          request.headers.get("x-file-name") || "Image",
        ).slice(0, 150),
        alt = decodeURIComponent(
          request.headers.get("x-image-alt") || "",
        ).slice(0, 500);
      await db()
        .prepare(
          "INSERT INTO media (id,name,alt,mime,size,width,height,bytes) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          name,
          alt,
          "image/webp",
          result.data.length,
          result.info.width,
          result.info.height,
          result.data,
        );
      await audit(user.email, "Uploaded image", name);
      return json({ id, url: `/api/cms/media/${id}` }, 201);
    }
    if (method === "PATCH" && path[0] === "media" && path[1]) {
      const input = z
        .object({ name: z.string().min(1).max(150), alt: z.string().max(500) })
        .parse(await body(request));
      await db()
        .prepare("UPDATE media SET name=?,alt=? WHERE id=?")
        .run(input.name, input.alt, path[1]);
      return json({ ok: true });
    }
    if (method === "DELETE" && path[0] === "media" && path[1]) {
      const used = await db()
        .prepare(
          "SELECT id FROM documents WHERE draft LIKE ? OR published LIKE ? LIMIT 1",
        )
        .get(`%/api/cms/media/${path[1]}%`, `%/api/cms/media/${path[1]}%`);
      const history = await db()
        .prepare("SELECT id FROM revisions WHERE data LIKE ? LIMIT 1")
        .get(`%/api/cms/media/${path[1]}%`);
      const activityHistory = await db()
        .prepare(
          "SELECT audit_id FROM activity_changes WHERE before_state LIKE ? OR after_state LIKE ? LIMIT 1",
        )
        .get(`%/api/cms/media/${path[1]}%`, `%/api/cms/media/${path[1]}%`);
      if (used || history || activityHistory)
        throw new HttpError(
          409,
          "This image is used in content or revision history and cannot be deleted.",
        );
      await db().prepare("DELETE FROM media WHERE id=?").run(path[1]);
      await audit(user.email, "Deleted image", path[1]);
      return json({ ok: true });
    }
    if (method === "GET" && path[0] === "inquiries")
      return json(
        await db()
          .prepare(
            "SELECT *,created_at as createdAt FROM inquiries ORDER BY created_at DESC LIMIT 500",
          )
          .all(),
      );
    if (method === "PATCH" && path[0] === "inquiries" && path[1]) {
      const input = z
        .object({ status: z.enum(["new", "contacted", "confirmed", "closed"]) })
        .parse(await body(request));
      await db()
        .prepare("UPDATE inquiries SET status=? WHERE id=?")
        .run(input.status, path[1]);
      await audit(user.email, "Updated inquiry", path[1]);
      return json({ ok: true });
    }
    if (method === "POST" && path[0] === "password") {
      const input = z
        .object({
          currentPassword: z.string().max(128),
          password: z.string().min(12).max(128),
        })
        .parse(await body(request));
      await rateLimit(`password:${user.id}`, 8, 15 * 60 * 1000);
      const row = (await db()
        .prepare("SELECT password_hash FROM users WHERE id=?")
        .get(user.id))!;
      if (
        !(await verifyPassword(
          input.currentPassword,
          String(row.password_hash),
        ))
      )
        throw new HttpError(400, "Current password is incorrect.");
      const hash = await hashPassword(input.password);
      await transaction(async () => {
        await db()
          .prepare("UPDATE users SET password_hash=? WHERE id=?")
          .run(hash, user.id);
        await db().prepare("DELETE FROM sessions WHERE user_id=?").run(user.id);
        await audit(user.email, "Changed password", user.id);
      });
      return json({ ok: true }, 200, { "Set-Cookie": cookie(request, "", 0) });
    }
    if (path[0] === "users") {
      await requireAdmin(request, true);
      if (method === "GET")
        return json(
          await db()
            .prepare("SELECT id,email,name,role FROM users ORDER BY created_at")
            .all(),
        );
      if (method === "POST") {
        const input = userSchema.parse(await body(request));
        if (
          await db()
            .prepare("SELECT id FROM users WHERE email=?")
            .get(input.email.toLowerCase())
        )
          throw new HttpError(409, "This email already has an account.");
        const created = await createAdmin(
          input.email,
          input.name,
          input.password,
          input.role,
        );
        await audit(user.email, "Created admin", created.email);
        return json(created, 201);
      }
      if (method === "DELETE" && path[1]) {
        if (path[1] === user.id)
          throw new HttpError(400, "You cannot delete your own account.");
        await db().prepare("DELETE FROM users WHERE id=?").run(path[1]);
        await audit(user.email, "Removed admin", path[1]);
        return json({ ok: true });
      }
    }
    throw new HttpError(404, "Endpoint not found.");
  } catch (error) {
    if (error instanceof HttpError)
      return json({ error: error.message }, error.status);
    if (error instanceof z.ZodError)
      return json(
        {
          error: error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join(" "),
        },
        400,
      );
    console.error("CMS request failed", error);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
}
