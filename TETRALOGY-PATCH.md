# Tetralogy memory fork notes

Base: upstream `dsh-plastic-memory` 0.2.0 (KKL08/dsh-plastic-memory).
Fork version: `0.2.0-tetralogy.1`.

## Changes

1. Trusted secretary writer
   Subagent sessions whose session header has `agentPreset: "secretary"` are treated as root memory writers (`lib/tools/subagent-gate.js`, `lib/cordis-host-session.js`). They can save all memory types directly and do not create pending delegated records. Other subagents keep the upstream read-only/pending rules.

2. Language split
   - Model-facing text is Persian: built-in memory type labels and guidance, save tool description, snapshot instructions, evidence guidance, freshness labels, tool outputs, and checkup prompts. Memory content itself stays in the user's conversation language.
   - Interface text is English: memory page, buttons, settings, status/error messages, and maintenance UI.
   - UI card parsers were updated to match the Persian save/update/forget/global-confirm result lines.
   - Remaining Chinese in the source is limited to code comments and language-specific regex logic that is not shown to the user or model.

3. All other upstream behavior and storage format remain unchanged.

## Maintenance

Pinned to 0.2.0. When rebasing on a newer upstream release, re-apply the trusted-secretary gate patch and the localization changes; keep the Tetralogy package version line updated. Do not commit build artifacts or local deployment paths to this repository.
