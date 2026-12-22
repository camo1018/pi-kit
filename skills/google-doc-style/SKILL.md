---
name: google-doc-style
description: >
  Create, edit, reorganize, and format Google Docs directly through gdrive
  using clean document structure and rich-text conventions. Use whenever
  modifying a Google Doc, including tabs, headings, metadata, links, bullets,
  numbered lists, proposals, tech specs, and roadmaps. Do not use for
  copy-paste-only markdown drafts.
---

# Google Doc style

Use this skill with the `google-drive` skill. `google-drive` explains the
available MCP operations; this skill defines the preferred presentation,
editing workflow, and validation.

Read `references/style-profile.md` when making a new document, restructuring a
large document, or calibrating an existing document to this style.

## Relationship to other skills

- Use `google-drive` for direct reads and writes.
- When the user wants copy-pasteable content without modifying the source
  document, output Markdown directly instead of writing through Drive.
- If the user invokes a separate writing-style skill, combine its writing
  guidance with these Google Docs presentation rules. Do not introduce a
  numbered heading scheme unless the user asks for that style.

## Read before writing

For every direct Google Docs edit:

1. Read document metadata and the current revision.
2. List all tabs, then read every tab affected by the request.
3. Read open comments when the task is a review or substantive rewrite.
4. Export the latest document as Markdown when auditing heading hierarchy,
   links, or native lists.
5. Preserve handmade edits. Never reconstruct a current tab from remembered
   content or an earlier chat response.
6. Recheck the revision before a large write. If it changed during the task,
   reread the affected tabs before editing.

Plain-text reads do not faithfully render every Google Docs smart chip. A
status dropdown or date chip may appear as an empty value after its label, and
some people chips may render only their display text. Treat apparently blank
top matter as "possibly a chip," not as missing content. Preserve the paragraph
unless the user asks to replace it or a visual/rich-structure check confirms it
is truly empty.

Prefer targeted `gdrive_apply_doc_edits` operations. Rewrite a whole tab only
when the user asks for a structural rewrite or the existing structure makes
surgical edits less safe. Verify every write by rereading it.

## Preferred document organization

### Overview tab

Use a concise first tab containing:

- The document title.
- Compact top matter when applicable: `Status`, `Proposed owner` or `Owner`,
  and `Last updated`.
- Executive summary and mission.
- Why the work matters.
- The decisions or questions requiring alignment.
- The first concrete customer workflows or recommendation.

Keep detailed architecture, milestones, and operating plans out of Overview
when they have their own tabs.

### Additional tabs

Use native Google Docs tabs when a long document has distinct reading paths.
The preferred proposal pattern is:

1. **Overview**
2. **Architecture & Boundaries**
3. **Deliverables**
4. **Roadmap & Operating Model**

This is a pattern, not a mandatory template. Create a tab only when it has a
coherent audience or purpose. Move content instead of duplicating it across
tabs. Give each tab a visible title matching or clearly reflecting its tab
name.

## Rich-text profile

Use the target document's native named paragraph styles and the user's saved
Google Docs defaults, not hardcoded typography presets. Preserve existing
handmade formatting unless the user requests a reset or restyle. Do not number
headings unless the user explicitly asks for numbered sections.

The structural hierarchy is:

- Overview document title: `TITLE`.
- Other visible tab titles: `HEADING_1`.
- Major sections inside a tab: `HEADING_2`.
- Subsections, phases, and deliverables: `HEADING_3`.
- Nested milestones such as D8a/D8b: `HEADING_4`.
- Body: `NORMAL_TEXT`.

Let those named styles determine appearance. Use direct bold/italic only for
intentional inline emphasis or an explicitly requested treatment, not as a
blanket heading preset. Links must have real `link_url` values; preserve or
inherit the document's hyperlink appearance rather than forcing a custom color.

Do not promote every major section to `HEADING_1`; reserve that level for the
visible tab title. The hierarchy should make each tab a self-contained chapter.

### Named styles versus direct formatting

Google Docs separates paragraph styles (`named_style_type`, such as
`HEADING_2`) from direct character formatting (`text_style`, such as font
family, font size, color, bold and italic). Two paragraphs can both be Heading 2
but look different because direct overrides remain. Merely reapplying a named
style must not be assumed to clear them.

