import definitions from "./definitions.json";
import type { Json, CmsSnapshot, CmsDocument } from "./types";
import { db, transaction, audit } from "./db";
import { HttpError } from "./auth";
export async function publicContent(preview = false): Promise<CmsSnapshot> {
  return Object.fromEntries(
    (
      (await db()
        .prepare(
          `SELECT id,${preview ? "draft" : "published"} as data FROM documents WHERE ${preview ? "draft" : "published"} IS NOT NULL`,
        )
        .all()) as { id: string; data: string }[]
    ).map((row) => [row.id, JSON.parse(row.data)]),
  );
}
export async function documents(): Promise<CmsDocument[]> {
  return (
    await db()
      .prepare(
        'SELECT id,title,group_name as "group",kind,draft,published,version,updated_at as updatedAt,published_at as publishedAt FROM documents ORDER BY group_name,title',
      )
      .all()
  )
    .filter((row) => definitions.some((d) => d.id === row.id))
    .map((row) => ({
      ...row,
      draft: JSON.parse(row.draft as string),
      published: row.published ? JSON.parse(row.published as string) : null,
    })) as unknown as CmsDocument[];
}
function validateUrl(value: string, key: string) {
  if (!value || key === "imageKey") return;
  if (
    /^(image|src|poster|cover|before|after|logo|banner|heroVideo|ambientReel|bridalReel)/i.test(
      key,
    )
  ) {
    if (!/^(asset:@\/assets\/|\/api\/cms\/media\/|https:\/\/)/.test(value))
      throw new HttpError(
        400,
        `${key}: choose a library image or use an HTTPS URL.`,
      );
  }
  if (
    key === "link" &&
    !/^[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?$/i.test(value) &&
    !/^\/(?!\/)|^https:\/\/|^mailto:|^tel:/.test(value)
  )
    throw new HttpError(400, "Use a safe link URL.");
  if (
    /^(href|linkUrl|instagram)$/i.test(key) &&
    !/^\/(?!\/)|^https:\/\/|^mailto:|^tel:/.test(value)
  )
    throw new HttpError(400, `${key}: use a relative path or an HTTPS URL.`);
}
function validate(
  data: unknown,
  template: unknown,
  key = "",
  depth = 0,
  optional: string[] = [],
): void {
  if (depth > 12) throw new HttpError(400, "Content is nested too deeply.");
  if (typeof template === "string") {
    if (typeof data !== "string" || data.length > 20000)
      throw new HttpError(400, `${key}: enter text under 20,000 characters.`);
    validateUrl(data, key);
    return;
  }
  if (typeof template === "number") {
    if (
      typeof data !== "number" ||
      !Number.isFinite(data) ||
      Math.abs(data) > 1e9
    )
      throw new HttpError(400, `${key}: enter a valid number.`);
    return;
  }
  if (typeof template === "boolean") {
    if (typeof data !== "boolean")
      throw new HttpError(400, `${key}: expected a switch value.`);
    return;
  }
  if (Array.isArray(template)) {
    if (
      !Array.isArray(data) ||
      data.length > 100 ||
      (template.length > 0 && data.length < 1)
    )
      throw new HttpError(400, `${key}: keep between 1 and 100 items.`);
    const item = (template[0] &&
    typeof template[0] === "object" &&
    !Array.isArray(template[0])
      ? Object.assign({}, ...template)
      : template[0]) ?? {
      id: "",
      type: "text",
      title: "",
      body: "",
      image: "",
      alt: "",
      link: "",
      linkLabel: "",
      enabled: true,
    };
    const optionalKeys =
      template.length &&
      item &&
      typeof item === "object" &&
      !Array.isArray(item)
        ? Object.keys(item).filter((k) => template.some((v) => !(k in v)))
        : [];
    data.forEach((value) =>
      validate(value, item, key, depth + 1, optionalKeys),
    );
    return;
  }
  if (template && typeof template === "object") {
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new HttpError(400, `${key}: invalid content.`);
    const t = template as Record<string, unknown>,
      d = data as Record<string, unknown>;
    if (
      Object.keys(d).some(
        (k) =>
          ["__proto__", "constructor", "prototype"].includes(k) || !(k in t),
      )
    )
      throw new HttpError(400, `${key}: unknown content field.`);
    for (const [name, value] of Object.entries(t)) {
      // Optional collection properties are supplied as empty strings by the editor.
      if (d[name] === undefined && optional.includes(name)) continue;
      if (d[name] === undefined)
        throw new HttpError(400, `${name}: this field is required.`);
      validate(d[name], value, name, depth + 1);
    }
  }
}
export async function saveDocument(
  id: string,
  data: Json,
  version: number,
  actor: string,
  publish = false,
) {
  const definition = definitions.find((d) => d.id === id);
  if (!definition) throw new HttpError(404, "Content not found.");
  const template: unknown = definition.data;
  validate(data, template);
  if (
    id.startsWith("page/") &&
    (data as { blocks: { type: string }[] }).blocks.some(
      (b) => !["text", "image", "split"].includes(b.type),
    )
  )
    throw new HttpError(400, "Unknown section type.");
  const encoded = JSON.stringify(data);
  if (encoded.length > 1_000_000)
    throw new HttpError(413, "This document is too large.");
  await transaction(async () => {
    const row = (await db()
      .prepare(
        "SELECT version,draft,published,published_at FROM documents WHERE id=? FOR UPDATE",
      )
      .get(id)) as {
      version: number;
      draft: string;
      published: string | null;
      published_at: string | null;
    };
    if (row.version !== version)
      throw new HttpError(
        409,
        "Someone changed this content. Reload before saving to avoid overwriting their work.",
      );
    await db()
      .prepare(
        "INSERT INTO revisions (document_id,data,actor,action) VALUES (?,?,?,?)",
      )
      .run(id, row.draft, actor, publish ? "Before publish" : "Before save");
    await db()
      .prepare(
        `UPDATE documents SET draft=?,${publish ? "published=?,published_at=CURRENT_TIMESTAMP," : ""}version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      )
      .run(...(publish ? [encoded, encoded, id] : [encoded, id]));
    const updated = await db()
      .prepare("SELECT published_at FROM documents WHERE id=?")
      .get(id);
    const event = await audit(
      actor,
      publish ? "Published content" : "Saved draft",
      id,
    );
    await db()
      .prepare(
        "INSERT INTO activity_changes (audit_id,before_state,after_state,after_version) VALUES (?,?,?,?)",
      )
      .run(
        event.insertId,
        JSON.stringify({
          draft: JSON.parse(row.draft),
          published: row.published === null ? null : JSON.parse(row.published),
          publishedAt: row.published_at,
        }),
        JSON.stringify({
          publishedAt: updated?.published_at ?? null,
          draft: data,
          published: publish
            ? data
            : row.published === null
              ? null
              : JSON.parse(row.published),
        }),
        version + 1,
      );
  });
  return (await documents()).find((d) => d.id === id);
}

export async function undoActivity(id: number, actor: string) {
  return transaction(async () => {
    const event = await db()
      .prepare(
        "SELECT a.target,c.* FROM audit a JOIN activity_changes c ON c.audit_id=a.id WHERE a.id=? FOR UPDATE",
      )
      .get(id);
    if (!event)
      throw new HttpError(
        400,
        "This activity has no restorable content snapshot.",
      );
    if (!definitions.some(d => d.id === event.target)) throw new HttpError(409, "This content was reorganized into section editors. Review the current section before making changes.");
    if (event.undone_by)
      throw new HttpError(409, "This change has already been undone.");
    const row = await db()
      .prepare("SELECT version,draft FROM documents WHERE id=? FOR UPDATE")
      .get(String(event.target));
    if (!row || row.version !== event.after_version)
      throw new HttpError(
        409,
        "Newer edits exist. Use revision history to review them before restoring content.",
      );
    const before = JSON.parse(String(event.before_state));
    await db()
      .prepare(
        "INSERT INTO revisions (document_id,data,actor,action) VALUES (?,?,?,?)",
      )
      .run(String(event.target), String(row.draft), actor, "Before undo");
    await db()
      .prepare(
        "UPDATE documents SET draft=?,published=?,published_at=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      )
      .run(
        JSON.stringify(before.draft),
        before.published === null ? null : JSON.stringify(before.published),
        before.publishedAt ?? null,
        String(event.target),
      );
    const undo = await audit(
      actor,
      "Undid content change",
      String(event.target),
    );
    await db()
      .prepare(
        "INSERT INTO activity_changes (audit_id,before_state,after_state,after_version) VALUES (?,?,?,?)",
      )
      .run(
        undo.insertId,
        String(event.after_state),
        String(event.before_state),
        Number(row.version) + 1,
      );
    await db()
      .prepare("UPDATE activity_changes SET undone_by=? WHERE audit_id=?")
      .run(undo.insertId, id);
    return { ok: true };
  });
}
