import { readFileSync } from "node:fs";
import mysql, { type PoolConnection, type RowDataPacket } from "mysql2/promise";
import { AsyncLocalStorage } from "node:async_hooks";
import definitions from "./definitions.json";
import sectionMap from "./section-map.json";
import legacyDefaults from "./legacy-section-defaults.json";
const scope = new AsyncLocalStorage<PoolConnection>();
let pool: mysql.Pool | undefined;
function getPool() {
  if (pool) return pool;
  pool = mysql.createPool({
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || 3307),
    user: process.env.MYSQL_USER || "oravella",
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE || "oravella",
    waitForConnections: true,
    connectionLimit: 10,
    charset: "utf8mb4",
    dateStrings: true,
    timezone: "Z",
    ...(process.env.MYSQL_SERVER_PUBLIC_KEY
      ? { serverPublicKey: readFileSync(process.env.MYSQL_SERVER_PUBLIC_KEY) }
      : {}),
    ...(process.env.MYSQL_SSL === "true"
      ? { ssl: { rejectUnauthorized: true } }
      : {}),
  });
  pool.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00'");
  });
  return pool;
}
export function db() {
  return {
    prepare(sql: string) {
      return {
        async all(
          ...args: (string | number | boolean | Buffer | null)[]
        ): Promise<Record<string, unknown>[]> {
          const [rows] = await (scope.getStore() ?? getPool()).execute(
            sql,
            args,
          );
          return rows as RowDataPacket[];
        },
        async get(
          ...args: (string | number | boolean | Buffer | null)[]
        ): Promise<Record<string, unknown> | undefined> {
          const [rows] = await (scope.getStore() ?? getPool()).execute(
            sql,
            args,
          );
          return (rows as RowDataPacket[])[0];
        },
        async run(...args: (string | number | boolean | Buffer | null)[]) {
          const [result] = await (scope.getStore() ?? getPool()).execute(
            sql,
            args,
          );
          return result as mysql.ResultSetHeader;
        },
      };
    },
  };
}
export async function transaction<T>(fn: () => Promise<T>): Promise<T> {
  if (scope.getStore()) return fn();
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const result = await scope.run(connection, fn);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
let initialized: Promise<void> | undefined;
export function initializeDatabase() {
  return (initialized ??= migrate().catch((error) => {
    initialized = undefined;
    throw error;
  }));
}
async function migrate() {
  const schemas = [
    `CREATE TABLE IF NOT EXISTS users (id VARCHAR(36) PRIMARY KEY, email VARCHAR(254) NOT NULL UNIQUE, name VARCHAR(100) NOT NULL, password_hash VARCHAR(200) NOT NULL, role ENUM('owner','editor') NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS sessions (token_hash CHAR(64) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, csrf CHAR(64) NOT NULL, expires_at BIGINT NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS documents (id VARCHAR(150) PRIMARY KEY, title VARCHAR(200) NOT NULL, group_name VARCHAR(100) NOT NULL, kind VARCHAR(20) NOT NULL, draft LONGTEXT NOT NULL, published LONGTEXT, version INT NOT NULL DEFAULT 1, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, published_at DATETIME)`,
    `CREATE TABLE IF NOT EXISTS revisions (id BIGINT PRIMARY KEY AUTO_INCREMENT, document_id VARCHAR(150) NOT NULL, data LONGTEXT NOT NULL, actor VARCHAR(254) NOT NULL, action VARCHAR(100) NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX revision_document(document_id,id), FOREIGN KEY(document_id) REFERENCES documents(id))`,
    `CREATE TABLE IF NOT EXISTS media (id VARCHAR(36) PRIMARY KEY, name VARCHAR(150) NOT NULL, alt VARCHAR(500) NOT NULL, mime VARCHAR(60) NOT NULL, size INT NOT NULL, width INT NOT NULL, height INT NOT NULL, bytes LONGBLOB NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS audit (id BIGINT PRIMARY KEY AUTO_INCREMENT, actor VARCHAR(254) NOT NULL, action VARCHAR(100) NOT NULL, target VARCHAR(254) NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    "CREATE TABLE IF NOT EXISTS rate_limits (`key` VARCHAR(320) PRIMARY KEY, count INT NOT NULL, reset_at BIGINT NOT NULL)",
    `CREATE TABLE IF NOT EXISTS inquiries (id VARCHAR(36) PRIMARY KEY, name VARCHAR(100) NOT NULL, phone VARCHAR(25) NOT NULL, email VARCHAR(254) NOT NULL, service VARCHAR(150) NOT NULL, date VARCHAR(50) NOT NULL, time VARCHAR(50) NOT NULL, message TEXT NOT NULL, status ENUM('new','contacted','confirmed','closed') NOT NULL DEFAULT 'new', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  ];
  schemas.push(
    `CREATE TABLE IF NOT EXISTS activity_changes (audit_id BIGINT PRIMARY KEY, before_state LONGTEXT NOT NULL, after_state LONGTEXT NOT NULL, after_version INT NOT NULL, undone_by BIGINT NULL, FOREIGN KEY(audit_id) REFERENCES audit(id) ON DELETE CASCADE)`,
  );
  for (const sql of schemas) await getPool().query(sql);
  await transaction(async () => {
    for (const item of definitions) {
      const mapping = sectionMap.find((section) => section.id === item.id);
      const buildSection = async (column: "draft" | "published") => {
        const result = structuredClone(item.data) as Record<string, unknown>;
        const readLegacy = async (id: string) => {
          const row = await db()
            .prepare(`SELECT ${column} AS data FROM documents WHERE id=?`)
            .get(id);
          return row
            ? row.data === null
              ? null
              : JSON.parse(String(row.data))
            : (legacyDefaults as Record<string, unknown>)[id];
        };
        if (!mapping) return item.data;
        for (const source of mapping.sources) {
          const value = await readLegacy(source.document);
          if (value === null && column === "published") return null;
          if (value !== undefined)
            result[source.key] = source.fields
              ? Object.fromEntries(
                  source.fields.map((key) => [key, value[key]]),
                )
              : value;
        }
        if (item.id === "layout/footer-settings") {
          const site = await readLegacy("SITE");
          const copy = await readLegacy("layout/Footer");
          if (column === "published" && (!site || !copy)) return null;
          const media = await readLegacy("MEDIA");
          result.brand = {
            logoImage: media.logo,
            altText: copy.alt1,
            name: copy.text2,
            locationLine: copy.text3,
            tagline: site.tagline,
            watermark: copy.text10,
            copyrightText: copy.text11.trim(),
          };
          result.contact = {
            address: site.address,
            phone: copy.text6,
            whatsapp: copy.text7,
            email: site.email,
          };
          result.socialLinks = [
            {
              label: site.instagramHandle,
              href: site.instagram,
              enabled: true,
            },
          ];
          result.openingHours = await readLegacy("layout/Footer/FOOTER_HOURS");
          result.headings = {
            explore: copy.text4,
            contact: copy.text5,
            follow: copy.text8,
            hours: copy.text9,
          };
          return result;
        }
        const banners = await readLegacy("PAGE_BANNERS");
        if (
          item.id.endsWith("/hero") &&
          ["bridal", "about", "contact"].includes(mapping.page)
        )
          result.image = banners[mapping.page];
        if (item.id === "section/about/interlude")
          result.image = (await readLegacy("MEDIA")).salonChandelier;
        if (item.id === "section/contact/details")
          result.details = await readLegacy("SITE");
        if (item.id.endsWith("/atelier")) {
          const configs = await readLegacy("PRE_FOOTER_BY_ROUTE");
          const config =
            configs?.["/" + mapping.page] ??
            (await readLegacy("PRE_FOOTER_DEFAULT"));
          result.eyebrow = config.eyebrow;
          result.quote = config.quote;
          result.image =
            banners[config.imageKey === "home" ? "about" : config.imageKey];
        }
        return result;
      };
      // Existing sections are never overwritten by startup migration.
      const existing = mapping
        ? await db()
            .prepare(
              "SELECT draft,published FROM documents WHERE id=? FOR UPDATE",
            )
            .get(item.id)
        : undefined;
      if (existing) {
        const draft = JSON.parse(String(existing.draft));
        const live =
          existing.published === null
            ? null
            : JSON.parse(String(existing.published));
        let renamed = false;
        if (item.id === "layout/footer-settings") {
          for (const value of [draft, live]) {
            if (value?.brand && "logoAlt" in value.brand) {
              value.brand.altText ??= value.brand.logoAlt;
              delete value.brand.logoAlt;
              renamed = true;
            }
          }
        }
        const missing = Object.keys(item.data).filter(
          (key) => !(key in draft) || (live !== null && !(key in live)),
        );
        if (missing.length || renamed) {
          const defaults = (await buildSection("draft")) as Record<
            string,
            unknown
          >;
          const liveDefaults = (await buildSection("published")) as Record<
            string,
            unknown
          > | null;
          for (const key of missing) {
            if (!(key in draft)) draft[key] = defaults[key];
            if (live !== null && !(key in live))
              live[key] = liveDefaults?.[key] ?? defaults[key];
          }
          await db()
            .prepare(
              "UPDATE documents SET draft=?,published=?,version=version+1 WHERE id=?",
            )
            .run(
              JSON.stringify(draft),
              live === null ? null : JSON.stringify(live),
              item.id,
            );
        }
        continue;
      }
      const value = JSON.stringify(await buildSection("draft"));
      const published = await buildSection("published");
      await db()
        .prepare(
          "INSERT IGNORE INTO documents (id,title,group_name,kind,draft,published,published_at) VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP)",
        )
        .run(
          item.id,
          item.title,
          item.group,
          item.kind,
          value,
          published === null ? null : JSON.stringify(published),
        );
    }
  });
}
export async function audit(actor: string, action: string, target: string) {
  return await db()
    .prepare("INSERT INTO audit (actor,action,target) VALUES (?,?,?)")
    .run(actor, action, target);
}
export async function closeDatabase() {
  if (pool) await pool.end();
  pool = undefined;
  initialized = undefined;
}
