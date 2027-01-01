"""Uploaded images are stored without location, camera, or editing metadata."""

from __future__ import annotations

import contextlib
import io
import random
import struct
import time
from typing import Any

import pytest
from django.apps import apps
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import models

from tests import image_samples as samples
from trueppm_api.core import image_metadata
from trueppm_api.core.image_metadata import ImageFormatError, clean_uploaded_image

WITH_METADATA = {
    "jpeg-progressive": samples.jpeg_with_metadata(samples.JPEG_PROGRESSIVE),
    "jpeg-restart": samples.jpeg_with_metadata(samples.JPEG_RESTART),
    "png": samples.png_with_metadata(),
    "webp": samples.webp_with_metadata(),
    "gif": samples.gif_with_metadata(),
}


def _upload(data: bytes) -> SimpleUploadedFile:
    return SimpleUploadedFile("photo.bin", data, content_type="image/x-test")


def _clean(data: bytes) -> bytes:
    result = clean_uploaded_image(_upload(data))
    stored: bytes = result.read()
    assert result.size == len(stored)
    return stored


@pytest.mark.parametrize("name", WITH_METADATA)
def test_no_metadata_survives(name: str) -> None:
    data = WITH_METADATA[name]
    assert all(marker in data for marker in samples.PRIVATE)  # the fixture is not vacuous

    cleaned = _clean(data)

    for marker in (*samples.PRIVATE, b"xmp", b"XMP", b"Photoshop", b"trailer", b"Raw profile"):
        assert marker not in cleaned


@pytest.mark.parametrize("name", WITH_METADATA)
def test_cleaning_twice_changes_nothing(name: str) -> None:
    once = _clean(WITH_METADATA[name])
    upload = _upload(once)
    assert clean_uploaded_image(upload) is upload
    assert upload.read() == once


@pytest.mark.parametrize(
    "data",
    [
        samples.JPEG_PROGRESSIVE,
        samples.JPEG_RESTART,
        samples.PNG,
        samples.WEBP_LOSSY,
        samples.gif(samples.GIF_LOOP, samples.GIF_CONTROL),
    ],
    ids=["jpeg-progressive", "jpeg-restart", "png", "webp", "gif"],
)
def test_image_without_metadata_is_returned_as_is(data: bytes) -> None:
    upload = _upload(data)
    assert clean_uploaded_image(upload) is upload
    assert upload.read() == data  # rewound


@pytest.mark.parametrize("base", [samples.JPEG_PROGRESSIVE, samples.JPEG_RESTART])
def test_jpeg_image_data_is_byte_identical(base: bytes) -> None:
    cleaned = _clean(samples.jpeg_with_metadata(base, orientation=1))
    assert cleaned == base


def test_jpeg_keeps_only_orientation_from_exif() -> None:
    cleaned = _clean(samples.jpeg_with_metadata(orientation=6))
    block = b"Exif\x00\x00MM\x00*\x00\x00\x00\x08\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06"
    segment = samples.jpeg_segment(0xE1, block + b"\x00" * 6)
    assert cleaned.count(segment) == 1
    assert cleaned.replace(segment, b"") == samples.JPEG_PROGRESSIVE


@pytest.mark.parametrize("orientation", [None, 1, 0, 9, 65535])
def test_upright_or_invalid_orientation_is_not_written(orientation: int | None) -> None:
    assert b"Exif" not in _clean(samples.jpeg_with_metadata(orientation=orientation))
    assert b"eXIf" not in _clean(samples.png_with_metadata(orientation))


