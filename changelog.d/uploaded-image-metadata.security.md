- **Uploaded images are stored without location or camera metadata**: this covers JPEG, PNG,
  WebP and GIF task attachments and the workspace logo. Image quality, color profile,
  animation and orientation are kept. An incomplete or damaged image is refused with `400`
  (`attachment_image_unreadable`). The new `strip_image_metadata` command applies the same
  rules to images already in storage; it is a dry run unless you pass `--commit`. See
  [Image metadata](https://docs.trueppm.com/administration/attachment-policy/#image-metadata).
