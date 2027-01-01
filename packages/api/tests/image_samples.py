"""Small real images, plain and with metadata, for tests that upload a picture.

Each picture is 24x16 with a different color in each quarter, so a wrong orientation is
visible. The JPEG and WebP streams were written by cjpeg and cwebp; the PNG and GIF are
built here. ``GPS`` and ``CAMERA`` are the byte strings a cleaned file must not contain.
"""

from __future__ import annotations

import base64
import struct
import zlib

GPS = b"37 deg 48 min 30 N GPS-MARKER"
CAMERA = b"CameraCorp Model X serial 0042"
PRIVATE = (GPS, CAMERA)

#: Progressive: several scans, with Huffman tables between them.
JPEG_PROGRESSIVE = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZG"
    "NywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09P"
    "T09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCAAQABgDASIAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAA"
    "AAQGAgX/xAAWAQEBAQAAAAAAAAAAAAAAAAADAgT/2gAMAwEAAhADEAAAAUsdF3NU+Vo5/wD/xAAXEAADAQAAAAAA"
    "AAAAAAAAAAAAARAE/9oACAEBAAEFAh3PP//EABkRAAIDAQAAAAAAAAAAAAAAAAATAQQREv/aAAgBAwEBPwGb74Xz"
    "mij/xAAeEQABAQkAAAAAAAAAAAAAAAAAAQIDERITFWKh4f/aAAgBAgEBPwFl/RWeBeMN8P/EABYQAAMAAAAAAAAA"
    "AAAAAAAAAAIQIP/aAAgBAQAGPwKCX//EABcQAQADAAAAAAAAAAAAAAAAABAAQcH/2gAIAQEAAT8hlXI//9oADAMB"
    "AAIAAwAAABD43//EABsRAAIBBQAAAAAAAAAAAAAAAAARMQEhUXGR/9oACAEDAQE/EO0DcXhUwbn/xAAaEQEAAQUA"
    "AAAAAAAAAAAAAAARIRAxQVFh/9oACAECAQE/ECZjCXju6B//xAAXEAADAQAAAAAAAAAAAAAAAAAQIIHw/9oACAEB"
    "AAE/EEsKP//Z"
)

#: Baseline with a restart marker after every block.
JPEG_RESTART = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZG"
    "NywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09P"
    "T09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAQABgDASIAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAA"
    "AAUGAwf/xAAaEAEAAQUAAAAAAAAAAAAAAAAAAwZCRILB/8QAFgEBAQEAAAAAAAAAAAAAAAAAAwIF/8QAJhEAAAMF"
    "CAMAAAAAAAAAAAAAABEUAQIDEjEEBRMWIUFRYWOi4v/dAAQAAf/aAAwDAQACEQMRAD8ATMZ7VEdU7ka9Z0K3I32R"
    "5TLYyrp3yEfv5e6nw5ZtzOmtCZwP/9CbDrYHnDw+3yISdj//2Q=="
)

WEBP_LOSSY = base64.b64decode(
    "UklGRloAAABXRUJQVlA4IE4AAACwAwCdASoYABAALplotFoiqCgoCACYS1AE6XQBlf+4AAm7EbUSIgD+yzuGYn01"
    "U/QlV/0XxPbw9y4DsD/+k1+X/qxDL/lyz+4Z5gqgAAA="
)


def exif(orientation: int | None = 6) -> bytes:
    """An Exif TIFF block with a camera model, an optional orientation, and GPS text."""
    entries = []
    data_at = 8 + 2 + 12 * (3 if orientation else 2) + 4
    entries.append(struct.pack("<HHII", 0x0110, 2, len(CAMERA), data_at))
    if orientation:
        entries.append(struct.pack("<HHIHH", 0x0112, 3, 1, orientation, 0))
    entries.append(struct.pack("<HHII", 0x8825, 4, 1, data_at + len(CAMERA)))
    directory = struct.pack("<H", len(entries)) + b"".join(entries) + b"\x00" * 4
    return b"II*\x00" + struct.pack("<I", 8) + directory + CAMERA + GPS


def jpeg_segment(code: int, payload: bytes) -> bytes:
    return struct.pack(">BBH", 0xFF, code, len(payload) + 2) + payload