def test_jpeg_keeps_color_segments_and_drops_thumbnails() -> None:
    icc = samples.jpeg_segment(0xE2, b"ICC_PROFILE\x00\x01\x01profile")
    adobe = samples.jpeg_segment(0xEE, b"Adobe\x00\x64\x00\x00\x00\x00\x01")
    thumbnail = b"\x01\x01" + samples.GPS[:3]
    jfif = samples.jpeg_segment(0xE0, b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01" + thumbnail)
    jfxx = samples.jpeg_segment(0xE0, b"JFXX\x00\x10" + samples.GPS)
    tail = samples.JPEG_PROGRESSIVE[20:]

    cleaned = _clean(b"\xff\xd8" + jfif + jfxx + icc + adobe + tail)

    assert cleaned == samples.JPEG_PROGRESSIVE[:20] + icc + adobe + tail


def test_jpeg_fill_and_stray_bytes_between_segments_are_dropped() -> None:
    base = samples.JPEG_PROGRESSIVE
    assert _clean(base[:20] + b"stray\xff\xff\xff" + base[20:]) == base


def test_png_replaces_exif_and_keeps_rendering_chunks() -> None:
    kept = samples.png_chunk(b"gAMA", b"\x00\x00\xb1\x8f") + samples.png_chunk(b"sRGB", b"\x00")
    exif = samples.png_chunk(b"eXIf", samples.exif(8))
    text = samples.png_chunk(b"tEXt", b"Comment\x00" + samples.GPS)
    cleaned = _clean(samples.png(before=kept + text + exif))
    only_orientation = struct.pack(">2sHIHHHIHHI", b"MM", 42, 8, 1, 0x0112, 3, 1, 8, 0, 0)
    assert cleaned == samples.png(before=kept + samples.png_chunk(b"eXIf", only_orientation))


def test_webp_flags_and_size_describe_what_is_left() -> None:
    upright = _clean(samples.webp_with_metadata(orientation=1))
    assert upright == samples.webp(samples.webp_extended_header(0), samples.WEBP_LOSSY[12:])

    rotated = _clean(samples.webp_with_metadata(orientation=6))
    assert rotated[20] == 0x08  # Exif present, XMP not
    assert struct.unpack("<I", rotated[4:8])[0] == len(rotated) - 8
    assert samples.WEBP_LOSSY[12:] in rotated


def test_webp_animation_frames_are_cleaned_too() -> None:
    header = samples.webp_extended_header(0x02)
    anim = samples.webp_chunk(b"ANIM", b"\x00" * 6)
    pixels = samples.WEBP_LOSSY[12:]
    frame = samples.webp_chunk(b"ANMF", b"\x01" * 16 + pixels)
    dirty = samples.webp_chunk(
        b"ANMF", b"\x01" * 16 + pixels + samples.webp_chunk(b"EXIF", samples.exif())
    )
    assert _clean(samples.webp(header, anim, dirty, frame)) == samples.webp(
        header, anim, frame, frame
    )


def test_gif_keeps_timing_and_loop_count() -> None:
    assert _clean(samples.gif_with_metadata()) == samples.gif(samples.GIF_LOOP, samples.GIF_CONTROL)


@pytest.mark.parametrize("data", [b"", b"%PDF-1.7 x", b"a,b\n1,2\n", b"RIFF\x04\x00\x00\x00WAVE"])
def test_other_formats_pass_through(data: bytes) -> None:
    upload = _upload(data)
    assert clean_uploaded_image(upload) is upload
    assert upload.read() == data


@pytest.mark.parametrize("name", WITH_METADATA)
def test_every_truncation_is_refused_or_clean(name: str) -> None:
    """Cutting a file anywhere either still cleans it or raises the one handled error."""
    data = WITH_METADATA[name]
    refused = 0
    for length in range(12, len(data)):
        try:
            cleaned = _clean(data[:length])
        except ImageFormatError:
            refused += 1
            continue
        assert not any(marker in cleaned for marker in samples.PRIVATE)
    assert refused > len(data) // 2


@pytest.mark.parametrize("name", WITH_METADATA)
def test_random_damage_never_raises_anything_else(name: str) -> None:
    rng = random.Random(5)
    for _ in range(400):
        damaged = bytearray(WITH_METADATA[name])
        for _ in range(rng.randint(1, 6)):
            damaged[rng.randrange(12, len(damaged))] = rng.randrange(256)
        try:
            _clean(bytes(damaged))
        except ImageFormatError:
            continue


@pytest.mark.parametrize(
    "data",
    [
        b"\xff\xd8\xff\xd9",
        b"\xff\xd8\xff\xd8" + samples.JPEG_PROGRESSIVE[2:],
        samples.JPEG_PROGRESSIVE[:-2],
        b"\x89PNG\r\n\x1a\n" + b"\x00" * 64,
        samples.PNG[:-12],
        samples.png(before=samples.png_chunk(b"PRIV", b"x")),
        b"RIFF\x00\x00\x00\x00WEBP" + b"\x00" * 64,
        samples.webp(samples.webp_chunk(b"EXIF", samples.exif())),
        b"GIF89a" + b"\x00" * 64,
    ],
)
def test_malformed_image_is_refused(data: bytes) -> None:
    with pytest.raises(ImageFormatError):
        clean_uploaded_image(_upload(data))


def test_windows_and_memory_threshold_do_not_change_the_result(
    monkeypatch: pytest.MonkeyPatch, settings: Any
) -> None:
    """Markers that straddle two reads are found, and a spooled copy reads back whole."""
    expected = {name: _clean(data) for name, data in WITH_METADATA.items()}
    settings.FILE_UPLOAD_MAX_MEMORY_SIZE = 1
    for window in (2, 3, 7, 64):
        monkeypatch.setattr(image_metadata, "_COPY_SIZE", window)
        # The Exif read is bounded by the same constant, so only formats whose Exif is
        # read whole (JPEG) or absent (GIF) can be compared at these tiny sizes.
        for name in ("jpeg-progressive", "jpeg-restart", "gif"):
            assert _clean(WITH_METADATA[name]) == expected[name]


@pytest.mark.parametrize(
    "data",
    [
        b"\xff\xd8" + b"\xff" * 8_000_000,
        b"\xff\xd8" + b"\xff\xfe\x00\x02" * 2_000_000,
        samples.JPEG_PROGRESSIVE[:-2] + b"\xff\x00" * 4_000_000 + b"\xff\xd9",
        samples.PNG[:33] + samples.png_chunk(b"tEXt", b"") * 700_000,
        samples.gif()[:-1] + b"\x21\xfe" + b"\x01a" * 4_000_000,
    ],
    ids=["fill", "tiny-segments", "stuffing", "tiny-chunks", "tiny-blocks"],
)
def test_repetitive_input_finishes_quickly(data: bytes) -> None:
    started = time.monotonic()
    with contextlib.suppress(ImageFormatError):
        clean_uploaded_image(io_file(data))
    # Linear work on 8 MB takes well under a second; quadratic work takes hours.
    assert time.monotonic() - started < 20


def io_file(data: bytes) -> Any:
    file = io.BytesIO(data)
    file.name = "photo.jpg"
    return file


def test_every_stored_upload_field_is_accounted_for() -> None:
    """A new file column must decide whether its uploads are cleaned.

    Both columns below are written through ``clean_uploaded_image``. Add a column here
    only after its write path calls it, or with the reason it holds no images.
    """
    fields = {
        f"{model._meta.label}.{field.name}"
        for model in apps.get_models()
        for field in model._meta.get_fields()
        if isinstance(field, models.FileField)
    }
    assert fields == {"projects.TaskAttachment.file", "workspace.Workspace.logo"}
