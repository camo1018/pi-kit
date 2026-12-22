---
name: google-drive
description: Access Google Drive via the gdrive MCP server — search, read, create, copy, comment on, and edit Docs/Sheets/Slides. Use when the user wants to search Drive, read/edit documents or spreadsheets, copy templates, review comments, or diff doc revisions.
---

# Google Drive (MCP)

Use a `gdrive` MCP server configured in `~/.pi/agent/mcp-adapter.json` via
`pi-mcp-adapter`. Tools are `gdrive_<name>`; list all available tools with
`mcp({ server: "gdrive" })`.

File IDs come from URLs: `docs.google.com/document/d/<FILE_ID>/...`.

## Read (no approval)

| Need | Tool |
|------|------|
| Search / list | `gdrive_list_files {query?}` (Drive search syntax, e.g. `name contains 'Roadmap'`, `fullText contains 'x'`) |
| Read whole file (Docs→text, Sheets→CSV) | `gdrive_get_file {file_id}` |
| Metadata | `gdrive_get_file_metadata {file_id}` |
| Doc outline / tabs | `gdrive_get_doc_structure`, `gdrive_list_tabs`, `gdrive_get_tab_content {file_id, tab_id}` |
| Sheet ranges | `gdrive_get_sheet_structure`, `gdrive_read_cells {file_id, ranges}` (tab-qualified A1, e.g. `Sheet1!A1:D20`) |
| Comments | `gdrive_list_file_comments {file_id}` |
| Revisions | `gdrive_get_doc_version`, `gdrive_diff_doc_revisions`, `gdrive_export_doc_at_revision` |
| Slides | `gdrive_get_presentation_structure`, `gdrive_review_presentation` |

## Write (approval-gated — only on explicit request)

`create_document|spreadsheet|presentation|folder`, `update_document`,
`apply_doc_edits`, `update_cells`, `append_rows`, `batch_update_cells`,
`copy_*`, `manage_file_comment`, `import_*`, etc. Prefer read-then-targeted-edit
(`get_doc_structure` → `apply_doc_edits`) over rewriting whole docs.

## Direct Google Docs editing and formatting

Before directly creating, editing, reorganizing, or formatting a Google Doc,
read `../google-doc-style/SKILL.md`. It contains the preferred tab layout,
heading hierarchy, rich-text profile, native-list rules, safe index workflow,
and post-write validation checklist.

When the user wants copy-pasteable content without a direct Drive write, return
Markdown directly instead of modifying the Doc. Do not apply literal Markdown
list markers to a Google Doc being edited through the Docs API; use native
bullets and numbering.

## Architecture and workflow diagrams

Read `../google-slides-diagram/SKILL.md` when creating diagrams for Docs or
editable Google Slides architecture sources. The default is an embedded PNG
plus a nearby editable source link, using native Slides shapes and arrows.
It covers rendering checks and the first-tab-only image insertion fallback.

## Addressing document review comments

Read `../gdoc-comment-address/SKILL.md` when asked to address or respond to
Google Docs feedback. It covers quoted-text anchors, claim verification,
targeted edits, `[ai]` reply disclosure, and leaving threads open by default.

## Errors

- "OAuth is required" → complete OAuth for your `gdrive` MCP server (e.g.
  `mcp({ action: "auth-start", server: "gdrive" })` or your server's auth flow).
