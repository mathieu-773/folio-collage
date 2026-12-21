#!/usr/bin/env python3
"""
Builds sample-photos/ from generated photorealistic sample images with authentic
EXIF DateTimeOriginal, XMP Rating, EXIF Orientation=6, Display P3 ICC profile,
a real .heic image (via heif-enc), and a low-res stripped JPEG (mtime fallback).
"""
import os
import shutil
import struct
import subprocess
import time
from pathlib import Path
from PIL import Image, ImageOps

SRC_DIR = Path(
    "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/e6d6e6e4-106a-4a31-974e-329854eb1ef4"
)
OUT_DIR = Path("/home/antigravity/collage-editor/sample-photos")


def find_src(prefix: str) -> Path:
    matches = sorted(SRC_DIR.glob(f"{prefix}_*.jpg"))
    if not matches:
        raise FileNotFoundError(f"Missing generated image with prefix {prefix}")
    return matches[-1]


def build_exif_bytes(date_str: str | None = None, orientation: int = 1) -> bytes:
    """Build a minimal TIFF/EXIF APP1 payload with Orientation and optional DateTimeOriginal."""
    # Little-endian TIFF header
    # IFD0 entries: Orientation (0x0112), ExifIFDPointer (0x8769) if date_str
    ifd0_entries = []
    # Orientation SHORT count=1
    ifd0_entries.append((0x0112, 3, 1, struct.pack("<HH", orientation, 0)))

    if date_str:
        # We'll place ExifIFD right after IFD0
        exif_ifd_offset = 8 + 2 + (2 * 12) + 4
        ifd0_entries.append((0x8769, 4, 1, struct.pack("<I", exif_ifd_offset)))

    ifd0_entries.sort(key=lambda e: e[0])
    out = bytearray(b"Exif\x00\x00II" + struct.pack("<HI", 42, 8))
    out += struct.pack("<H", len(ifd0_entries))
    for tag, typ, cnt, val in ifd0_entries:
        out += struct.pack("<HHI", tag, typ, cnt) + val
    out += struct.pack("<I", 0)  # next IFD offset

    if date_str:
        raw_date = date_str.encode("ascii") + b"\x00"  # 20 bytes "YYYY:MM:DD HH:MM:SS\0"
        date_data_offset = (len(out) - 6) + 2 + 12 + 4
        out += struct.pack("<H", 1)  # 1 entry in ExifIFD
        out += struct.pack("<HHII", 0x9003, 2, len(raw_date), date_data_offset)
        out += struct.pack("<I", 0)
        out += raw_date

    return bytes(out)


def build_xmp_bytes(rating: int) -> bytes:
    xmp = (
        '<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">'
        f"<xmp:Rating>{rating}</xmp:Rating>"
        "</rdf:Description></rdf:RDF></x:xmpmeta>"
        '<?xpacket end="w"?>'
    )
    return xmp.encode("utf-8")


def inject_jpeg_app1_xmp(jpeg_path: Path, xmp_bytes: bytes) -> None:
    """Inject an XMP APP1 segment right after JPEG SOI (or after existing APP0/APP1)."""
    data = jpeg_path.read_bytes()
    assert data[:2] == b"\xff\xd8", "Not a JPEG"
    payload = b"http://ns.adobe.com/xap/1.0/\x00" + xmp_bytes
    segment = b"\xff\xe1" + struct.pack(">H", len(payload) + 2) + payload
    # Insert right after SOI
    new_data = data[:2] + segment + data[2:]
    jpeg_path.write_bytes(new_data)


