"""Store uploaded images without location, camera, or editing metadata.

A JPEG, PNG, WebP, or GIF is a list of segments, and a viewer needs only some of them.
This module walks that list and writes a copy holding only the segments that affect how
the picture is drawn. It never decodes pixels: the compressed image data is copied byte
for byte, so there is no quality loss and no codec handling uploaded bytes.

Each format uses an **allow-list** of segments. A deny-list would have to name every
place a camera, phone, or editor puts data, and a new one would be stored until someone
noticed it.

Two kinds of metadata survive because the picture looks wrong without them: the color
profile, and the orientation tag. The orientation is re-written into a new Exif block
that holds nothing else.

Other formats pass through unchanged; see :func:`clean_uploaded_image`.
"""

from __future__ import annotations

import re
import struct
import tempfile
import zlib
from typing import IO, Any

from django.conf import settings
from django.core.files.uploadedfile import UploadedFile

_COPY_SIZE = 1024 * 1024

#: The most segments one image may hold. Real files stay far below this (a 100 MB PNG
#: written in 1 KB chunks has about 100,000). Without a ceiling, a file made of nothing
#: but minimum-size segments would hold a worker for minutes.
_MAX_SEGMENTS = 500_000


class ImageFormatError(ValueError):
    """The bytes start like a supported image but cannot be followed to the end."""


class _Source:
    """Random-access reads over a seekable file, through one sliding window.

    All parsers move forward, so a cached window keeps the total bytes read linear in
    the file size even when an image is split into very many small segments.
    """

    def __init__(self, file: IO[bytes]) -> None:
        self._file = file
        self.size = file.seek(0, 2)
        self._start = 0
        self._window = b""
        self._segments = 0

    def read(self, offset: int, length: int) -> bytes:
        """Exactly ``length`` bytes at ``offset``; a short read is a format error."""
        if offset + length > self.size:
            raise ImageFormatError("The image ends early.")
        relative = offset - self._start
        if relative < 0 or relative + length > len(self._window):
            self._load(offset, max(length, _COPY_SIZE))
            relative = 0
        data = self._window[relative : relative + length]
        if len(data) != length:
            raise ImageFormatError("The image ends early.")
        return data

    def _load(self, offset: int, length: int) -> None:
        self._file.seek(offset)
        self._window = self._file.read(length)
        self._start = offset

    def search(self, pattern: re.Pattern[bytes], offset: int) -> int:
        """Offset of the next match of a two-byte ``pattern`` at or after ``offset``."""
        while offset + 2 <= self.size:
            relative = offset - self._start
            if relative < 0 or relative + 2 > len(self._window):
                self._load(offset, _COPY_SIZE)
                relative = 0
                if len(self._window) < 2:
                    break
            match = pattern.search(self._window, relative)
            if match is not None:
                return self._start + match.start()
            # Keep the last byte: the pair may straddle two windows.
            offset = self._start + len(self._window) - 1
        raise ImageFormatError("The image ends early.")

    def count_segment(self) -> None:
        self._segments += 1
        if self._segments > _MAX_SEGMENTS:
            raise ImageFormatError("The image has too many segments.")


class _Plan:
    """The output as an ordered list of source ranges and replacement bytes.

    Planning before writing means a malformed image is refused before any copy is made,
    and an image with nothing to remove is recognized without writing one.
    """

    def __init__(self, source: _Source) -> None:
        self._source = source
        self.pieces: list[tuple[int, int] | bytes] = []
        self.size = 0

    def copy(self, start: int, end: int) -> None:
        if end <= start:
            return
        self.size += end - start
        last = self.pieces[-1] if self.pieces else None
        if isinstance(last, tuple) and last[1] == start:
            self.pieces[-1] = (last[0], end)
        else:
            self.pieces.append((start, end))

    def write(self, data: bytes) -> None:
        self.size += len(data)
        self.pieces.append(data)

    def replace(self, start: int, end: int, data: bytes) -> None:
        """Emit ``data`` in place of a source range, or the range itself when equal.

        Equal bytes stay a source range so that cleaning an already-clean image plans
        one whole-file copy, which is how :meth:`is_whole_source` detects "no change".
        """
        if end - start == len(data) and self._source.read(start, end - start) == data:
            self.copy(start, end)
        else:
            self.write(data)

    def extend(self, other: _Plan) -> None:
        for piece in other.pieces:
            if isinstance(piece, bytes):
                self.write(piece)
            else:
                self.copy(*piece)

    def is_whole_source(self) -> bool:
        return self.pieces == [(0, self._source.size)]


