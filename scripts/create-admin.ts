import { initializeDatabase, closeDatabase } from "../src/db";
import { createInterface } from "node:readline/promises";
import { randomBytes } from "node:crypto";
import { createAdmin } from "../src/auth";
const args = process.argv.slice(2);
const rl = createInterface({ input: process.stdin, output: process.stdout });
async function main() {
  try {
    await initializeDatabase();
    const email = args[0] || (await rl.question("Admin email: "));
    const name = args[1] || (await rl.question("Admin name: "));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name.trim())
      throw new Error("Enter a valid email and name.");
    const password =
      process.env.CMS_ADMIN_PASSWORD || randomBytes(18).toString("base64url");
    await createAdmin(email, name, password);
    console.log(`Created owner account: ${email}`);
    if (!process.env.CMS_ADMIN_PASSWORD)
      console.log(
        `Temporary password (save this now): ${password}\nChange it in Admin → Settings after signing in.`,
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    rl.close();
    await closeDatabase();
  }
}
void main();
