import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
const data = resolve(".mysql/data");
if (!existsSync(data)) {
  console.error(
    "This command starts the preconfigured local MySQL instance. See README.md to configure MySQL on another machine.",
  );
  process.exit(1);
}
const binary = process.env.MYSQLD_BIN || "/usr/local/mysql/bin/mysqld";
const child = spawn(
  binary,
  [
    "--no-defaults",
    `--datadir=${data}`,
    "--port=3307",
    "--bind-address=127.0.0.1",
    "--socket=/private/tmp/oravella-mysql.sock",
    `--pid-file=${resolve(".mysql/mysql.pid")}`,
    `--log-error=${resolve(".mysql/mysql.log")}`,
    "--mysqlx=OFF",
    "--max-allowed-packet=32M",
  ],
  { stdio: "inherit" },
);
child.on("error", (e) => {
  console.error(e.message);
  process.exitCode = 1;
});
child.on("close", (code) => {
  process.exitCode = code ?? 1;
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => child.kill(signal));
