import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { resolve } from "node:path";
mkdirSync("backups", { recursive: true, mode: 0o700 });
const target = resolve(
  `backups/oravella-${new Date().toISOString().replaceAll(":", "-")}.sql`,
);
const output = createWriteStream(target, { mode: 0o600 });
const child = spawn(
  process.env.MYSQLDUMP_BIN || "mysqldump",
  [
    ...(process.env.MYSQL_SERVER_PUBLIC_KEY
      ? ["--server-public-key-path=" + process.env.MYSQL_SERVER_PUBLIC_KEY]
      : []),
    "--single-transaction",
    "--no-tablespaces",
    "--hex-blob",
    "-h",
    process.env.MYSQL_HOST || "127.0.0.1",
    "-P",
    process.env.MYSQL_PORT || "3307",
    "-u",
    process.env.MYSQL_USER || "oravella",
    process.env.MYSQL_DATABASE || "oravella",
  ],
  {
    env: { ...process.env, MYSQL_PWD: process.env.MYSQL_PASSWORD },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
child.stdout.pipe(output);
child.on("error", (e) => {
  console.error(e.message);
  process.exitCode = 1;
});
child.on("close", (code) => {
  if (code) {
    console.error("Backup failed.");
    process.exitCode = 1;
  } else console.log(`MySQL backup saved: ${target}`);
});
