import { randomBytes } from "node:crypto";
import { writeFileSync, existsSync } from "node:fs";
import { initializeDatabase, closeDatabase, db } from "../src/db";
import { createAdmin } from "../src/auth";
async function main() {
  await initializeDatabase();
  const email = "admin@oravella.local";
  if (!(await db().prepare("SELECT id FROM users WHERE email=?").get(email))) {
    const password = randomBytes(18).toString("base64url");
    await createAdmin(email, "Orvella Admin", password);
    writeFileSync(
      ".credentials.local.json",
      JSON.stringify({ email, password }, null, 2) + "\n",
      { mode: 0o600 },
    );
    console.log(
      "Local owner created. Credentials saved privately in backend/.credentials.local.json",
    );
  }
  await closeDatabase();
}
void main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
