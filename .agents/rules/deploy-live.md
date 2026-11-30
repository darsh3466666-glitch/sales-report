---
trigger: always_on
description: Automatically build, commit, and push UI/code changes to GitHub (main and gh-pages) so the live report stays in sync.
---

## Live Deployment Synchronization

This project serves its live web report from GitHub Pages (`gh-pages` branch, generated from `dist/`).
The background daemon (`sales_watcher.py`) ONLY auto-commits and pushes the 4 JSON data files (`sales_data.json`, `cashflow_data.json`, `cashflow_config.json`, `inventory_data.json`) — it does NOT commit or deploy changes in `src/`, `public/inventory-app/`, `scripts/`, or `dist/`.

Rules whenever you modify any code, UI, build, or extractor file (`src/**`, `public/inventory-app/**`, `scripts/**`, `index.html`, `vite.config*.ts`) in this workspace (unless the user explicitly asks NOT to push/deploy):
1. If an extractor script changed (e.g. `scripts/extract_inventory.py`, `scripts/extract_cashflow.py`), run it first so `public/*.json` reflects the latest schema and data.
2. Run `npm run build` (`vite build --config vite.config.spa.ts && node scripts/post_build.js`) to regenerate `dist/` and `dist/version.json`.
3. Verify the build and modified targets (syntax/typecheck/tests).
4. Stage and commit the modified source files, updated `public/` files, and rebuilt `dist/` files, then run `git push origin main`.
   - Note: `.git/hooks/pre-push` automatically syncs `HEAD:dist` to `origin/gh-pages` when `main` is pushed — verify `[pre-push] Syncing dist/ to gh-pages...` succeeds (do not leave local edits or a rebuilt `dist/` unpushed).
5. Confirm live propagation on `https://darsh3466666-glitch.github.io/sales-report/version.json` matches `dist/version.json`.
