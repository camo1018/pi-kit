---
name: google-slides-diagram
description: >
  Create architecture and workflow diagrams in Google Slides with editable
  native shapes and arrows. Embed a PNG and source link in a Google Doc only
  when the intended location is supported; otherwise return the Slides link
  for manual placement without changing the Doc. Use for diagram requests in
  design docs, flowcharts, system architecture, or converting an existing
  diagram into an editable Slides source.
---

# Google Slides diagrams

Default deliverable: **an editable Google Slides diagram and its source
link**. Also embed a rendered PNG and source link in the Doc when the tool
supports the intended location. The Slides source uses native text, shapes,
and arrow lines, not a flattened image. An embedded PNG is a snapshot; it does
not update automatically when the source changes.

## Placement preference

Insert the PNG and editable source link at the **intended location on the
first tab** when that is where the diagram belongs. Do not move it to the top
just because image insertion is supported there.

If the intended location is on a secondary tab and the image tool cannot target
that tab, **return the editable Slides link in chat and leave the Doc
unchanged**. The user will insert the diagram themselves. Do not put the image
or source link at the top of the first tab, in another section, or in another
tab as a fallback. Do not add placeholder paragraphs or a source-only link to
the Doc.

Do not ask for placement confirmation again or make the user reorder tabs.
If the tool supports the intended secondary-tab destination, insert there
normally. Honor explicit contrary instructions in the current request;
runtime write approvals still apply.

Use `../google-drive/SKILL.md` for the MCP connection and
`../google-doc-style/SKILL.md` for Doc editing conventions. Read
`references/api-patterns.md` before building or embedding the diagram. Resolve
these paths against this skill directory.

## Safety and scope

- Use the `gdrive` MCP tools. Discover current schemas before unfamiliar calls.
  Do not bypass approvals or switch to ad hoc Google credentials/raw REST.
- A diagram request authorizes creating its editable companion. It does not
  authorize publishing either file, changing sharing, or rewriting the Doc.
- Do not send internal architecture to external rendering or hosting services.
  A Google-generated slide thumbnail can be fetched by Docs without publishing
  the presentation or uploading an image to a third-party host.
- Preserve handmade content, styling, smart chips, and existing diagrams.
  Remove a prior diagram only when replacement/removal is authorized.
- Treat claimed architecture and arrows as assertions: distinguish existing
  capabilities, proposed integration, required inputs, and failure paths.
  Do not make an unresolved design look deployed or validated.

## Workflow

### Read and choose the destination

1. Read the Doc metadata, revision, tabs, and the affected tab's current text.
   Export Markdown to inventory headings, lists, and links. Inspect tables and
   images when modifying an existing diagram. Read comments for review work.
2. Locate the intended diagram section and tab using current content and
   structural anchors. Do not reconstruct a tab from remembered text.
3. Discover whether `gdrive_insert_inline_images` supports tab targeting.
   Check the actual schema; a remembered `tab_id` is not proof of support.
4. If the intended location is on the first tab, insert at that location,
   not automatically at the top. If an intended secondary tab is unsupported,
   return the editable Slides link in chat for manual placement and leave the
   Doc unchanged. Skip all Doc text, formatting, source-link, and image writes.
   Do not pause for another placement confirmation. If secondary-tab targeting
   is supported, use the intended location instead.
5. Recheck the actual first tab immediately before a first-tab-only insertion.
   Do not pass an unsupported/ignored `tab_id` and hope it works.

When the intended location is supported, do not substitute a native Docs table
or a source-only link for a requested image. For an unsupported tab, source-only
handoff in chat is the intended result. If access or another safety constraint
prevents embedding, provide the editable source and state what is still needed.

### Plan the diagram

- Extract a small set of nodes, directed edges, auxiliary inputs, and exception
  branches from the current document. Use the user's terminology.
- Use a consistent reading direction. A two-row serpentine pipeline works for
  roughly eight stages; use lanes or a different layout for other systems.
- Give each node a short title and one or two concise detail lines. Keep labels
  legible at the eventual Doc image width, not merely in full-screen Slides.
- Distinguish existing/proposed/supporting elements with a restrained palette
  and a visible legend. Do not rely on color alone; retain labels and arrows.