# ---------------------------------------------------------------------------
# Orientation
# ---------------------------------------------------------------------------

_ORIENTATION_TAG = 0x0112
_TIFF_SHORT = 3


def _tiff_orientation(tiff: bytes) -> int | None:
    """The orientation (2-8) in an Exif TIFF block, or ``None`` if absent or upright.

    An unreadable block also answers ``None``. The block is discarded either way, so a
    damaged one costs the rotation hint rather than the upload.
    """
    order = {b"II*\x00": "<", b"MM\x00*": ">"}.get(tiff[:4])
    if order is None:
        return None
    try:
        (ifd,) = struct.unpack_from(f"{order}I", tiff, 4)
        (count,) = struct.unpack_from(f"{order}H", tiff, ifd)
        for index in range(count):
            tag, kind, _, value = struct.unpack_from(f"{order}HHIH", tiff, ifd + 2 + index * 12)
            if tag == _ORIENTATION_TAG:
                return value if kind == _TIFF_SHORT and 2 <= value <= 8 else None
    except struct.error:
        return None
    return None


def _orientation_tiff(orientation: int) -> bytes:
    """A complete Exif TIFF block whose only entry is the orientation."""
    return struct.pack(
        ">2sHIHHHIHHI", b"MM", 42, 8, 1, _ORIENTATION_TAG, _TIFF_SHORT, 1, orientation, 0, 0
    )


def _strip_exif_prefix(payload: bytes) -> bytes:
    """Drop the ``Exif\\0\\0`` lead-in that JPEG requires and some WebP writers add."""
    return payload[6:] if payload.startswith(b"Exif\x00") else payload


# ---------------------------------------------------------------------------
# JPEG
# ---------------------------------------------------------------------------

_JPEG_SOI, _JPEG_EOI, _JPEG_SOS = 0xD8, 0xD9, 0xDA
_JPEG_APP0, _JPEG_APP1, _JPEG_APP2, _JPEG_APP14 = 0xE0, 0xE1, 0xE2, 0xEE
#: Markers with no length field: TEM and the restart markers.
_JPEG_BARE = frozenset({0x01, *range(0xD0, 0xD8)})
#: Start-of-frame markers. C4, C8 and CC share the range but are not frames.
_JPEG_FRAMES = frozenset(range(0xC0, 0xD0)) - {0xC4, 0xC8, 0xCC}
#: DHT, DAC, DQT, DNL, DRI, DHP, EXP: the tables and parameters a decoder reads.
_JPEG_TABLES = frozenset({0xC4, 0xCC, 0xDB, 0xDC, 0xDD, 0xDE, 0xDF})

# A marker is FF followed by a byte that is neither stuffing (00) nor fill (FF). Inside
# entropy-coded data the restart markers belong to the scan. Both patterns are two bytes
# wide, so a long run of FF cannot make the search quadratic.
_JPEG_MARKER = re.compile(rb"\xff[^\x00\xff]")
_JPEG_SCAN_END = re.compile(rb"\xff[^\x00\xd0-\xd7\xff]")


def _jpeg_segment(code: int, payload: bytes) -> bytes:
    return struct.pack(">BBH", 0xFF, code, len(payload) + 2) + payload


def _jpeg_app_segment(
    source: _Source, code: int, start: int, end: int, *, oriented: bool
) -> bytes | None:
    """What to store in place of an application segment; ``None`` drops it."""
    payload = source.read(start + 4, end - start - 4)
    if code == _JPEG_APP0 and payload.startswith(b"JFIF\x00") and len(payload) >= 14:
        # The last two header bytes are the size of an embedded thumbnail, which can
        # show the picture as it was before a crop or an edit.
        return _jpeg_segment(code, payload[:12] + b"\x00\x00")
    if code == _JPEG_APP1 and payload.startswith(b"Exif\x00") and not oriented:
        orientation = _tiff_orientation(_strip_exif_prefix(payload))
        if orientation is not None:
            return _jpeg_segment(code, b"Exif\x00\x00" + _orientation_tiff(orientation))
    if code == _JPEG_APP2 and payload.startswith(b"ICC_PROFILE\x00"):
        return _jpeg_segment(code, payload)
    if code == _JPEG_APP14 and payload.startswith(b"Adobe") and len(payload) >= 12:
        # Carries the color transform; without it a CMYK or RGB JPEG shows wrong colors.
        return _jpeg_segment(code, payload[:12])
    return None


