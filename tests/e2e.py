"""End-to-end smoke test: installs packs from the Subjects page (served from data/packs) and walks every screen.
Screenshots go to tests/out/ (or the dir given as first arg). Run: nix run .#test"""
import json, re, subprocess, time, sys
from playwright.sync_api import sync_playwright
S = sys.argv[1] if len(sys.argv) > 1 else "tests/out"
import os; os.makedirs(S, exist_ok=True)
srv = subprocess.Popen([sys.executable, "pipeline/serve.py", "8765"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
errors = []
try:
    with sync_playwright() as p:
        b = p.chromium.launch()
        pg = b.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
        pg.on("console", lambda m: m.type in ("error", "warning") and errors.append(m.text))
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto("http://localhost:8765/")
        pg.wait_for_selector("text=Getting started")
        pg.screenshot(path=f"{S}/0-start.png", full_page=True)
        # no catalog reachable (offline, or both pack sources down): the page leads with zip import
        pg.route("**/index.json", lambda r: r.fulfill(status=404, body="not found"))
        pg.click("a.btn:has-text('Add subjects')")
        pg.wait_for_selector("text=Couldn't load the subject list")
        pg.screenshot(path=f"{S}/0-hosted.png", full_page=True)
        pg.set_input_files("input[type=file]", "data/packs/9709.zip")
        pg.wait_for_selector("#toast:has-text('Mathematics:'):has-text('questions ready')", timeout=120000)
        pg.unroute("**/index.json")
        errors.clear()  # the faked 404s above are expected
        print("hosted import: ok")
        # served by `nix run .#serve`: install from the catalog
        pg.reload()
        pg.wait_for_selector("button:has-text('Install')")
        print("catalog:", pg.locator(".grid h2").all_inner_texts())
        pg.wait_for_selector("text=Convert from PapaCambridge")  # laptop server offers link conversion
        for name in ("Physics",):
            pg.click(f"section.card:has(h2:has-text('{name}')) button:has-text('Install')")
            pg.wait_for_selector(f"section.card:has(h2:has-text('{name}')) .tag:has-text('Installed')", timeout=120000)
        pg.screenshot(path=f"{S}/0-subjects.png", full_page=True)
        # pretend a newer Maths build is in the catalog: it should offer an update
        def newer(route):
            cat = route.fetch().json()
            for e in cat["subjects"]:
                if e["code"] == "9709": e["built"] = "9999-01-01"
            try:
                route.fulfill(json=cat)
            except Exception:  # the page navigated away while the home page's catalog check was in flight
                pass
        pg.route("**/packs/index.json", newer)
        pg.goto("http://localhost:8765/#/")  # the home card says so too
        pg.wait_for_selector("section.card:has(h2:has-text('Mathematics')) .tag:has-text('Update available')")
        print("home update badge: ok")
        pg.goto("http://localhost:8765/#/subjects")
        maths = "section.card:has(h2:has-text('Mathematics'))"
        pg.click(f"{maths} button:has-text('Update')")
        pg.wait_for_selector("#toast:has-text('Mathematics:'):has-text('questions ready')", timeout=120000)
        pg.unroute("**/packs/index.json")
        print("update path: ok")
        pg.goto("http://localhost:8765/#/")
        pg.wait_for_selector("text=Mathematics")
        pg.wait_for_selector("text=Physics")
        pg.screenshot(path=f"{S}/1-home.png")
        # practice physics, MCQ only
        pg.click("text=Practice >> nth=1")
        pg.wait_for_selector("text=Physics practice")
        pg.click("text=Paper 2 · AS Structured")
        pg.click("text=Paper 4 · A Level Structured")
        print("counter:", pg.inner_text(".actions .muted"))
        pg.screenshot(path=f"{S}/2-setup.png", full_page=True)
        pg.click("button:has-text('Start') >> nth=0")
        pg.wait_for_selector(".opts")
        pg.wait_for_function("document.querySelector('.qimg').complete && document.querySelector('.qimg').naturalWidth > 0")
        pg.click(".opt >> nth=1")
        pg.screenshot(path=f"{S}/3-mcq.png", full_page=True)
        pg.click("text=Next")
        pg.wait_for_selector(".opts")
        pg.click("text=End")
        pg.wait_for_selector("text=Session complete")
        pg.screenshot(path=f"{S}/4-summary.png", full_page=True)
        # full maths paper, structured self-mark
        pg.goto("http://localhost:8765/#/practice/9709")
        pg.click("text=Start paper")
        pg.wait_for_selector("textarea")
        # Maths questions offer a photo of the working, with or without AI marking
        print("photo prompt:", pg.inner_text("button:has-text('Add photo')"))
        pg.fill("textarea", "x = 2")
        pg.click("text=Show mark scheme")
        pg.wait_for_selector(".scores")
        pg.wait_for_function("[...document.querySelectorAll('.qimg')].every(i => i.complete && i.naturalWidth > 0)")
        pg.click(".score >> nth=2")
        pg.screenshot(path=f"{S}/5-selfmark.png", full_page=True)
        pg.click("text=Save & next")
        pg.wait_for_selector("text=Q2")
        # ending a full paper early still grades it against that session's thresholds
        pg.click("text=End")
        pg.wait_for_selector(".gradecard .grade")
        print("paper grade:", pg.inner_text(".gradecard").replace("\n", " | "))
        pg.screenshot(path=f"{S}/5b-paper-grade.png", full_page=True)
        pg.goto("http://localhost:8765/#/progress")
        pg.wait_for_selector("h3:has-text(\"By paper\")")
        maths_box = "section.card:has(h2:has-text('Mathematics')) .gradebox"
        pg.select_option(f"{maths_box} select", "A")
        pg.wait_for_selector(f"{maths_box} td:has-text('For A')")
        print("maths grade box:", pg.inner_text(maths_box).replace("\n", " | ")[:400])
        pg.screenshot(path=f"{S}/6-progress.png", full_page=True)
        pg.goto("http://localhost:8765/#/browse/9702")
        pg.click("details summary >> nth=0")
        pg.wait_for_selector(".qcell")
        pg.screenshot(path=f"{S}/7-browse.png", full_page=True)
        pg.goto("http://localhost:8765/#/settings")
        pg.wait_for_selector("text=AI marking")
        pg.wait_for_function("document.querySelectorAll('#models option').length > 0", timeout=20000)
        print("models in list:", pg.eval_on_selector_all("#models option", "o => o.length"))
        pg.screenshot(path=f"{S}/8-settings.png", full_page=True)
        # a progress file holding only unmarked answers: they wait on Practice, filled in, until marked
        pg.set_input_files("input[type=file][accept='.json']", "tests/fixtures/drafts-9709_s25_12.json")
        pg.wait_for_selector("#toast:has-text('Imported 11 unmarked answers')")
        pg.goto("http://localhost:8765/#/practice/9709")
        pg.wait_for_selector("h3:has-text('Waiting to be marked')")
        pg.click("tr:has-text('May/Jun 2025 · Paper 12') button:has-text('Mark')")
        pg.wait_for_selector("text=Your unmarked answer from before is filled in")
        assert "translate the graph" in pg.input_value("textarea")
        pg.screenshot(path=f"{S}/9-draft.png", full_page=True)
        pg.click("button:has-text('Mark later')")  # Q1 stays unmarked
        pg.wait_for_selector("text=Q2")
        pg.click("text=Show mark scheme")
        pg.click(".score >> nth=4")
        pg.click("text=Save & next")  # Q2 marked: its draft goes
        pg.wait_for_selector("text=Q3")
        pg.click("text=End")
        pg.wait_for_selector("text=10 answers waiting to be marked")
        pg.wait_for_selector("button:has-text('Mark it myself')")  # no key yet: no AI option
        print("drafts: ok")
        # whole paper marked by a fake OpenRouter: check what it is sent, review, save, grade
        sent = []
        def fake_ai(route):
            body = route.request.post_data_json
            sent.append(body)
            user = " ".join(c.get("text", "") for c in body["messages"][1]["content"] if c["type"] == "text")
            marks = int(re.search(r"QUESTION \((\d+) marks", user).group(1))
            route.fulfill(json={"model": "fake/model", "choices": [{"message": {"content": "```json\n" + json.dumps(
                {"score": marks // 2, "max": marks, "points": [{"part": "all", "awarded": marks // 2, "available": marks, "comment": "half"}], "feedback": "Fake marking."}) + "\n```"}}]})
        pg.route("https://openrouter.ai/api/v1/chat/completions", fake_ai)
        pg.goto("http://localhost:8765/#/settings")
        pg.fill("input[type=password]", "sk-or-test")
        pg.click("button:has-text('Save') >> nth=0")
        pg.goto("http://localhost:8765/#/practice/9709")
        pg.click("tr:has-text('May/Jun 2025 · Paper 12') a:has-text('Mark whole paper with AI')")
        pg.wait_for_selector("text=10 of 10 answers marked · 1 marked before", timeout=60000)  # Q2 was marked in the session above
        system = sent[0]["messages"][0]["content"]
        assert "Mathematics-Specific Marking Principles" in system and "marks are not deducted for errors" in system, system[:300]
        q5 = [b for b in sent if "4cos2x" in json.dumps(b) or "draw something" in json.dumps(b)]
        assert any("no photo of a drawing was provided" in json.dumps(b) for b in sent), "missing-sketch note not sent"
        print(f"markall: {len(sent)} AI requests, rules in system prompt, sketch note sent")
        pg.click(".markrow:has-text('Q3') .score >> nth=1")  # overrule one AI mark
        pg.screenshot(path=f"{S}/10-markall.png", full_page=True)
        pg.click("button:has-text('Save marks & see grade')")
        pg.wait_for_selector(".gradecard .grade")
        print("markall grade:", pg.inner_text(".gradecard").split("\n")[0:3])
        pg.unroute("https://openrouter.ai/api/v1/chat/completions")
        print("sw:", pg.evaluate("navigator.serviceWorker.getRegistrations().then(r => r.length)"))
        b.close()
except Exception:
    try: pg.screenshot(path=f"{S}/failure.png", full_page=True)
    except Exception: pass
    raise
finally:
    print("ERRORS:", errors)
    srv.terminate()
