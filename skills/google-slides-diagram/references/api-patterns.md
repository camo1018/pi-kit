# MCP and Google API patterns

These are known-good patterns, not substitutes for discovering the current
MCP schemas. Call tools through `mcp` or `mcpScript`. Read results from
`result.data.structuredContent` only after checking `result.ok`.

## Tool map

| Operation | Tool |
|---|---|
| Doc title, parent folder, and owners | `gdrive_get_file_metadata` |
| Doc revision | `gdrive_get_doc_version` |
| Tab order and text | `gdrive_list_tabs`, `gdrive_get_tab_content` |
| Heading anchors | `gdrive_get_doc_structure` |
| Table/image anchors | `gdrive_get_table_structure`, `gdrive_list_doc_images` |
| Editable companion | `gdrive_create_presentation` |
| Slide revision, geometry, and IDs | `gdrive_get_presentation_structure` |
| Native diagram elements | `gdrive_batch_update_presentation` |
| PNG rendering | `gdrive_get_slide_thumbnail` |
| Targeted Doc paragraphs | `gdrive_apply_doc_edits` |
| Named styles and source hyperlinks | `gdrive_apply_doc_formatting` |
| PNG insertion | `gdrive_insert_inline_images` |
| Stored image verification | `gdrive_list_doc_images`, `gdrive_get_doc_image` |
| Final semantic structure | `gdrive_export_doc_at_revision` |
| Scope-preservation check | `gdrive_diff_doc_revisions` |

## Current limitations

The inline-image tool inspected in October 2026 has no `tab_id` in its input
or in its underlying `InsertInlineImageRequest.Location`. It targets the first
Doc tab. Other Doc text/table tools do support tab IDs. This is a tool gap,
not a conclusion that Google Docs itself cannot insert into secondary tabs.

Rediscover the schema at execution time. For a first-tab destination, insert
at the intended location, not automatically at the top. If the intended
secondary tab is unsupported, return the editable Slides link in chat for
manual placement and leave the Doc unchanged. Do not relocate the image or
source link to the first tab, another section, or another tab. Skip all Doc
text, formatting, source-link, and image writes, including placeholder
paragraphs. Do not ask for another placement confirmation or require tab
reordering. If secondary-tab targeting is supported, use the intended
destination. Honor explicit contrary instructions; never silently change tab
order. Runtime write approvals apply.

Image insertion needs an already-fetchable HTTPS image URL. A fresh
Google Slides thumbnail is suitable and requires no third-party rendering or
hosting. Do not publish internal content or alter sharing to obtain a URL.
Google Docs limits image URLs to 2 KB; long data URLs are not a workaround.

## Valid native shape request

`shapeProperties.outline` uses **`outlineFill.solidFill`**, not a direct
`outline.solidFill`. The latter fails request validation. The following
requests assume a real current slide ID `p` and a fresh object ID.

```json
[
  {
    "createShape": {
      "objectId": "diagram_node",
      "shapeType": "ROUND_RECTANGLE",
      "elementProperties": {
        "pageObjectId": "p",
        "size": {
          "width": { "magnitude": 150, "unit": "PT" },
          "height": { "magnitude": 72, "unit": "PT" }
        },
        "transform": {
          "scaleX": 1,
          "scaleY": 1,
          "shearX": 0,
          "shearY": 0,
          "translateX": 24,
          "translateY": 84,
          "unit": "PT"
        }
      }
    }
  },
  {
    "updateShapeProperties": {
      "objectId": "diagram_node",
      "shapeProperties": {
        "shapeBackgroundFill": {
          "solidFill": {
            "color": {
              "rgbColor": { "red": 0.91, "green": 0.96, "blue": 0.94 }
            },
            "alpha": 1
          }
        },
        "outline": {
          "outlineFill": {
            "solidFill": {
              "color": {
                "rgbColor": { "red": 0.55, "green": 0.76, "blue": 0.65 }
              },
              "alpha": 1
            }
          },
          "weight": { "magnitude": 1, "unit": "PT" }
        },
        "contentAlignment": "MIDDLE"
      },
      "fields": "shapeBackgroundFill,outline,contentAlignment"
    }
  },
  {
    "insertText": {
      "objectId": "diagram_node",
      "insertionIndex": 0,
      "text": "Stage title\nShort explanatory detail"
    }
  },
  {
    "updateTextStyle": {
      "objectId": "diagram_node",
      "textRange": { "type": "ALL" },
      "style": {
        "fontSize": { "magnitude": 11, "unit": "PT" },
        "foregroundColor": {
          "opaqueColor": {
            "rgbColor": { "red": 0.09, "green": 0.19, "blue": 0.27 }
          }
        }
      },
      "fields": "fontSize,foregroundColor"
    }
  }
]
```

Use a fixed-range text-style request for intentional title emphasis and a
paragraph-style request for alignment. Body and title sizes should be adapted
for legibility. Do not transfer Slides typography overrides to the Doc.

## Valid native arrow request