- Keep arrows out of labels. Include critical non-success paths where omission
  would imply unsupported certainty or unsafe behavior.
- Prefer one slide per coherent diagram. Do not create a presentation deck when
  a single architecture canvas suffices.

### Build the editable Slides source

1. Create a companion presentation in an approved folder, normally the Doc's
   parent. If the destination is unclear, ask. Same folder does not guarantee
   identical direct sharing or ownership; verify accessible source metadata
   and do not claim identical permissions without evidence.
2. Use a title such as `<Doc title> — Architecture Diagram`. Retain the returned
   presentation and slide IDs for recovery; do not hardcode example IDs.
3. Read `gdrive_get_presentation_structure` for dimensions, revision, element
   IDs, and any placeholders. Delete only known unused template placeholders,
   never existing user-authored elements.
4. Build nodes as native shapes and text, and edges as native arrow lines with
   `gdrive_batch_update_presentation`. These remain editable. Attached
   connectors that automatically follow moved nodes require separate verified
   connection support; do not promise that behavior for coordinate-only lines.
5. Guard each write with the current `required_revision_id`. Use at most 100
   requests and 2 MB per batch. Reread the structure after each successful
   batch and use its new revision for the next one.
6. Check every result before dependent actions. After a validation failure or
   ambiguous timeout, inspect the slide before correcting/retrying; do not
   duplicate the presentation or stack speculative fixes.

Put the originating Doc link and any important interpretation limits in the
slide's speaker notes. Provide a durable editable link:

```text
https://docs.google.com/presentation/d/<file_id>/edit#slide=id.<slide_id>
```

### Render and inspect

1. Call `gdrive_get_slide_thumbnail` with `size="LARGE"` and
   `include_data=true` for visual inspection.
2. Check text clipping, overlaps, arrow directions, margins, legend, and diagram
   agreement with the Doc. Inspect both native structure and rendered output.
3. Make targeted fixes if needed, then render again.
4. If embedding at a supported location, obtain a fresh Google-generated
   `content_url` immediately before insertion. It is temporary, not the
   editable source link. Do not log/store its signed parameters as durable
   documentation.

### Embed the PNG and source link

Run this section only when the image tool supports the intended target tab.
Otherwise return the durable editable Slides link in chat, leave the Doc
unchanged, and let the user handle placement. Do not insert preparatory text,
formatting, or source links into the Doc before checking this condition.

1. Recheck the Doc revision and affected content. Reread if either changed.
   Preserve smart-chip metadata even when plain text renders values as blank.
2. Insert a dedicated empty image paragraph and a nearby body paragraph:
   `Editable source: Google Slides architecture diagram`.
3. Apply native `NORMAL_TEXT` to the inserted paragraphs, then add a real
   `link_url` to the source label. Do not overwrite adjacent headings or apply
   whole-tab typography changes. Center the figure if appropriate.
4. Call `gdrive_insert_inline_images` with the fresh thumbnail URL and the
   verified insertion index. Use a width that fits the page, preserve the
   thumbnail's aspect ratio, and keep the URL under the Docs 2 KB limit.
   Recheck tab order before first-tab-only insertion.
5. Inspect `gdrive_list_doc_images` for the new object, its actual tab,
   paragraph index, and dimensions. Use `gdrive_get_doc_image` when visual
   confirmation of the stored image is needed. Do not infer embedding from
   Markdown alone.
6. Reread and export the final Doc. Verify source hyperlink, heading hierarchy,
   native lists, and no empty paragraphs immediately after headings. Compare
   revisions to ensure no unrelated content was changed.

Google Docs indices count UTF-16 units and inline objects. Plain text can omit
images, tables, and smart chips. Use heading/table/image structural ranges as
anchors, especially after insertion; do not reuse old downstream indices.

## Updates and completion

For updates, reuse the linked Slides source unless the user requests a new
one. Read its latest structure/revision, preserve handmade edits, render and
verify the update, and replace only the authorized old image/reference when
the intended tab is supported. If it is unsupported, update the Slides source
only and leave the Doc untouched; tell the user that any existing embedded PNG
still needs manual refresh.

Report the editable Slides link and whether the PNG was embedded at the
intended location. For an unsupported tab, state that the Doc was unchanged
and the user can insert the diagram manually. Never say an image was pasted
when only a source link was provided.
