import { buildVerification } from "./verification-build.mjs";

// The child processes import the built package. Rebuilding it inside a test
// removes dist while other workers may still be loading it.
export default async function prepareProcessFixtures() {
  await buildVerification({ packages: ["@reserbase/testing"] });
}
