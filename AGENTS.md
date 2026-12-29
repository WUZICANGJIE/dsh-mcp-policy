# MCP Policy

Target the latest DSH Web release in both default PTC and Native modes. Check the final model-facing SDK text as well as native tool declarations. Edit `src/` and run `npm run build` to regenerate `dist/`.

- Keep original text by default. Apply overrides to the intended server and tool only. Preserve ambiguous registrations, schemas, results, permissions and tool calls. Test registered tools and on-demand catalogs separately.
- Keep writes owner-only and profile-scoped. Never log credentials, prompt text or raw errors. Use local fixtures, not real accounts.
- Keep the settings panel on native DSH controls. Update Chinese and English labels and both READMEs together. Keep setup short and preserve the limitations.

## Verification

Run `npm ci --ignore-scripts`, `npm test` and `npm pack --ignore-scripts`. Check the archive against `.github/workflows/publish.yml`. Reproduce failures first. Measure performance on the same catalog before and after a change. Prefer clear, maintainable code over smaller diffs or faster benchmarks. Skip optimizations that require new cache invalidation, private host APIs or extra lifecycle state.

Test fresh install and hot update on a running disposable host. Save a rule, verify the model-facing text and tool call, then restart and check persistence. Reset to the original text.

## Releases

For small runtime changes, run `npm version patch --no-git-tag-version` to update both manifests. No release for docs or tests alone. Never push, tag, publish or change a live installation without explicit approval. The matching `vX.Y.Z` tag triggers npm publication.
