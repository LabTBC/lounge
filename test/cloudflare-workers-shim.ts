// Plain `bun test` cannot resolve the workerd-only module `cloudflare:workers`,
// which @cloudflare/workers-oauth-provider imports for WorkerEntrypoint.
// Contract tests drive the provider through ordinary fetch calls, so a stub
// class is enough; the wrangler runtime serves the real module in production
// and in `bun run test:cloudflare`.
Bun.plugin({
  name: "cloudflare-workers-stub",
  setup(build) {
    build.module("cloudflare:workers", () => ({
      exports: { WorkerEntrypoint: class WorkerEntrypoint {} },
      loader: "object",
    }));
  },
});
