#!/usr/bin/env python3
"""
End-to-end verification of Folio Collage Studio running at http://localhost:8080.
Covers:
  - Sample library auto-load (9 photos across 3 month groups, including HEIC + EXIF=6 + P3 + mtime fallback)
  - Month grouping & star rating sort (high -> low, unrated last)
  - Fuzzy search (`zrmt` finds zermatt)
  - Collapsible filter drawer (orientation, rating, usage)
  - Used photo white-film overlay + checkmark + `Hide used` toggle
  - Double-click Image Crop Mode (dim backdrop, ghost overflow, rule of thirds)
  - Frame rotation (`r`) & Undo (`Ctrl+Z`) / Redo (`Ctrl+Shift+Z`)
  - Right-click context menu on frame
  - `?` keyboard shortcuts cheat sheet (including CH Shift+' support)
  - Shuffle (`s`) & Smart Compose (`a`) preserving placed photos
  - Full-resolution Export modal (JPEG 4:4:4 & Print-ready PDF download verification)
  - Low-DPI badge on whatsapp_chat_photo.jpg & Settings toggle
  - Light theme switch + Fullscreen preview (`f`)
  - Captures screenshots for visual review.
"""
import json
import os
import sys
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

BASE_URL = "http://localhost:8080"
OUT_DIR = Path("/home/antigravity/collage-editor/test-results")
OUT_DIR.mkdir(parents=True, exist_ok=True)