Horizontal and vertical lines can have zero height or width respectively.
Leftward lines use positive width and a negative `scaleX`, with the transform
translation placed at the starting endpoint. `endArrow` follows the resulting
line direction. Keep the affine transform invertible.

```json
[
  {
    "createLine": {
      "objectId": "diagram_arrow",
      "lineCategory": "STRAIGHT",
      "elementProperties": {
        "pageObjectId": "p",
        "size": {
          "width": { "magnitude": 24, "unit": "PT" },
          "height": { "magnitude": 0, "unit": "PT" }
        },
        "transform": {
          "scaleX": 1,
          "scaleY": 1,
          "shearX": 0,
          "shearY": 0,
          "translateX": 174,
          "translateY": 120,
          "unit": "PT"
        }
      }
    }
  },
  {
    "updateLineProperties": {
      "objectId": "diagram_arrow",
      "lineProperties": {
        "lineFill": {
          "solidFill": {
            "color": {
              "rgbColor": { "red": 0.27, "green": 0.40, "blue": 0.49 }
            },
            "alpha": 1
          }
        },
        "weight": { "magnitude": 1.4, "unit": "PT" },
        "endArrow": "FILL_ARROW"
      },
      "fields": "lineFill,weight,endArrow"
    }
  }
]
```

Native arrow lines are editable but are not automatically attached connectors.
Only claim automatic movement with nodes when verified connection fields are
set and the behavior has been checked.

## Slide writes and recovery

`gdrive_batch_update_presentation` takes the raw Google Slides v1 requests,
not snake-case request keys. Pass `required_revision_id` from the latest
structure. At most 100 requests / 2 MB fit in one call; reread the structure
between batches.

Creation can return title/subtitle placeholders despite describing a blank
slide. Inspect the returned objects rather than assuming emptiness. When
using speaker notes, obtain the actual `speaker_notes_object_id` from the
structure. Do not delete slide-layout or master objects.

After an invalid request, inspect the slide before retrying. After a timeout,
check whether objects already exist; a repeated `createShape` with the same
object ID is not an idempotent replay.

## Doc text and formatting

Run the Doc edit examples below only when image insertion supports the intended
target tab. For an unsupported tab, return the durable Slides link in chat and
leave the Doc untouched; do not prepare image paragraphs or source links.

Doc indices are 1-based UTF-16 units. Slide text indices are 0-based. Never
mix the two.

For newly inserted verified text, a paragraph's index is `1 + offset` only
when the preceding content has no omitted structural objects. Otherwise use
Doc heading/table/image anchors and verify the local mapping.

```javascript
const edit = {
  insert_text: {
    index: insertionIndex,
    text: "\nEditable source: Google Slides architecture diagram\n\n",
  },
};
const linkOp = {
  start_index: sourceLabelStart,
  end_index: sourceLabelEnd,
  text_style: { link_url: editableSlideUrl },
};
const bodyOp = {
  start_index: insertedParagraphStart,
  end_index: insertedParagraphEnd,
  paragraph_style: { named_style_type: "NORMAL_TEXT" },
};
```

That leading newline provides an empty image paragraph. Format the inserted
paragraphs before adding an inline object, including every inserted blank
image/spacer paragraph, and exclude the existing title from formatting ranges.
For a block inserted at index `i`, the exclusive end is `i + block.length`,
not `block.length`. Omitting the final spacer newline can leave an empty TITLE
paragraph (`# ` in the export). Inspect and normalize that inserted paragraph
only; do not restyle the original title. Native text insertion can inherit the
neighboring title's style unless new paragraphs receive body style.

Current image call shape, for the approved first-tab destination:

```javascript
const args = {
  file_id: docId,
  file_name: currentDocTitle,
  inserts: [{
    index: imageParagraphIndex,
    image_url: freshThumbnailUrl,
    width_pt: figureWidth,
    height_pt: figureWidth * thumbnailHeight / thumbnailWidth,
  }],
};
```

Each formatting op sets exactly one of `text_style`, `paragraph_style`, or
`bullets`. The source uses `text_style.link_url`. After the image is added,
its inline object occupies a content index even when plain-text reads omit it.
Recompute downstream ranges; do not reuse pre-insertion offsets.

## Verification

For unsupported tab placement, verify the Slides source and render only; skip
Doc writes and the embedding-specific checks below. State that the Doc was
unchanged and manual placement is needed.

- `get_presentation_structure`: nodes are shapes, edges are lines, and titles
  agree with the rendered output. The source is not one full-slide image.
- `get_slide_thumbnail`: inspect actual text fit, geometry, arrows, and legend.
- `list_doc_images`: verify the stored object, target tab, insertion paragraph,
  dimensions, and aspect ratio. A successful source-link write is not evidence
  of image insertion.
- Exported Markdown: verify headings, native lists, source hyperlink, and no
  empty named headings. Do not use Markdown to prove typography or image
  placement.
- Final revision diff: only the authorized figure/source additions or updates
  should differ. Preserve chips and handmade wording outside that scope.
