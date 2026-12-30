"""Profile the local guest list in Chromium and check paging across the first 50 notes."""

import os
from statistics import median

from playwright.sync_api import sync_playwright


SEED = """
async count => {
  const guest = JSON.parse(localStorage['smartnotes:guest:session']).user.id;
  if (!guest.startsWith('guest_')) throw Error('Expected an isolated guest session');
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('smartnotes:notes:' + guest);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction('notes', 'readwrite');
  const store = tx.objectStore('notes');
  const [seed] = await new Promise((resolve, reject) => {
    const req = store.getAll(null, 1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  if (seed.ownerId !== guest || seed.title !== 'SeedNote') throw Error('Unexpected seed');
  store.delete(seed.id);
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const title = 'Bench' + String(i).padStart(4, '0');
    const content = '<p>' + title + '</p><p>' + 'a word '.repeat(140) + '</p>';
    store.add({
      ...seed, id: crypto.randomUUID(), title, content,
      updatedAt: new Date(now - 1000 - i * 10).toISOString(), order: seed.order - i,
      pages: [{...seed.pages[0], id: crypto.randomUUID(), content}]
    });
  }
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}
"""

PROFILE = """
window.listProfile = {};
const stamp = key => window.listProfile[key] = performance.now();
const openDatabase = indexedDB.open;
indexedDB.open = function(...args) {
  const request = openDatabase.apply(this, args);
  if (args[0].startsWith('smartnotes:notes:')) {
    stamp('open');
    request.addEventListener('success', () => stamp('db'));
  }
  return request;
};
const getRecords = IDBIndex.prototype.getAllRecords;
if (getRecords) IDBIndex.prototype.getAllRecords = function(...args) {
  const request = getRecords.apply(this, args);
  stamp('read');
  request.addEventListener('success', () => stamp('rows'));
  return request;
};
new MutationObserver((changes, observer) => {
  if (document.body?.textContent.includes('Bench0000')) {
    stamp('dom');
    observer.disconnect();
    requestAnimationFrame(() => stamp('frame'));
  }
}).observe(document, {subtree: true, childList: true});
"""


def run(browser):
    context = browser.new_context(viewport={"width": 1360, "height": 850})
    page = context.new_page()
    page.set_default_timeout(10000)
    page.goto("http://localhost:3000/login")
    for label in ["Войти как гость", "Продолжить"]:
        page.get_by_text(label, exact=True).click()
    editor = page.locator(".tiptap[contenteditable=true]").first
    page.locator(".btn-fab").click()
    editor.click()
    page.keyboard.type("SeedNote")
    page.wait_for_timeout(1900)
    page.keyboard.press("Escape")
    editor.wait_for(state="hidden")
    page.evaluate(SEED, 1000)
    page.add_init_script(PROFILE)

    samples = []
    for _ in range(13):
        page.reload(wait_until="commit")
        page.get_by_text("Bench0000", exact=True).first.wait_for()
        page.wait_for_function("window.listProfile?.frame")
        page.wait_for_timeout(150)
        samples.append(page.evaluate("""() => ({
            ...window.listProfile,
            jsBytes: performance.getEntriesByType('resource')
              .filter(r => r.name.split('?')[0].endsWith('.js'))
              .reduce((a,r) => a + r.decodedBodySize, 0)
        })"""))
    print("Medians after warm-up, ms since navigation or decoded JS bytes")
    print({k: round(median(s[k] for s in samples[1:]), 1) for k in samples[-1]})

    scroll = page.locator(".content-scrollable").filter(has=page.locator("article.note-card")).last
    for target in ["Bench0059", "Bench0089"]:
        scroll.get_by_role("button", name="Показать еще").click()
        page.wait_for_timeout(450)
        scroll.evaluate("e => e.scrollTop = e.scrollHeight")
        page.get_by_text(target, exact=True).first.wait_for()
    page.get_by_text("Bench0089", exact=True).first.click(position={"x": 7, "y": 8})
    editor.click()
    assert "Bench0089" in editor.inner_text()
    page.keyboard.press("Escape")
    editor.wait_for(state="hidden")
    page.set_viewport_size({"width": 390, "height": 844})
    page.wait_for_timeout(500)
    scroll.evaluate("e => e.scrollTop = e.scrollHeight")
    page.get_by_text("Bench0089", exact=True).first.wait_for()
    assert scroll.locator("article.note-card").count() < 30
    print("Desktop paging, open and mobile scroll passed")
    context.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            run(chromium)
        finally:
            chromium.close()
