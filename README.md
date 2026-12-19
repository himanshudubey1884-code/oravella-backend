# Oravella backend

Node.js + Express + MySQL. See the root README for setup, login, backups and deployment.

- `npm run dev`: API on port 4000; reads `.env`.
- `npm run build` / `npm start`: compile and run the Node API.
- `npm run admin -- email@example.com "Name"`: create an owner.
- `npm test`: integration tests using `oravella_test`.

API entry point: `src/index.ts`. CMS endpoints are under `/api/cms`. The schema and idempotent seed initialization are in `src/db.ts`; schema changes should use additive, versioned migrations before production deployment.