def jpeg_with_metadata(base: bytes = JPEG_PROGRESSIVE, orientation: int | None = 6) -> bytes:
    """``base`` with Exif, XMP, extended XMP, IPTC, MPF, a comment, and trailing data."""
    after_jfif = 2 + 2 + struct.unpack(">H", base[4:6])[0]
    extra = b"".join(
        [
            jpeg_segment(0xE1, b"Exif\x00\x00" + exif(orientation)),
            jpeg_segment(0xE1, b"http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta>" + GPS),
            jpeg_segment(0xE1, b"http://ns.adobe.com/xmp/extension/\x00" + GPS),
            jpeg_segment(0xED, b"Photoshop 3.0\x008BIM" + CAMERA),
            jpeg_segment(0xE2, b"MPF\x00" + CAMERA),
            jpeg_segment(0xEB, b"JP" + CAMERA),
            jpeg_segment(0xFE, GPS),
        ]
    )
    return base[:after_jfif] + extra + base[after_jfif:] + b"trailer" + GPS


def png_chunk(kind: bytes, payload: bytes) -> bytes:
    return (
        struct.pack(">I", len(payload))
        + kind
        + payload
        + struct.pack(">I", zlib.crc32(kind + payload))
    )


def _quarters(x: int, y: int) -> int:
    return (0 if x < 12 else 1) + (0 if y < 8 else 2)


_PALETTE = (b"\xdc\x1e\x1e", b"\x1e\x3c\xdc", b"\x1e\xc8\x3c", b"\xf0\xf0\x28")
_ROWS = b"".join(
    b"\x00" + b"".join(_PALETTE[_quarters(x, y)] for x in range(24)) for y in range(16)
)


def png(before: bytes = b"", after: bytes = b"", trailer: bytes = b"") -> bytes:
    """A 24x16 RGB PNG with optional chunks before and after its image data."""
    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 24, 16, 8, 2, 0, 0, 0))
        + before
        + png_chunk(b"IDAT", zlib.compress(_ROWS))
        + after
        + png_chunk(b"IEND", b"")
        + trailer
    )


PNG = png()


def png_with_metadata(orientation: int | None = 6) -> bytes:
    return png(
        before=png_chunk(b"eXIf", exif(orientation))
        + png_chunk(b"iTXt", b"XML:com.adobe.xmp\x00\x00\x00\x00\x00" + GPS)
        + png_chunk(b"tEXt", b"Model\x00" + CAMERA)
        + png_chunk(b"zTXt", b"Raw profile type exif\x00\x00" + zlib.compress(GPS)),
        after=png_chunk(b"tIME", b"\x07\xeb\x01\x01\x00\x00\x00") + png_chunk(b"prVt", CAMERA),
        trailer=GPS,
    )


def webp_chunk(kind: bytes, payload: bytes) -> bytes:
    return kind + struct.pack("<I", len(payload)) + payload + b"\x00" * (len(payload) & 1)


def webp(*chunks: bytes) -> bytes:
    body = b"WEBP" + b"".join(chunks)
    return b"RIFF" + struct.pack("<I", len(body)) + body


def webp_extended_header(flags: int) -> bytes:
    size = struct.pack("<I", 23)[:3] + struct.pack("<I", 15)[:3]
    return webp_chunk(b"VP8X", bytes([flags, 0, 0, 0]) + size)


def webp_with_metadata(orientation: int | None = 6) -> bytes:
    """Extended WebP whose flags (0x0C) announce the Exif and XMP chunks it carries."""
    return (
        webp(
            webp_extended_header(0x0C),
            WEBP_LOSSY[12:],
            webp_chunk(b"EXIF", exif(orientation)),
            webp_chunk(b"XMP ", b"<x:xmpmeta>" + GPS),
            webp_chunk(b"PRIV", CAMERA),
        )
        + GPS
    )


def gif(*extensions: bytes, trailer: bytes = b"") -> bytes:
    """A 1x1 GIF with optional extension blocks before its frame."""
    return (
        b"GIF89a"
        + struct.pack("<HHBBB", 1, 1, 0x80, 0, 0)
        + b"\x00\x00\x00\xff\xff\xff"
        + b"".join(extensions)
        + b"\x2c"
        + struct.pack("<HHHHB", 0, 0, 1, 1, 0)
        + b"\x02\x02\x44\x01\x00"
        + b"\x3b"
        + trailer
    )


GIF_LOOP = b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00"
GIF_CONTROL = b"\x21\xf9\x04\x00\x0a\x00\x00\x00"


def gif_with_metadata() -> bytes:
    return gif(
        GIF_LOOP,
        b"\x21\xfe" + bytes([len(GPS)]) + GPS + b"\x00",
        b"\x21\xff\x0bXMP DataXMP" + bytes([len(CAMERA)]) + CAMERA + b"\x00",
        GIF_CONTROL,
        trailer=GPS,
    )
