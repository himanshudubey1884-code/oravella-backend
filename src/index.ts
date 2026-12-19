import express from "express";
import { Readable } from "node:stream";
import { handleApi } from "./api";
import { initializeDatabase, closeDatabase } from "./db";
const app = express();
app.disable("x-powered-by");
app.get("/health", async (_req, res) => {
  try {
    await initializeDatabase();
    res.json({ status: "ok", service: "oravella-api", database: "mysql" });
  } catch {
    res.status(503).json({ status: "unavailable" });
  }
});
app.use("/api/cms", async (req, res) => {
  try {
    const origin = process.env.CMS_ORIGIN || "http://127.0.0.1:5173";
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers))
      if (value)
        headers.set(key, Array.isArray(value) ? value.join(",") : value);
    const hasBody = !["GET", "HEAD"].includes(req.method);
    const request = new Request(new URL(req.originalUrl, origin), {
      method: req.method,
      headers,
      ...(hasBody
        ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }
        : {}),
    } as RequestInit);
    const response = await handleApi(request);
    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res
      .status(500)
      .json({ error: "The server could not complete this request." });
  }
});
app.use((_req, res) => res.status(404).json({ error: "Not found." }));
async function main() {
  await initializeDatabase();
  const server = app.listen(
    Number(process.env.PORT || 4000),
    process.env.HOST || "127.0.0.1",
    () =>
      console.log(
        `Oravella API listening on http://127.0.0.1:${process.env.PORT || 4000}`,
      ),
  );
  const stop = () =>
    server.close(() => {
      void closeDatabase().then(() => process.exit(0));
    });
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
void main().catch((error) => {
  console.error("Backend startup failed:", error.message);
  process.exit(1);
});
