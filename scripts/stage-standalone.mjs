import { statSync } from "node:fs";
import { cp } from "node:fs/promises";

await cp(".next/static", ".next/standalone/.next/static", { recursive: true });
const publicDirectory = statSync("public", { throwIfNoEntry: false });
if (publicDirectory?.isDirectory()) {
  await cp("public", ".next/standalone/public", { recursive: true });
}