def _plan_jpeg(source: _Source, plan: _Plan) -> None:
    """Keep the tables, frames, scans, color information, and orientation.

    Bytes between segments are skipped, as decoders do, and nothing after the
    end-of-image marker is kept: phones append whole extra files there.
    """
    plan.copy(0, 2)
    position = 2
    frames = scans = 0
    oriented = False
    while True:
        source.count_segment()
        position = source.search(_JPEG_MARKER, position)
        code = source.read(position + 1, 1)[0]
        if code == _JPEG_EOI:
            if not frames or not scans:
                raise ImageFormatError("The JPEG has no image data.")
            plan.copy(position, position + 2)
            return
        if code == _JPEG_SOI:
            raise ImageFormatError("The JPEG has a misplaced start marker.")
        if code in _JPEG_BARE:
            position += 2
            continue
        (length,) = struct.unpack(">H", source.read(position + 2, 2))
        end = position + 2 + length
        if length < 2 or end > source.size:
            raise ImageFormatError("The JPEG has a segment with a wrong length.")
        if code == _JPEG_SOS:
            scans += 1
            scan_end = source.search(_JPEG_SCAN_END, end)
            plan.copy(position, scan_end)
            end = scan_end
        elif code in _JPEG_FRAMES:
            frames += 1
            plan.copy(position, end)
        elif code in _JPEG_TABLES:
            plan.copy(position, end)
        else:
            kept = _jpeg_app_segment(source, code, position, end, oriented=oriented)
            if kept is not None:
                oriented = oriented or code == _JPEG_APP1
                plan.replace(position, end, kept)
        position = end


# ---------------------------------------------------------------------------
# PNG
# ---------------------------------------------------------------------------

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_PNG_KEEP = frozenset(
    {
        # Critical chunks.
        *(b"IHDR", b"PLTE", b"IDAT", b"IEND"),
        # Transparency, background and pixel aspect ratio.
        *(b"tRNS", b"bKGD", b"pHYs"),
        # Color space and HDR.
        *(b"cHRM", b"gAMA", b"iCCP", b"sBIT", b"sRGB", b"cICP", b"mDCV", b"cLLI"),
        # Animation (APNG).
        *(b"acTL", b"fcTL", b"fdAT"),
    }
)
_PNG_EXIF = b"eXIf"
_PNG_CRITICAL = 0x20  # Bit 5 of the first type byte is clear on a critical chunk.


def _png_chunk(kind: bytes, payload: bytes) -> bytes:
    checksum = zlib.crc32(kind + payload)
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", checksum)


def _exif_payload(source: _Source, start: int, length: int) -> bytes:
    """The start of an Exif block, bounded: the orientation is in its first directory."""
    return source.read(start, min(length, _COPY_SIZE))


def _plan_png(source: _Source, plan: _Plan) -> None:
    """Keep the chunks that draw the picture; replace ``eXIf`` with the orientation."""
    plan.copy(0, 8)
    position = 8
    image = oriented = False
    while True:
        source.count_segment()
        length, kind = struct.unpack(">I4s", source.read(position, 8))
        end = position + 12 + length
        if end > source.size:
            raise ImageFormatError("The PNG has a chunk with a wrong length.")
        if (position == 8) != (kind == b"IHDR"):
            raise ImageFormatError("The PNG header is missing or repeated.")
        if kind in _PNG_KEEP:
            plan.copy(position, end)
            image = image or kind == b"IDAT"
        elif kind == _PNG_EXIF and not oriented:
            orientation = _tiff_orientation(
                _strip_exif_prefix(_exif_payload(source, position + 8, length))
            )
            if orientation is not None:
                oriented = True
                plan.replace(position, end, _png_chunk(kind, _orientation_tiff(orientation)))
        elif not kind[0] & _PNG_CRITICAL:
            # A viewer must reject a critical chunk it does not know, so the file would
            # not display; dropping the chunk would instead corrupt the picture.
            raise ImageFormatError("The PNG has an unknown critical chunk.")
        if kind == b"IEND":
            if length or not image:
                raise ImageFormatError("The PNG has no image data.")
            return
        position = end


# ---------------------------------------------------------------------------
# WebP
# ---------------------------------------------------------------------------

