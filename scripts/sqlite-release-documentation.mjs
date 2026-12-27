import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function assertSQLiteDeploymentDocumentation(directory) {
  const readme = await readFile(join(directory, "README.md"), "utf8");
  assert(/SQLite[^\n]*single-node/u.test(readme), "SQLite single-node supported deployment is not documented");
}
