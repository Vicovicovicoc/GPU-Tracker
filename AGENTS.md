<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->

## Rules
- Read `import.meta.env.VITE_*` with dot notation only; generated files using bracket access are normalized by the `normalize-supabase-client-env` pre-plugin in `vite.config.ts`. Why: Vite/OXC `define` skips bracket access, leaving production values undefined.
- Keep listing parsing and store-health diagnosis in pure modules shared by ingestion and tests; failed or incomplete pages must never reconcile missing stock.
- Persist versioned diagnostic counts in the existing store-status text field to avoid changing historical data or requiring schema changes.
- Schema changes go through the Lovable migration tool only, never by pasting SQL into the SQL editor: hand-run SQL leaves no history row, so the recorded file is replayed later and fails on objects that already exist. Hand-applied files (0002, 0003) stay neutralised; their objects are restored by the later repair migration.