For new content, set the appropriate named style without layering generic font,
size, color or weight overrides on top. Inserted/replaced text can inherit old
character overrides, so named-style assignment alone is not proof of a visual
match. Inspect rich styles or rendered output when available; plain text,
heading summaries and Markdown cannot verify exact typography or inheritance.

The user's account-wide saved defaults are distinct from the styles already
attached to a document. They can be applied in the Docs UI through
**Format → Paragraph styles → Options → Use my default styles**. Do not assume
an API tool can read or apply those account preferences, or that applying them
necessarily removes every direct override.

When repairing a mismatch:

- Check the current tool schema for rich-style inspection and explicit reset
  support. If supported, clear only the unwanted overrides on affected ranges,
  leaving the correct named styles and intentional formatting intact.
- If the tool only sets style values and cannot reset them, say so. Do not guess
  replacement font values, call another hardcoded override "inheritance", or
  claim that the mismatch was fixed from heading-level checks alone.
- No DOCX export is required merely to use native styles. A tool's inability to
  clear overrides is a separate limitation from needing a custom-style sample.
- If manual repair is necessary, identify the affected headings and their
  intended levels. Select only each heading's text, use **Format → Clear
  formatting** (⌘ + \\ on Mac), then reapply its native heading style. Recheck
  the level afterward; clearing formatting can change it.
- Never recommend a whole-document clear-formatting reset for a heading-only
  mismatch. Preserve body emphasis, links, lists, smart chips and diagrams.

Use no more than four heading levels unless the document genuinely needs a
deeper technical hierarchy. **Do not insert empty paragraphs between a heading
and its first paragraph, list, or child heading.** This applies to titles and
all heading levels across every tab. Keep the heading and following content in
separate paragraphs, but with no blank paragraph between them. In generated
text, use one newline after a heading, not two.

Preserve ordinary spacing between body paragraphs and sections. Do not remove
all blank lines globally or force paragraph-style spacing to zero just to remove
an empty paragraph.

## Native lists, not typed markers

Use Google Docs' built-in bullets and numbering. Never leave literal list
markers such as `•`, `- `, `1. `, or `2. ` at paragraph starts in a directly
edited Google Doc.

Apply these formatting presets:

- Bullets: `BULLET_DISC_CIRCLE_SQUARE`.
- Numbering: `NUMBERED_DECIMAL_ALPHA_ROMAN`.

Before applying native list formatting:

1. Remove typed markers from each item.
2. Remove blank paragraphs between items that belong to one list.
3. Apply the native list preset over the complete contiguous paragraph range.
4. Verify that each independent numbered list restarts at 1.

Keep semantic identifiers such as `D0`, `D8a`, ticket IDs, or version labels in
the text. They are names, not list markers.

Use lists for parallel questions, decisions, principles, workflows, and short
steps. Keep explanatory prose as prose; do not turn the whole document into
bullets.

## Voice and framing

Use a neutral, collaborative engineering voice. Human and readable does not
mean personal or directive.

- Keep headings objective and descriptive: `Objective`, `Recommended approach`,
  or `Validation and rollout`, not `What I want to change` or command-like
  headings such as `Keep the finding, keep the gap`.
- Avoid singular first-person framing (`I`, `my`, `I recommend`). Present the
  proposal as shared engineering work rather than an author's personal desire.
- Prefer collaborative recommendations: `We should treat this as a warning`,
  not `Treat this as a warning`; `We should use...`, not `Use...`. Use
  `We could...` when describing alternatives rather than recommendations.
- Do not mechanically prepend `We should` to every sentence. Combine related
  guidance and use declarative explanations so the prose stays natural.
- Keep facts, system responsibilities and hard requirements declarative and
  precise. Preserve `must` / `must not` for genuine constraints; do not soften
  policy or safety requirements merely to change the voice.
- Keep concrete examples, trade-offs and open questions, without turning the
  document into either a personal narrative or a list of orders to the reader.

When combining with another writing-style reference, keep these collaborative
voice preferences unless the user asks otherwise.

## Content presentation

- Keep paragraphs focused and readable. Two to four sentences is a useful
  default, not a hard limit.
- Use bold lead labels such as **Planning window:** or **Acceptance:** inside a
  deliverable when they make repeated structure easier to scan.
