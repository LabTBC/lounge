import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const workflowPath = resolve(root, ".github/workflows/verify-and-deploy.yml");
const smokePath = resolve(root, "scripts/smoke-cloudflare-pilot.sh");
const runbookPath = resolve(root, "docs/deploy-runbook.md");
const failures: string[] = [];

function expect(condition: boolean, message: string) {
  if (!condition) failures.push(message);
}

function readRequired(path: string) {
  expect(existsSync(path), `missing ${path.replace(`${root}/`, "")}`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

const workflow = readRequired(workflowPath);
const smoke = readRequired(smokePath);
const runbook = readRequired(runbookPath);
const validateStart = workflow.indexOf("  validate:\n");
const deployStart = workflow.indexOf("\n  deploy:\n");
const validateJob = validateStart >= 0 && deployStart > validateStart ? workflow.slice(validateStart, deployStart) : "";
const deployJob = deployStart >= 0 ? workflow.slice(deployStart) : "";

expect(/^\s*pull_request:\s*$/m.test(workflow), "workflow must validate pull requests");
expect(/push:\s*\n\s+branches: \[main\]/.test(workflow), "workflow must run after a push to main");
expect(!workflow.includes("pull_request_target"), "untrusted pull requests must not receive privileged workflow context");
expect(validateJob.length > 0, "workflow must have a validate job before deployment");
expect(deployJob.length > 0, "workflow must have a deploy job");

for (const command of ["bun run check:workflows", "bun test", "bun run test:cloudflare", "bun run build"]) {
  expect(validateJob.includes(command), `validate job must run ${command}`);
}
expect(!validateJob.includes("CLOUDFLARE_"), "validate job must not receive Cloudflare credentials");

expect(deployJob.includes("needs: validate"), "deploy job must wait for validation");
expect(
  /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/.test(deployJob),
  "deploy job must run only for main pushes",
);
expect(/environment:\s*\n\s+name: production/.test(deployJob), "deploy job must use the protected production environment");
expect(deployJob.includes("group: lounge-pilot-production"), "deployments must use one concurrency group");
expect(deployJob.includes("cancel-in-progress: false"), "an active deployment must never be cancelled");
expect(deployJob.includes("CLOUDFLARE_API_TOKEN"), "deploy job must use the environment-scoped Cloudflare token");
expect(deployJob.includes("CLOUDFLARE_ACCOUNT_ID"), "deploy job must use the environment-scoped account ID");
expect(
  deployJob.includes("d1 migrations apply lounge-pilot --remote --env pilot --force"),
  "deploy job must apply pending remote D1 migrations before deployment",
);
expect(
  deployJob.includes("deploy --env pilot --keep-vars --strict"),
  "deploy job must preserve dashboard variables and reject conflicting remote changes",
);
expect(deployJob.includes("bash scripts/smoke-cloudflare-pilot.sh"), "deploy job must run production smoke checks");

const actionReferences = [...workflow.matchAll(/^\s*uses:\s+([^\s#]+)/gm)].map((match) => match[1]);
expect(actionReferences.length >= 2, "workflow must use pinned setup actions");
for (const reference of actionReferences) {
  expect(/@[0-9a-f]{40}$/.test(reference), `action reference must be pinned to a full commit SHA: ${reference}`);
}

for (const fragment of ["/", "/v1/public/rooms", "/mcp", "www-authenticate: Bearer realm=\"OAuth\""]) {
  expect(smoke.includes(fragment), `smoke check must verify ${fragment}`);
}
expect(smoke.includes("curl --fail"), "smoke check must fail on unhealthy public endpoints");
expect(!smoke.includes("CLOUDFLARE_API_TOKEN"), "smoke check must not handle deployment credentials");

for (const fragment of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "rollback", "branch protection"]) {
  expect(runbook.includes(fragment), `runbook must document ${fragment}`);
}

if (failures.length > 0) {
  console.error("Workflow policy check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Workflow policy check passed.");