def make_display_p3_icc() -> bytes:
    """
    Construct a standards-compliant Display P3 ICC v2.1 RGB matrix/TRC profile
    (D65 primaries adapted to D50 PCS via Bradford transform, sRGB-like gamma 2.2 TRC).
    Because Display P3 primaries are noticeably wider than sRGB, converting a saturated
    image from Display P3 -> sRGB produces unmistakable pixel RGB changes.
    """
    def s15fixed16(val: float) -> int:
        return int(round(val * 65536))

    def u16fixed16_curv_gamma(gamma: float) -> bytes:
        return b"curv\x00\x00\x00\x00" + struct.pack(">IH", 1, int(round(gamma * 256)))

    def xyz_tag(x: float, y: float, z: float) -> bytes:
        return b"XYZ \x00\x00\x00\x00" + struct.pack(
            ">iii", s15fixed16(x), s15fixed16(y), s15fixed16(z)
        )

    def desc_tag(text: str) -> bytes:
        raw = text.encode("ascii") + b"\x00"
        body = struct.pack(">I", len(raw)) + raw
        # Pad with mac/unicode placeholders to valid v2 desc layout
        body += b"\x00" * 12  # unicode lang + count + script + mac count
        body += b"\x00" * 67
        return b"desc\x00\x00\x00\x00" + body

    def text_tag(text: str) -> bytes:
        return b"text\x00\x00\x00\x00" + text.encode("ascii") + b"\x00"

    # Bradford-adapted Display P3 -> D50 XYZ matrix columns
    tags = [
        (b"desc", desc_tag("Display P3")),
        (b"cprt", text_tag("Public Domain")),
        (b"wtpt", xyz_tag(0.950455, 1.0, 1.089057)),
        (b"rXYZ", xyz_tag(0.515121, 0.241196, -0.001053)),
        (b"gXYZ", xyz_tag(0.291977, 0.692245, 0.041887)),
        (b"bXYZ", xyz_tag(0.157104, 0.066574, 0.784073)),
        (b"rTRC", u16fixed16_curv_gamma(2.2)),
        (b"gTRC", u16fixed16_curv_gamma(2.2)),
        (b"bTRC", u16fixed16_curv_gamma(2.2)),
    ]

    header_size = 128
    tag_table_size = 4 + len(tags) * 12
    offset = header_size + tag_table_size

    tag_entries = bytearray(struct.pack(">I", len(tags)))
    tag_data = bytearray()

    for sig, data in tags:
        # 4-byte align
        pad = (-len(data)) % 4
        tag_entries += sig + struct.pack(">II", offset, len(data))
        tag_data += data + (b"\x00" * pad)
        offset += len(data) + pad

    total_size = offset
    header = bytearray(128)
    struct.pack_into(">I", header, 0, total_size)
    header[8:12] = struct.pack(">I", 0x02100000)  # v2.1
    header[12:16] = b"mntr"
    header[16:20] = b"RGB "
    header[20:24] = b"XYZ "
    struct.pack_into(">HHHHHH", header, 24, 2026, 1, 1, 0, 0, 0)
    header[36:40] = b"acsp"
    header[40:44] = b"APPL"
    struct.pack_into(
        ">iii", header, 68, s15fixed16(0.9642), s15fixed16(1.0), s15fixed16(0.8249)
    )
    return bytes(header) + bytes(tag_entries) + bytes(tag_data)


def set_mtime(path: Path, iso_date: str) -> None:
    t = time.mktime(time.strptime(iso_date, "%Y:%m:%d %H:%M:%S"))
    os.utime(path, (t, t))


def save_jpg_with_meta(
    img: Image.Image,
    out_path: Path,
    date_str: str | None = None,
    rating: int | None = None,
    orientation: int = 1,
    icc_profile: bytes | None = None,
    quality: int = 92,
) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    save_kwargs = {"format": "JPEG", "quality": quality, "subsampling": 0}
    if date_str or orientation != 1:
        save_kwargs["exif"] = build_exif_bytes(date_str=date_str, orientation=orientation)
    if icc_profile:
        save_kwargs["icc_profile"] = icc_profile
    img.convert("RGB").save(out_path, **save_kwargs)
    if rating is not None and rating > 0:
        inject_jpeg_app1_xmp(out_path, build_xmp_bytes(rating))
    if date_str:
        set_mtime(out_path, date_str)