- Use native numbering for ordered decisions and phases.
- Use native bullets for unordered questions, facts, or responsibilities.
- Use tables only when rows and columns make comparison materially easier.
- Make uncertainty explicit in the text rather than hiding it through vague
  formatting.
- Preserve the user's terminology, capitalization, and handmade wording unless
  the requested edit requires changing them.

## Safe Google Docs editing workflow

### Targeted text changes

Use exact, case-sensitive replacements where possible. Assert that each anchor
occurs exactly once before writing. Reread and verify that the old text is gone
and the replacement is present.

### Index-based edits and formatting

Google Docs uses 1-based UTF-16 content indices. Exported plain text does not
always map one-to-one to those indices, especially in the first tab or around
smart chips and structural elements.

- Use `gdrive_get_doc_structure` heading ranges as anchors.
- When deriving an index from `gdrive_get_tab_content`, calculate and validate
  the offset against a nearby heading in the same tab.
- For newly inserted, verified plain text, calculate ranges from that exact
  string before applying formatting.
- Pass `tab_id` explicitly for every non-first-tab operation.
- Apply index-mutating edits from the highest index downward, or rely on
  `gdrive_apply_doc_edits` to reorder them.

Do not reset an entire tab to `NORMAL_TEXT` unless intentionally restyling the
whole tab. A blanket reset can destroy handmade formatting.

### Removing blank paragraphs after headings

1. Read the current tab text and export Markdown to inventory actual named
   headings, levels, emphasis, and list membership before editing.
2. Remove only empty paragraphs immediately after those headings. Keep the
   heading's terminating paragraph break and the following content intact.
   Do not treat every short or bold line as a heading.
3. Reread after the change. Google Docs can drop or change named heading styles,
   or inherit the following list's bullets, when separators are replaced or
   deleted. Text-only verification is not sufficient.
4. If styling changed, restore the affected heading's original named level and
   emphasis and remove unintended bullets from the heading only. Check that the
   following body paragraph remains body text.
5. Match complete heading paragraphs when locating ranges. Never use the first
   substring occurrence of a short name such as `API` or `Data Platform`,
   which may occur earlier in body text. Validate UTF-16 indices against current
   structural anchors, especially around smart chips.
6. Export again and compare heading hierarchy, emphasis, native lists, links,
   and metadata with the baseline. Confirm no empty paragraphs remain directly
   after headings and ordinary body spacing is unchanged.

Markdown exporters normally put blank lines around headings even when the Doc
has no empty paragraph there. Use current tab text/structure to check physical
blank paragraphs, and Markdown export to validate semantic formatting.

### Large rewrites

For a whole-tab rewrite:

1. Read and retain the exact current tab text.
2. Build the complete replacement from that current truth.
3. Replace the tab content in one controlled operation.
4. Reread and assert exact content before formatting.
5. Apply native named paragraph styles, links, and native lists. Add direct text
   formatting only for intentional emphasis or an explicitly requested restyle.
6. Reread again and export Markdown for final validation.

## Validation checklist

After editing, verify all of the following that apply:

- The document title and visible title agree.
- Tab names and visible tab titles agree.
- Heading hierarchy is logical and uses named styles.
- No generic direct typography overrides conflict with the document's native
  styles. Distinguish verified heading levels from verified visual appearance;
  report inspection/reset limitations instead of claiming an unverified match.
- No empty paragraphs separate headings from their following content. After
  spacing edits, heading levels/emphasis and body/list styles still match the
  intended hierarchy; ordinary body spacing is preserved.
- Native lists are used; no literal list markers remain.
- Independent numbered lists restart at 1.
- Semantic labels such as D0-D9 remain unchanged.
- Links are real hyperlinks and point to the intended sources.
- Top matter is preserved. If plain text shows a blank status, owner, or date,
  check for a smart chip rather than overwriting it.
- Content is not duplicated across tabs.
- No user wording or formatting outside the requested scope changed.
- The final revision was reread successfully.

Use `gdrive_export_doc_at_revision` with `revision_id="latest"` as a structural
check. In exported Markdown:

- Native numbered items appear as `1.`, `2.`, and so on.
- Manually typed numbers are escaped, for example `1\.`.
- Native bullets appear as Markdown list items.
- Named heading styles appear as Markdown headings.

If validation finds a mismatch, stop and inspect the current document before
issuing another write. Never stack speculative fixes on top of an unverified
write.