_WEBP_IMAGE = frozenset({b"VP8 ", b"VP8L"})
_WEBP_KEEP = _WEBP_IMAGE | {b"ALPH", b"ANIM", b"ICCP"}
_WEBP_FRAME = b"ANMF"
_WEBP_FRAME_HEADER = 16
_WEBP_EXTENDED_SIZE = 10
_WEBP_FLAG_EXIF, _WEBP_FLAG_XMP = 0x08, 0x04


def _webp_chunk(kind: bytes, payload: bytes) -> bytes:
    return kind + struct.pack("<I", len(payload)) + payload + b"\x00" * (len(payload) & 1)


def _webp_chunks(source: _Source, position: int, end: int) -> list[tuple[bytes, int, int]]:
    """``(kind, chunk start, payload end)`` for each chunk in a RIFF range."""
    chunks = []
    while position + 8 <= end:
        source.count_segment()
        kind, length = struct.unpack("<4sI", source.read(position, 8))
        payload_end = position + 8 + length
        if payload_end > end:
            raise ImageFormatError("The WebP has a chunk with a wrong length.")
        chunks.append((kind, position, payload_end))
        position = payload_end + (length & 1)
    return chunks


def _copy_webp_chunk(plan: _Plan, start: int, payload_end: int, limit: int) -> None:
    """Copy a chunk, supplying the padding byte when the last one left it out."""
    padded_end = payload_end + ((payload_end - start) & 1)
    plan.copy(start, min(padded_end, limit))
    if padded_end > limit:
        plan.write(b"\x00")


def _plan_webp_frame(source: _Source, plan: _Plan, start: int, payload_end: int) -> None:
    """Keep the pixel chunks of one animation frame, which can carry extra chunks too."""
    first = start + 8 + _WEBP_FRAME_HEADER
    if first > payload_end:
        raise ImageFormatError("The WebP has an animation frame with a wrong length.")
    frame = _Plan(source)
    frame.copy(start + 8, first)
    found = False
    for kind, chunk_start, chunk_end in _webp_chunks(source, first, payload_end):
        if kind in _WEBP_IMAGE or kind == b"ALPH":
            _copy_webp_chunk(frame, chunk_start, chunk_end, payload_end)
            found = found or kind in _WEBP_IMAGE
    if not found:
        raise ImageFormatError("The WebP has an animation frame with no image data.")
    plan.replace(start, start + 8, _WEBP_FRAME + struct.pack("<I", frame.size))
    plan.extend(frame)


def _plan_webp(source: _Source, plan: _Plan) -> None:
    """Keep the picture, color profile, and animation; fix the flags and RIFF size."""
    (declared,) = struct.unpack("<I", source.read(4, 4))
    # Some writers count a final padding byte that they never write.
    if declared < 4 or 8 + declared > source.size + 1:
        raise ImageFormatError("The WebP ends early.")
    end = min(8 + declared, source.size)

    extended: tuple[int, int] | None = None
    orientation: int | None = None
    image = False
    body = _Plan(source)
    for index, (kind, start, payload_end) in enumerate(_webp_chunks(source, 12, end)):
        if kind == b"VP8X":
            if index or payload_end - start - 8 < _WEBP_EXTENDED_SIZE:
                raise ImageFormatError("The WebP has a wrong extended header.")
            extended = (start, payload_end)
        elif kind == _WEBP_FRAME:
            _plan_webp_frame(source, body, start, payload_end)
            image = True
        elif kind in _WEBP_KEEP:
            _copy_webp_chunk(body, start, payload_end, end)
            image = image or kind in _WEBP_IMAGE
        elif kind == b"EXIF" and extended and orientation is None:
            payload = _exif_payload(source, start + 8, payload_end - start - 8)
            orientation = _tiff_orientation(_strip_exif_prefix(payload))
            if orientation is not None:
                replacement = _webp_chunk(kind, _orientation_tiff(orientation))
                body.replace(start, payload_end, replacement)
    if not image:
        raise ImageFormatError("The WebP has no image data.")

    header = _Plan(source)
    if extended is not None:
        start, payload_end = extended
        fields = bytearray(source.read(start + 8, _WEBP_EXTENDED_SIZE))
        fields[0] &= ~(_WEBP_FLAG_EXIF | _WEBP_FLAG_XMP)
        if orientation is not None:
            fields[0] |= _WEBP_FLAG_EXIF
        header.replace(start, payload_end, _webp_chunk(b"VP8X", bytes(fields)))
    total = 4 + header.size + body.size
    plan.replace(0, 12, b"RIFF" + struct.pack("<I", total) + b"WEBP")
    plan.extend(header)
    plan.extend(body)