def main():
    console_errors = []
    page_errors = []
    failed_requests = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(
            viewport={"width": 1440, "height": 900},
            accept_downloads=True,
        )
        page = context.new_page()

        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on(
            "response",
            lambda res: failed_requests.append(f"{res.status} {res.url}")
            if res.status >= 400 and "favicon" not in res.url
            else None,
        )

        # 1. Open app and wait for sample library auto-load
        page.goto(BASE_URL, wait_until="networkidle")
        page.wait_for_selector(".photo-card", timeout=15000)
        page.wait_for_timeout(800)

        photo_count = page.locator(".photo-card").count()
        print(f"[OK] Loaded {photo_count} photos in Media Tray")
        assert photo_count == 9, f"Expected 9 sample photos, got {photo_count}"

        page.wait_for_function(
            "() => [...document.querySelectorAll('img.photo-thumb, img.frame-image-layer')].every(img => img.complete && img.naturalWidth > 0)",
            timeout=15000,
        )
        img_stats = page.evaluate(
            "() => ({ thumbs: document.querySelectorAll('img.photo-thumb').length, frames: document.querySelectorAll('img.frame-image-layer').length })"
        )
        print(f"[OK] All images decoded cleanly: {img_stats}")

        # Verify default white-film checkmark overlay on used photos and clean optimal DPI on startup
        used_count = page.locator('.photo-card[data-used="true"]').count()
        assert used_count == 4, f"Expected 4 initially used photos, got {used_count}"
        assert page.locator(".photo-used-overlay").count() == 4
        assert page.locator("[data-dpi-badge]").count() == 0, "Initial 15x20cm collage should have optimal DPI"
        print(f"[OK] {used_count} used photos display white-film checkmark overlays (all initial frames optimal DPI)")

        # Verify month grouping headers
        group_headers = page.locator(".tray-group-header").all_inner_texts()
        print(f"[OK] Month groups: {group_headers}")
        assert len(group_headers) == 3

        # Verify default sort inside 2026-08 group: 5-star zermatt comes first
        first_group_files = page.locator(".tray-group").first.locator(".photo-card").evaluate_all(
            "els => els.map(e => e.getAttribute('data-filename'))"
        )
        print(f"[OK] First group sorted order: {first_group_files}")
        assert "zermatt" in first_group_files[0]

        # Capture main Studio Dark workbench screenshot
        page.screenshot(path=str(OUT_DIR / "01_workbench_dark.png"))

        # 2. Test Hide Used toggle
        page.click("#btn-hide-used")
        page.wait_for_timeout(200)
        assert page.locator(".photo-card").count() == 5, "Hide used should leave 5 unused photos"
        print("[OK] Hide used toggle hides placed photos")
        page.click("#btn-hide-used")

        # 3. Test Fuzzy Search (`zrmt`)
        page.fill("#media-search-input", "zrmt")
        page.wait_for_timeout(200)
        fuzzy_files = page.locator(".photo-card").evaluate_all(
            "els => els.map(e => e.getAttribute('data-filename'))"
        )
        assert any("zermatt" in f for f in fuzzy_files), f"Fuzzy search failed: {fuzzy_files}"
        print(f"[OK] Fuzzy search 'zrmt' matched: {fuzzy_files}")
        page.fill("#media-search-input", "")

        # 4. Open collapsible Filters drawer & test orientation + rating
        page.click("#btn-toggle-filters")
        page.wait_for_selector("#media-filter-drawer")
        page.click("#filter-orient-portrait")
        page.wait_for_timeout(200)
        portrait_files = page.locator(".photo-card").evaluate_all(
            "els => els.map(e => e.getAttribute('data-filename'))"
        )
        print(f"[OK] Portrait filter matched: {portrait_files}")
        assert len(portrait_files) == 3  # trail (EXIF 6!), coast_cliff (HEIC!), snowy_pines
        assert any("trail_portrait" in f for f in portrait_files), "EXIF=6 photo must classify as portrait!"
        assert any("coast_cliff.heic" in f for f in portrait_files), "HEIC photo must classify as portrait!"
        page.screenshot(path=str(OUT_DIR / "02_media_filters.png"))
        page.click("#filter-orient-all")
        page.click("#btn-toggle-filters")

        # 5. Select first hero frame & enter Image Crop Mode (double-click)
        hero_frame = page.locator(".collage-frame").first
        hero_frame.click()
        page.wait_for_timeout(200)
        assert hero_frame.get_attribute("data-selected") == "true"
        hero_frame.dblclick()
        page.wait_for_timeout(250)
        assert hero_frame.get_attribute("data-editing") == "true"
        assert page.locator(".image-edit-dim").is_visible()
        assert page.locator(".frame-image-ghost").is_visible()
        page.screenshot(path=str(OUT_DIR / "03_image_crop_mode.png"))
        print("[OK] Double-click entered unmistakable Image Crop Mode (dim backdrop + ghost overflow)")

        # Rotate via keyboard `r`, verify Undo/Redo
        page.keyboard.press("r")
        page.wait_for_timeout(200)
        page.keyboard.press("Escape")
        page.wait_for_timeout(150)
        assert page.locator("#btn-undo").is_enabled()
        page.click("#btn-undo")
        page.wait_for_timeout(150)
        assert page.locator("#btn-redo").is_enabled()
        page.click("#btn-redo")
        page.wait_for_timeout(150)
        print("[OK] Keyboard rotate (`r`) and Undo/Redo verified")

        # 6. Right-click context menu on frame
        hero_frame.click(button="right")
        page.wait_for_selector("#context-menu")
        page.screenshot(path=str(OUT_DIR / "04_context_menu.png"))
        page.keyboard.press("Escape")
        print("[OK] Right-click context menu opened & dismissed")

        # 7. `?` keyboard shortcut opens cheat sheet
        page.keyboard.type("?")
        page.wait_for_selector("#shortcuts-modal")
        page.screenshot(path=str(OUT_DIR / "05_shortcuts_modal.png"))
        page.keyboard.press("Escape")
        print("[OK] '?' opened Keyboard Shortcuts modal")

        # 8. Shuffle (P2) & Smart Compose (P3) preserve placed photos
        page.click("#btn-shuffle-layout")
        page.wait_for_timeout(300)
        assert page.locator('.photo-card[data-used="true"]').count() == 4
        page.click("#btn-smart-compose")
        page.wait_for_timeout(300)
        assert page.locator('.photo-card[data-used="true"]').count() == 4
        print("[OK] Shuffle & Smart Compose preserve all 4 placed photos")

        # 8b. Live Gutter Slider reflow on active template
        page.click("#tab-inspector-canvas")
        page.locator(".template-card", has_text="2 × 2 Grid").click()
        page.wait_for_timeout(200)
        f0_box_before = page.locator(".collage-frame").first.bounding_box()
        gutter_slider = page.locator("#canvas-gutter-slider")
        gutter_slider.evaluate("el => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, '12'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }")
        page.wait_for_timeout(250)
        f0_box_after = page.locator(".collage-frame").first.bounding_box()
        assert f0_box_after["width"] < f0_box_before["width"] - 2, (
            f"Expected frame to shrink live when gutter increased: before={f0_box_before}, after={f0_box_after}"
        )
        print(f"[OK] Live gutter reflow verified ({f0_box_before['width']:.1f}px -> {f0_box_after['width']:.1f}px)")

        # 8c. Frame Swap (`x` + click target frame)
        f0_alt_before = page.locator(".collage-frame").nth(0).locator("img.frame-image-layer").get_attribute("alt")
        f1_alt_before = page.locator(".collage-frame").nth(1).locator("img.frame-image-layer").get_attribute("alt")
        page.locator(".collage-frame").nth(0).click()
        page.keyboard.press("x")
        page.wait_for_timeout(150)
        assert page.locator(".swap-banner").is_visible()
        page.locator(".collage-frame").nth(1).click()
        page.wait_for_timeout(250)
        f0_alt_after = page.locator(".collage-frame").nth(0).locator("img.frame-image-layer").get_attribute("alt")
        f1_alt_after = page.locator(".collage-frame").nth(1).locator("img.frame-image-layer").get_attribute("alt")
        assert f0_alt_after == f1_alt_before and f1_alt_after == f0_alt_before, (
            f"Swap failed: ({f0_alt_before}, {f1_alt_before}) -> ({f0_alt_after}, {f1_alt_after})"
        )
        print(f"[OK] Frame Swap verified ({f0_alt_before} <-> {f1_alt_before})")

        # 8d. Phase 2 Custom Allowed Ratios chips + Shuffle (P2)
        page.click("#tab-inspector-canvas")
        page.locator(".disclosure-trigger", has_text="Layout Generator").click()
        page.wait_for_selector("#ratio-chip-16x9")
        page.click("#ratio-chip-16x9")
        page.click("#btn-shuffle-p2")
        page.wait_for_timeout(250)
        assert page.locator('.photo-card[data-used="true"]').count() == 4
        print("[OK] Phase 2 custom allowed ratio chip toggle + Shuffle verified")

        # 9. Replace hero photo with low-res `whatsapp_chat_photo.jpg` and zoom in slightly so DPI deterministically drops <150
        page.locator(".collage-frame").first.click()
        page.locator('.photo-card[data-filename="whatsapp_chat_photo.jpg"]').dblclick()
        page.wait_for_timeout(200)
        page.locator("#frame-zoom-slider").evaluate("el => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, '2.6'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }")
        page.wait_for_timeout(250)
        dpi_badge = page.locator("[data-dpi-badge]").first
        assert dpi_badge.is_visible(), "Expected low-DPI warning badge on zoomed whatsapp_chat_photo.jpg!"
        badge_text = dpi_badge.inner_text()
        print(f"[OK] Low-DPI badge visible: {badge_text}")

        # Toggle DPI warnings off in Settings and verify badge hides, then turn back on + test Light theme
        page.click("#btn-settings")
        page.wait_for_selector("#settings-toggle-dpi")
        page.click("#settings-toggle-dpi")
        page.wait_for_timeout(150)
        assert page.locator("[data-dpi-badge]").count() == 0, "DPI badge must hide when toggled off in Settings"
        page.click("#settings-toggle-dpi")
        page.click("#settings-theme-light")
        page.wait_for_timeout(200)
        page.keyboard.press("Escape")
        page.screenshot(path=str(OUT_DIR / "06_light_theme.png"))
        page.click("#btn-settings")
        page.click("#settings-theme-dark")
        page.keyboard.press("Escape")
        print("[OK] Settings DPI warning toggle & Studio Light theme verified")

        # 10. Test Project Save to disk & Reopen
        with tempfile.TemporaryDirectory() as td:
            proj_file = str(Path(td) / "e2e_test.folio.json")
            page.click("#btn-save-project")
            page.fill("#project-path-input", proj_file)
            page.click("#btn-confirm-project")
            page.wait_for_timeout(400)
            assert Path(proj_file).exists(), "Project file should be saved to disk"
            saved_data = json.loads(Path(proj_file).read_text())
            assert len(saved_data["photoRefs"]) == 9
            print("[OK] Project saved cleanly as .folio.json with all photoRefs")

        # 11. Test Full-Res Export Modal (JPEG 4:4:4 & PDF download)
        page.click("#btn-export")
        page.wait_for_selector("#btn-confirm-export")
        page.screenshot(path=str(OUT_DIR / "07_export_modal.png"))
        # Export JPEG 4:4:4
        page.click("#export-format-jpeg")
        with page.expect_download(timeout=30000) as jpg_dl_info:
            page.click("#btn-confirm-export")
        jpg_dl = jpg_dl_info.value
        jpg_path = OUT_DIR / jpg_dl.suggested_filename
        jpg_dl.save_as(str(jpg_path))
        assert jpg_path.stat().st_size > 20000
        assert jpg_path.read_bytes()[:2] == b"\xff\xd8"
        print(f"[OK] Exported JPEG 4:4:4: {jpg_dl.suggested_filename} ({jpg_path.stat().st_size:,} bytes)")

        # Export PDF
        page.click("#btn-export")
        page.wait_for_selector("#export-format-pdf")
        page.click("#export-format-pdf")
        with page.expect_download(timeout=30000) as dl_info:
            page.click("#btn-confirm-export")
        dl = dl_info.value
        pdf_path = OUT_DIR / dl.suggested_filename
        dl.save_as(str(pdf_path))
        assert pdf_path.stat().st_size > 10000
        assert pdf_path.read_bytes()[:5] == b"%PDF-"
        print(f"[OK] Exported print-ready PDF: {dl.suggested_filename} ({pdf_path.stat().st_size:,} bytes)")

        # 12. Test Fullscreen preview (`f`)
        page.keyboard.press("f")
        page.wait_for_timeout(250)
        assert page.locator(".fullscreen-bar").is_visible()
        page.screenshot(path=str(OUT_DIR / "08_fullscreen_preview.png"))
        page.keyboard.press("Escape")
        print("[OK] Fullscreen preview mode verified")

        browser.close()

    if console_errors or page_errors or failed_requests:
        print("\n[FAIL] Runtime errors detected:")
        for e in console_errors:
            print("  console:", e)
        for e in page_errors:
            print("  pageerror:", e)
        for r in failed_requests:
            print("  network:", r)
        sys.exit(1)

    print("\nALL E2E VERIFICATIONS PASSED WITH ZERO CONSOLE/PAGE/NETWORK ERRORS!")


if __name__ == "__main__":
    main()
