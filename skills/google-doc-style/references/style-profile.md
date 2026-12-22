# Preferred Google Docs style profile

The target document's native styles and the user's saved Google Docs defaults
determine appearance; do not apply hardcoded typography presets. Preserve
handmade formatting unless a reset or restyle is requested.

## Visual hierarchy

| Element | Google Docs style |
|---|---|
| Overview document title | `TITLE` |
| Visible title in other tabs | `HEADING_1` |
| Major section inside a tab | `HEADING_2` |
| Subsection, phase, or deliverable | `HEADING_3` |
| Nested milestone such as D8a/D8b | `HEADING_4` |
| Body | `NORMAL_TEXT` |
| Link | Real `link_url`; inherit hyperlink appearance |

Each tab behaves like a chapter: the visible tab title owns the first heading
level, and content beneath it starts at Heading 2.

### Typography inheritance gotcha

Named paragraph styles and direct character formatting are separate. A Heading
2 paragraph can still carry explicit font, size, color or weight overrides;
reapplying `HEADING_2` alone does not prove that those overrides were cleared.
Inserted text can inherit them too. Use native named styles without blanket
character presets, reserving direct bold/italic for intentional emphasis.

Follow `../SKILL.md` for rich-style inspection, tool reset limitations and
heading-only manual repair. Account-wide saved defaults are distinct from a
document's current styles. Markdown and heading summaries cannot verify exact
fonts, colors or inheritance; do not label a new explicit preset as inheritance.

## Preferred document shape

For a substantial technical proposal:

- **Overview**: title, top matter, executive summary, mission, rationale,
  alignment questions, and initial workflows. Prefer native status, person,
  and date chips in top matter when they are already present.
- **Architecture & Boundaries**: system model, source and consumer boundaries,
  ownership, security/privacy, and design principles.
- **Deliverables**: customer-facing releases followed by implementation
  milestones and acceptance criteria.
- **Roadmap & Operating Model**: assumptions, staged sequence, scorecard,
  capacity, operating cadence, first decisions, and references.

Use fewer tabs for shorter documents. Avoid tabs that repeat the same content
for different labels. Plain-text API reads can omit status and date chip values,
so preserve apparently blank top-matter fields unless their rich content has
been verified.

## Heading-to-content spacing

- Do not insert an empty paragraph between a title/heading and its first body
  paragraph, list, or child heading. Apply this across every tab and level.
- Keep the heading and following content in distinct paragraphs: one newline,
  not two, in generated text.
- Preserve normal spacing between body paragraphs and sections; do not globally
  strip blank lines or zero paragraph-style spacing.
- Removing separators can change Google Docs' named heading styles or inherit
  the following list's bullets. Verify and restore the original level/emphasis,
  and ensure body paragraphs and lists have not become headings.
- Markdown's normal blank lines around headings are not proof of empty Doc
  paragraphs. Check physical spacing using current tab text/structure.

## List behavior

- Use native numbered lists for ordered questions, principles, workflows,
  releases, and planning decisions.
- Use native bullets for unordered questions or parallel facts.
- Remove blank paragraphs between list items.
- Restart each independent numbered list at 1.
- Keep IDs such as `D0`, `D8a`, and `TICKET-123` as visible text.

## Repeated milestone structure

For implementation milestones, use a `HEADING_3` title and bold lead labels in
normal paragraphs. Use the native `HEADING_4` style for a nested milestone such
as D8a/D8b; do not add blanket bold/italic overrides to the heading:

- **Planning window:** relative timing and commitment status.
- **Starting point:** existing capability to adopt or verify.
- **Remaining gap:** work not supplied by the starting point.
- **First consumer and dependencies:** named workflow and partner needs.
- **Acceptance:** observable completion and negative-path tests.

This structure is easier to review than a large table when milestone text is
long. Use a table only when cells can remain short.

## Tone and density

- Lead with the customer outcome before implementation detail.
- Distinguish proposed ownership from completed transfers.
- Distinguish a design, merged code, deployed capability, and validated
  production behavior.
- State non-goals and uncertainty directly.
- Keep one idea per paragraph and use headings for navigation.
- Prefer concrete acceptance criteria over adjective-heavy claims.
