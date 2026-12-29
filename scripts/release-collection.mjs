import { writeFile } from "node:fs/promises";

// Snapshot every case before execution, including cases outside the name filter.
export default class ReleaseCollection {
  collected = [];

  onTestModuleCollected(module) {
    for (const test of module.children.allTests()) {
      this.collected.push({ file: module.moduleId, name: test.fullName });
    }
  }

  async onTestRunEnd() {
    await writeFile(process.env.RESERBASE_RELEASE_COLLECTION, JSON.stringify(this.collected), {
      flag: "wx", mode: 0o600,
    });
  }
}
