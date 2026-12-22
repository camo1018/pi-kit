# Tool workflow

Use the gdrive MCP tools, not raw Google REST requests or ad hoc credentials.
Discover schemas through `mcp({describe: ...})` before unfamiliar calls. For
several calls with logic between them, use `mcpScript`; for a single call, use
`mcp`. Check each call's success before a dependent action.

## Read and map

| Operation | Inputs / useful output |
|---|---|
| `gdrive_get_file_metadata` | `file_id`; name and metadata |
| `gdrive_get_doc_version` | `file_id`; revision and modified time |
| `gdrive_list_tabs` | `file_id`; tab IDs and titles |
| `gdrive_get_tab_content` | `file_id`, `tab_id`; current text |
| `gdrive_get_doc_structure` | `file_id`; heading ranges |
| `gdrive_list_file_comments` | `file_id`, `page_size`, optional `page_token` |
| `gdrive_export_doc_at_revision` | `file_id`, `revision_id: "latest"` |
| `gdrive_list_doc_images` | `file_id`, optional `tab_id`; image IDs/locations |

Read structured results where available. Do not emit both the text envelope
and structured copy of large documents; it doubles output and causes truncation.
Save a bounded working ledger or emit the relevant excerpts instead.

Example: summarize comment anchors without losing thread identity.

```javascript
const file_id = "<document-id>";
let page_token;
do {
  const args = { file_id, page_size: 100 };
  if (page_token) args.page_token = page_token;
  const r = await tools.call("gdrive_list_file_comments", args);
  if (!r.ok) throw Error(JSON.stringify(r.error));
  const page = r.data.structuredContent;
  for (const c of page.comments ?? []) {
    if (c.deleted || c.resolved) continue;
    emit({
      id: c.id,
      author: c.author.display_name,
      comment: c.content,
      quote: c.quoted_file_content?.value,
      anchor: c.anchor,
      replies: c.replies,
    });
  }
  page_token = page.next_page_token;
} while (page_token);
```

An anchor is not a range. Match `quote` to the affected tab and surrounding
section. `get_doc_structure` may summarize only the first tab; never apply its
indices to another tab without validating that scope.

## Targeted edits

`gdrive_apply_doc_edits` takes `file_id`, `tab_id`, and `edits`.
Each edit sets exactly one operation; omit unused keys, rather than sending
null placeholders.

```javascript
const edit = {
  replace_all_text: {
    find: "<unique exact passage from the latest read>",
    replace: "<verified correction>",
    match_case: true,
  },
};
```

Assert unique matches, compare revisions, apply edits, then reread. A revision
recheck is not an atomic lock. Use a native revision guard if the available tool
supports one; otherwise keep the read/write interval short and verify afterward.

For `gdrive_apply_doc_formatting`, each operation sets exactly one of
`text_style`, `paragraph_style`, or `bullets`. Use real `link_url` values.
Derive fresh ranges after text changes. Google Docs indices count UTF-16 code
units and structural elements; plain text omits some images and smart chips.

## Replies

`gdrive_manage_file_comment` takes `file_id`, `action`, and the relevant IDs.
For a new thread reply, use `action: "reply"`, `comment_id`, and `content`.
For an existing agent reply, add `reply_id` and use `action: "update_reply"`.

```javascript
const content = "[ai] Corrected: <answer and change>.\n\nSource: <URL>";
const r = await tools.call("gdrive_manage_file_comment", {
  file_id: "<document-id>",
  action: "reply",
  comment_id: "<original-thread-id>",
  content,
});
if (!r.ok) throw Error(JSON.stringify(r.error));
emit(r.data.structuredContent);
```

A successful reply does not close its thread. Close only when the user has
requested it. Re-list comments after posting to verify the prefix, reply ID,
content, and thread status. On an ambiguous timeout, inspect the thread before
retrying; author identity alone does not identify agent work.

## Authorized closure

For a completed original comment confirmed to belong to the user, use
`action: "delete"` instead of `action: "resolve"`. Verify the correction and
`[ai] ` reply first, then delete the original thread by its `comment_id`, not
just the agent's `reply_id`. Deleting the thread removes its replies too.

```javascript
const r = await tools.call("gdrive_manage_file_comment", {
  file_id: "<document-id>",
  action: "delete",
  comment_id: "<confirmed-user-original-thread-id>",
});
if (!r.ok) throw Error(JSON.stringify(r.error));
emit(r.data.structuredContent);
```

Re-list all comment pages and confirm that the thread is absent from the
non-deleted listing or marked deleted. For another reviewer's thread, use
`action: "resolve"` only when closure was explicitly requested. If original
ownership or completion is uncertain, ask before deleting. Reading or replying
alone does not authorize either closure operation.

## Completion summary

Report the document link, the important corrections, and any unresolved items.
For example: "Updated the evidence-selection and screening passages, clarified
current versus proposed integration, and replied to all three comments with
[ai] attribution. Threads remain open."
