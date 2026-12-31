# luxarch:browser-smoke-journeys asset v3 - emitted once by `luxarch --emit browser-smoke-journeys`; this file is yours, and re-emitting never replaces it.
"""This repo's browser-smoke settings, sign-in and journeys (tests/browser/journeys.py). YOURS.

`make smoke-browser` runs it with the guard's conftest.py and test_pages.py beside it. Write each
journey as a person uses the page: find things by role and label (`page.get_by_role("button",
name="Save")`, `page.get_by_label("Email")`), let Playwright's auto-waiting and `expect(...)` wait,
and never sleep. Logic belongs in the pytest suite; a journey proves the browser half (an HTMX swap
lands, a form posts, a script runs). --playbook browser-smoke.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from playwright.sync_api import Page

# --- EDIT THIS: the signed-in roles every page is judged as, one dev-stack test user each. A role
# `member` signs in with the credentials sign_in takes (below), from the environment (or the
# git-ignored SMOKE_BROWSER_ENV_FILE): SMOKE_BROWSER_MEMBER_USER and SMOKE_BROWSER_MEMBER_PASSWORD, or
# SMOKE_BROWSER_MEMBER_PASSWORD alone for a sign-in with no user name (a PIN). A role missing any of
# them fails the run. Empty: every page is judged signed out only, and a page that needs a sign-in
# fails.
ROLES: tuple[str, ...] = ()

# --- EDIT THIS: pages only some of ROLES may open, each with those roles: `{"/admin": ("admin",)}`.
# Each listed role must open the page, every other role must be refused it (401, 403 or sent
# elsewhere), and it must be refused signed out.
PAGES_FOR: dict[str, tuple[str, ...]] = {}

# --- EDIT THIS: pages the smoke must not visit, each with the reason (shown in every run). A page
# whose visit changes state is one: a GET logout ends the signed-in session the other pages use.
SKIP_PAGES: dict[str, str] = {}

# --- EDIT THIS: pages that send a signed-in person elsewhere on purpose (a landing page that forwards
# to the app), each with the reason: judged signed out as any page; signed in, their move is expected.
FORWARDS_SIGNED_IN: dict[str, str] = {}

# --- EDIT THIS: pages that answer an HTML fragment (what htmx swaps into a page), not a whole page,
# each with the reason (shown in every run). axe still judges a fragment's content, without the rules
# only a whole page can meet (a lang, a title, landmarks); a fragment path that answers a whole page
# fails the run.
FRAGMENTS: dict[str, str] = {}

# --- EDIT THIS: axe impacts that fail a page. `serious` and `critical` always do; add "moderate"
# (and "minor") to raise the bar.
AXE_FAIL_IMPACTS: set[str] = {"serious", "critical"}


# --- EDIT THIS: how a person signs in, through the app's real sign-in form. Called once per role per
# run on a page whose base URL is the stack; the browser state it leaves is saved and reused by every
# test of that role. Its parameters say what it takes: (page, user, password), or (page, password)
# for a sign-in with no user name (a PIN); nothing else. End it by waiting for something only a
# signed-in person sees, so a failed sign-in fails here and is never saved. For example (with
# `from playwright.sync_api import expect` at the top of this file):
#     page.goto("/login")
#     page.get_by_label("Email").fill(user)
#     page.get_by_label("Password").fill(password)
#     page.get_by_role("button", name="Sign in").click()
#     expect(page.get_by_role("button", name="Sign out")).to_be_visible()
def sign_in(page: Page, user: str, password: str) -> None:
    msg = "tests/browser/journeys.py: write sign_in for this app"
    raise NotImplementedError(msg)


# --- EDIT THIS: your journeys, one `test_*` function each. Fixtures: `anon_page` (signed out),
# `user_page` (signed in as the first role), `page_as("admin")` (signed in as a role). Each fails the
# journey on a console error, an uncaught exception or a failed request. For example:
# def test_a_new_event_appears_without_a_reload(user_page: Page) -> None:
#     user_page.goto("/events")
#     user_page.get_by_role("button", name="New event").click()
#     user_page.get_by_label("Title").fill("Standup")
#     user_page.get_by_role("button", name="Save").click()
#     expect(user_page.get_by_role("listitem").filter(has_text="Standup")).to_be_visible()