# ---------------------------------------------------------------------------
# GIF
# ---------------------------------------------------------------------------

_GIF_IMAGE, _GIF_EXTENSION, _GIF_TRAILER = 0x2C, 0x21, 0x3B
_GIF_CONTROL, _GIF_APPLICATION = 0xF9, 0xFF
#: The two application blocks that hold the loop count. Every other one is metadata.
_GIF_LOOPS = frozenset({b"\x0bNETSCAPE2.0", b"\x0bANIMEXTS1.0"})


def _gif_color_table(flags: int) -> int:
    return 3 << ((flags & 0x07) + 1) if flags & 0x80 else 0


def _gif_blocks_end(source: _Source, position: int) -> int:
    """Follow a chain of length-prefixed sub-blocks to the byte after its terminator."""
    while True:
        source.count_segment()
        length = source.read(position, 1)[0]
        position += 1 + length
        if not length:
            return position


def _plan_gif(source: _Source, plan: _Plan) -> None:
    """Keep frames, timing, and the loop count; drop comments, text, and XMP."""
    position = 13 + _gif_color_table(source.read(10, 1)[0])
    plan.copy(0, position)
    image = False
    while True:
        kind = source.read(position, 1)[0]
        if kind == _GIF_TRAILER:
            if not image:
                raise ImageFormatError("The GIF has no image data.")
            plan.copy(position, position + 1)
            return
        if kind == _GIF_IMAGE:
            # Descriptor (10 bytes), optional color table, LZW code size (1 byte).
            table = _gif_color_table(source.read(position + 9, 1)[0])
            end = _gif_blocks_end(source, position + 11 + table)
            plan.copy(position, end)
            image = True
        elif kind == _GIF_EXTENSION:
            label = source.read(position + 1, 1)[0]
            end = _gif_blocks_end(source, position + 2)
            if label == _GIF_CONTROL or (
                label == _GIF_APPLICATION and source.read(position + 2, 12) in _GIF_LOOPS
            ):
                plan.copy(position, end)
        else:
            raise ImageFormatError("The GIF has an unknown block.")
        position = end


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def _planner(head: bytes) -> Any:
    """The planner for the format these leading bytes name, or ``None``."""
    if head.startswith(b"\xff\xd8\xff"):
        return _plan_jpeg
    if head.startswith(_PNG_SIGNATURE):
        return _plan_png
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return _plan_webp
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return _plan_gif
    return None


def clean_uploaded_image(file: Any) -> Any:
    """Return ``file`` without location, camera, or editing metadata.

    The format is read from the leading bytes, never from the file name or the declared
    content type, because the client chooses both.

    Args:
        file: A seekable Django file (an upload, or a stored file opened for reading).

    Returns:
        ``file`` itself, rewound, when there is nothing to remove or the bytes are not a
        JPEG, PNG, WebP, or GIF. Otherwise a new upload with the same name and content
        type, whose ``size`` is the size of the cleaned bytes.

    Raises:
        ImageFormatError: The file starts like one of those formats but is truncated or
            malformed. It is refused rather than stored as it is, because the part that
            could not be read might hold the metadata this function removes.
    """
    file.seek(0)
    planner = _planner(file.read(12))
    if planner is None:
        file.seek(0)
        return file
    source = _Source(file)
    plan = _Plan(source)
    planner(source, plan)
    if plan.is_whole_source():
        file.seek(0)
        return file

    # Not a context manager: the returned upload owns the handle, and storage reads it
    # after this function returns. Spooling keeps a large image out of memory, at the
    # same threshold and in the same directory as Django's own upload handlers.
    output = tempfile.SpooledTemporaryFile(  # noqa: SIM115
        max_size=settings.FILE_UPLOAD_MAX_MEMORY_SIZE, dir=settings.FILE_UPLOAD_TEMP_DIR
    )
    for piece in plan.pieces:
        if isinstance(piece, bytes):
            output.write(piece)
            continue
        position, end = piece
        file.seek(position)
        while position < end:
            chunk = file.read(min(_COPY_SIZE, end - position))
            if not chunk:
                output.close()
                raise ImageFormatError("The image ends early.")
            output.write(chunk)
            position += len(chunk)
    output.seek(0)
    return UploadedFile(
        file=output,
        name=file.name,
        content_type=getattr(file, "content_type", None),
        size=plan.size,
    )