def main() -> None:
    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    p3_icc = make_display_p3_icc()

    # 1. Alps Panorama (5-star, landscape 3:2, Aug 2026)
    img_alps = ImageOps.exif_transpose(Image.open(find_src("sample_alps_panorama")))
    save_jpg_with_meta(
        img_alps,
        OUT_DIR / "2026-08-alps" / "DSC_20260812_zermatt_matterhorn.jpg",
        date_str="2026:08:12 18:42:10",
        rating=5,
    )

    # 2. Alpine Lake (4-star, landscape 4:3, Aug 2026)
    img_lake = ImageOps.exif_transpose(Image.open(find_src("sample_alpine_lake")))
    save_jpg_with_meta(
        img_lake,
        OUT_DIR / "2026-08-alps" / "DSC_20260813_alpine_lake_morning.jpg",
        date_str="2026:08:13 08:15:32",
        rating=4,
    )

    # 3. Mountain Trail (4-star, portrait stored sideways with EXIF Orientation=6!)
    # Raw pixels rotated 90 deg CCW -> Orientation=6 means viewer must rotate 90 deg CW to be upright
    img_trail = ImageOps.exif_transpose(Image.open(find_src("sample_mountain_trail")))
    img_trail_sideways = img_trail.rotate(90, expand=True)
    save_jpg_with_meta(
        img_trail_sideways,
        OUT_DIR / "2026-08-alps" / "IMG_20260814_trail_portrait.jpg",
        date_str="2026:08:14 10:28:05",
        rating=4,
        orientation=6,
    )

    # 4. Zurich Architecture (3-star, square 1:1, Aug 2026)
    img_zurich = ImageOps.exif_transpose(Image.open(find_src("sample_zurich_arch")))
    save_jpg_with_meta(
        img_zurich,
        OUT_DIR / "2026-08-alps" / "DSC_20260820_zurich_limmat.jpg",
        date_str="2026:08:20 16:50:11",
        rating=3,
    )

    # 5. Mediterranean Coast Sunset (5-star, landscape 3:2, Jun 2026, Display P3 ICC profile!)
    img_sunset = ImageOps.exif_transpose(Image.open(find_src("sample_coast_sunset")))
    save_jpg_with_meta(
        img_sunset,
        OUT_DIR / "2026-06-coast" / "IMG_20260618_coast_sunset_p3.jpg",
        date_str="2026:06:18 20:14:44",
        rating=5,
        icc_profile=p3_icc,
    )

    # 6. Coastal Cliff (unrated/5->2-star test, portrait 2:3, real .heic via heif-enc!)
    img_cliff = ImageOps.exif_transpose(Image.open(find_src("sample_coastal_cliff")))
    tmp_cliff_jpg = OUT_DIR / "2026-06-coast" / "_tmp_cliff.jpg"
    save_jpg_with_meta(
        img_cliff,
        tmp_cliff_jpg,
        date_str="2026:06:19 14:22:09",
        rating=4,
        quality=95,
    )
    heic_out = OUT_DIR / "2026-06-coast" / "IMG_20260619_coast_cliff.heic"
    subprocess.run(
        ["heif-enc", "-q", "85", str(tmp_cliff_jpg), "-o", str(heic_out)],
        check=True,
    )
    set_mtime(heic_out, "2026:06:19 14:22:09")
    tmp_cliff_jpg.unlink()

    # 7. Winter Chalet (2-star, landscape 4:3, Dec 2025)
    img_chalet = ImageOps.exif_transpose(Image.open(find_src("sample_winter_chalet")))
    save_jpg_with_meta(
        img_chalet,
        OUT_DIR / "2025-12-winter" / "DSC_20251221_alpine_chalet_dusk.jpg",
        date_str="2025:12:21 17:04:18",
        rating=2,
    )

    # 8. Snowy Pines (3-star, portrait 3:4, Dec 2025)
    img_pines = ImageOps.exif_transpose(Image.open(find_src("sample_snowy_pines")))
    save_jpg_with_meta(
        img_pines,
        OUT_DIR / "2025-12-winter" / "DSC_20251223_snowy_pines_trail.jpg",
        date_str="2025:12:23 11:31:55",
        rating=3,
    )

    # 9. Low-res stripped JPEG (no EXIF date, unrated, 640x480 -> triggers low-DPI warning & mtime fallback!)
    img_low = img_lake.resize((640, 480), Image.Resampling.LANCZOS)
    low_path = OUT_DIR / "2026-06-coast" / "whatsapp_chat_photo.jpg"
    save_jpg_with_meta(img_low, low_path, date_str=None, rating=None, quality=80)
    set_mtime(low_path, "2026:06:25 09:10:00")

    # Summary
    for p in sorted(OUT_DIR.rglob("*")):
        if p.is_file():
            print(f"{p.relative_to(OUT_DIR)} ({p.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
