# Side chat

Branch the current session at its current leaf (respecting `/tree` position),
register it as a `session-workers` child under the current session, and switch
directly into it.

## Usage

- Press `ctrl+shift+b` or run `/side`.
- Clones the current session at its current leaf, inherits the parent's model
  and inbox group with `wake: false`, nests it under the parent in `/inbox`,
  and switches straight into the new session so you can start typing.
