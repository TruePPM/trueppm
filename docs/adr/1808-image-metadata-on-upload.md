# ADR-1808: Uploaded images are stored without location or camera metadata

## Status

Accepted (2027-01-01). Proposed by the implementer; the choices a maintainer may want to
revisit are marked below.

## Context

Two columns store uploaded files: `TaskAttachment.file` and `Workspace.logo`. Both accept
images. A viewer needs the compressed picture, its color information and its orientation.
It does not need where, when or with what the picture was taken.

## Decision

1. **A container-level cleaner, no new dependency.** `core/image_metadata.py` walks the
   segments of a JPEG, PNG, WebP or GIF and copies an allow-list of them. It never decodes
   pixels, so there is no quality loss and no image codec handles uploaded bytes. Pillow was
   rejected: it would add a native decoder for untrusted input, and re-encoding a JPEG loses
   quality.
2. **Allow-list, not deny-list.** A segment type nobody has heard of is dropped.
3. **Orientation and the color profile are kept.** The orientation is written to a new Exif
   block that holds nothing else.
4. **The format comes from the bytes**, never from the file name or the declared type.
5. **An image that cannot be followed to its end is refused** with `400`
   (`attachment_image_unreadable`). Storing it unchanged would skip the cleaning without
   telling anyone. *Revisit if users report refusals of pictures that a browser shows.*
6. **Work is bounded.** Reads go through one forward-moving 1 MiB window, large outputs spool
   to disk, and a file with more than 500,000 segments is refused.
7. **Other formats are stored as uploaded.** HEIC, AVIF and TIFF address their data by absolute
   offset, so a segment cannot be removed without rewriting the file. None is in the default
   allow-list. PDF and Office documents are documents, not images. *Revisit if HEIC becomes a
   default type.*
8. **Stored files are changed only by an operator.** `manage.py strip_image_metadata` applies the
   same cleaner to files already in storage. It is a dry run by default. An automatic backfill
   on upgrade was rejected: it rewrites user files without being asked, and it reads the whole
   bucket during a deploy.

## Consequences

- `file_size` is the size of the stored file and can be smaller than the upload.
- HDR gain maps and depth maps are separate images inside the file and are removed. The
  standard picture is unchanged.
- The cleaner does not decode, so bytes hidden inside the compressed image data, and text
  inside a color profile, stay.
- A new file column fails `test_every_stored_upload_field_is_accounted_for` until its write path
  is classified.
