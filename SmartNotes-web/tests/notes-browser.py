"""Run against localhost with Python Playwright, Chromium and psutil installed."""

import base64
import os
import time

import psutil
from playwright.sync_api import sync_playwright


def usage():
    private_bytes = cpu = 0
    for child in psutil.Process().children(recursive=True):
        try:
            if "chrome" in child.name():
                memory = child.memory_info()
                private_bytes += getattr(memory, "private", memory.rss)
                times = child.cpu_times()
                cpu += times.system + times.user
        except psutil.Error:
            continue
    return round(private_bytes / 1048576), cpu


def run(browser, stress):
    context = browser.new_context(viewport={"width": 1360, "height": 850})
    page = context.new_page()
    page.set_default_timeout(12000)
    page.goto("http://localhost:3000/login")
    for label in ["Войти как гость", "Продолжить"]:
        page.get_by_text(label, exact=True).click()

    fab = page.locator(".btn-fab")
    editor = page.locator(".tiptap[contenteditable=true]").first
    keyboard = page.keyboard

    def new():
        fab.click()
        editor.click()

    def reopen():
        page.get_by_text("SeedNote", exact=False).first.click(position={"x": 7, "y": 8})
        editor.click()

    new()
    keyboard.type("SeedNote")
    if not stress:
        page.wait_for_timeout(100)
        page.reload()
        for delay in [0, 100, 600, 1600]:
            reopen()
            keyboard.press("Control+End")
            keyboard.press("Enter")
            tag = f"existing{delay}"
            keyboard.insert_text(tag)
            page.wait_for_timeout(delay)
            page.reload()
            reopen()
            assert tag in editor.inner_text()
            page.reload()
            new()
            tag = f"newdraft{delay}"
            keyboard.insert_text(tag)
            page.wait_for_timeout(delay)
            page.reload()
            page.get_by_text(tag, exact=False).first.wait_for()
            print(f"Restored both edits at {delay} ms")

        reopen()
        with page.expect_file_chooser() as picker:
            page.get_by_title("Добавить изображение").first.click()
        image = page.evaluate("document.createElement('canvas').toDataURL().split(',')[1]")
        picker.value.set_files({
            "name": "test.png", "mimeType": "image/png", "buffer": base64.b64decode(image),
        })
        editor.locator("img").first.wait_for()
        page.wait_for_timeout(600)
        page.reload()
        reopen()
        page.wait_for_function("document.querySelector('.tiptap img')?.naturalWidth === 300")
        page.get_by_title("Добавить страницу").first.click()
        page.wait_for_timeout(350)
        editor.click()
        keyboard.insert_text("PageTwoTest")
        page.wait_for_timeout(150)
        page.reload()
        reopen()
        assert "SeedNote" in editor.inner_text()
        page.get_by_text("Page 2", exact=True).first.click()
        page.wait_for_timeout(400)
        assert "PageTwoTest" in editor.inner_text()
        print("Image and two pages restored")
        context.close()
        return

    page.wait_for_timeout(1900)
    cdp = context.new_cdp_session(page)
    cdp.send("Performance.enable")
    for mobile in [False, True]:
        if mobile:
            page.set_viewport_size({"width": 390, "height": 844})
            cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
        keyboard.press("Control+End")
        keyboard.press("Enter")
        keyboard.insert_text("test words " * 4500)
        page.wait_for_timeout(3400)
        page.evaluate("""window.longs = [];
            new PerformanceObserver(l => longs.push(...l.getEntries().map(e => e.duration)))
              .observe({type:'longtask'})""")
        _, before = usage()
        start = time.perf_counter()
        keyboard.type("more words " * 12, delay=32)
        page.wait_for_timeout(1800)
        seconds = time.perf_counter() - start
        memory, after = usage()
        tasks = page.evaluate("[longs.length, Math.max(0, ...longs)]")
        expected = editor.inner_text()
        print(f"{mobile=}, chars={len(expected)}, {seconds=:.2f}, CPU={after-before:.2f}s, "
              f"memory={memory} MiB, long tasks [count, max ms]={tasks}")
        for i in range(6):
            keyboard.press("Escape")
            if editor.is_visible():
                page.reload()
            reopen()
            page.wait_for_timeout(400)
            assert editor.inner_text() == expected
            if i in (0, 5):
                cdp.send("HeapProfiler.collectGarbage")
                metrics = cdp.send("Performance.getMetrics")["metrics"]
                heap = next(m["value"] for m in metrics if m["name"] == "JSHeapUsedSize")
                print(f"Open {i+1}, heap={heap/1048576:.1f} MiB, browser={usage()[0]} MiB")
    context.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        for stress in [False, True]:
            chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
            try:
                run(chromium, stress)
            finally:
                chromium.close()
