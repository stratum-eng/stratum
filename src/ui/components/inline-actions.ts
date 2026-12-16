import { GITHUB_APP_SETUP_PATH } from "../../github/app-setup-refusal";

/**
 * Change page actions that run in place (SI-87).
 *
 * Every action on the change page (Promote, Push to the pull request, Mark
 * ready for review, Run evaluations again, Merge, Reject, the review verdicts,
 * Re-run on a check) is a plain `<form method="post">` and keeps working with
 * JavaScript off: the route redirects a form back to the change page, and a
 * refusal lands on the error page with Go back (#549).
 *
 * With JavaScript on, this script submits a form marked `data-inline-action`
 * in the background instead, so the press does not leave the page:
 *
 * - The pressed button shows its `data-pending` text and a spinner, the
 *   region it sits in is `aria-busy`, and every other action is
 *   `aria-disabled` until the answer comes back: one action at a time.
 * - The request asks for JSON (`Accept: application/json`), so a refusal comes
 *   back as the route's own `{ error, code }` rather than the error page. Its
 *   message is shown in a `role="alert"` callout in the same card, by the same
 *   rule the error page uses (src/middleware/html-errors.tsx): a 4xx message
 *   is written for the caller and shown; a 5xx can quote internals and is
 *   replaced by fixed copy, except GitHub's own refusal and "try again in N
 *   seconds". Focus stays on the button, which is usable again.
 * - On success the route still redirects a form to the change page, and
 *   `fetch` follows it, so the answer is the change page as the server now
 *   renders it. Each `data-change-region` of the open page is replaced with
 *   its counterpart from that page: the status badge, the Actions card, the
 *   evaluation and checks, the reviews. Nothing is rendered on the client, so
 *   the page and a reload can't disagree. A short result (`data-done-title`,
 *   `data-done`, and the pull request link for `data-done-link`) is put at the
 *   top of the card the button was in, and focus moves to it, so a keyboard
 *   or screen reader user is told what happened and is not left on `<body>`.
 *
 * A refusal that setting up the GitHub App fixes (SI-271) carries
 * `setupUrl`. When it is the one fixed setup path, the callout also links to
 * that path; the link's address is this script's own constant, never the
 * value from the response.
 *
 * Anything unexpected (a redirect somewhere else, a region missing from the
 * answer, a success that is not a page) falls back to loading the page the
 * normal way. Only DOM APIs that set text are used for anything that came in
 * a response; the regions swapped in are the server's own markup.
 *
 * Written as ES5 in a string, like the other inline scripts: there is no build
 * step for client code (AGENTS.md), and the page's CSP nonce lets it run.
 */
export const INLINE_ACTIONS_SCRIPT = `
(function () {
  if (!window.fetch || !window.DOMParser || !window.FormData || !window.URLSearchParams) return;
  if (!Element.prototype.closest) return;

  var GENERIC =
    "Something went wrong on our side. Reload the page to see where the change stands, then try again.";
  var OFFLINE =
    "Stratum could not be reached. Check your connection, then reload the page to see where the change stands.";
  var UNREADABLE =
    "Stratum answered, but the page could not be updated. Reload the page to see where the change stands.";
  var SETUP_PATH = ${JSON.stringify(GITHUB_APP_SETUP_PATH)};
  var busy = false;

  function messageFor(status, body) {
    if (status === 401) return "You're signed out. Sign in, then try again.";
    var error = body && typeof body.error === "string" && body.error.trim() ? body.error : null;
    var code = body ? body.code : undefined;
    if (!error) return GENERIC;
    if (status < 500) return error;
    if (status === 501) return error;
    if (status === 502 && code === "GITHUB_ERROR") return error;
    if (status === 503 && code === "PROMOTION_CHECK_UNAVAILABLE") return error;
    return GENERIC;
  }

  function clearResults() {
    var old = document.querySelectorAll("[data-action-result]");
    for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
  }

  function callout(kind, title, text) {
    var box = document.createElement("section");
    box.className =
      "callout action-result " + (kind === "error" ? "callout-danger" : "callout-success");
    box.setAttribute("data-action-result", "");
    var heading = document.createElement("h3");
    heading.className = "callout-title";
    heading.textContent = title;
    box.appendChild(heading);
    if (text) {
      var line = document.createElement("p");
      line.textContent = text;
      box.appendChild(line);
    }
    return box;
  }

  function cardTitle(card) {
    var h2 = card && card.querySelector("h2");
    return h2 ? h2.textContent.trim() : "";
  }

  /** Put a result at the top of a card, under its heading. */
  function place(card, box) {
    var h2 = card.querySelector("h2");
    if (h2 && h2.parentNode === card) card.insertBefore(box, h2.nextSibling);
    else card.insertBefore(box, card.firstChild);
  }

  function regionName(el) {
    var region = el.closest("[data-change-region]");
    return region ? region.getAttribute("data-change-region") : null;
  }

  /**
   * Where each textarea sits, so its draft can follow it into the new page:
   * its form's action and its name, numbered in page order (several reply
   * forms can share an action).
   */
  function draftKeys(areas) {
    var seen = {};
    var keys = [];
    for (var i = 0; i < areas.length; i++) {
      var form = areas[i].closest("form");
      var key = (form ? form.getAttribute("action") : "") + "|" + areas[i].name;
      seen[key] = (seen[key] || 0) + 1;
      keys.push(key + "|" + seen[key]);
    }
    return keys;
  }

  /**
   * Replace every region of the open page with the one the server just
   * rendered. What someone was typing survives: each textarea keeps its
   * current text, except that the one whose form was just sent drops the
   * text that went (and keeps anything typed after it).
   */
  function swap(doc, sentForm, sentText) {
    var drafts = {};
    var areas = document.querySelectorAll("[data-change-region] textarea");
    var oldKeys = draftKeys(areas);
    for (var a = 0; a < areas.length; a++) {
      var value = areas[a].value;
      if (areas[a].closest("form") === sentForm && value === sentText) value = "";
      if (value) drafts[oldKeys[a]] = value;
    }
    var current = document.querySelectorAll("[data-change-region]");
    var pairs = [];
    for (var i = 0; i < current.length; i++) {
      var name = current[i].getAttribute("data-change-region");
      var next = doc.querySelector('[data-change-region="' + name + '"]');
      if (!next) return false;
      pairs.push([current[i], document.importNode(next, true)]);
    }
    for (var j = 0; j < pairs.length; j++) pairs[j][0].parentNode.replaceChild(pairs[j][1], pairs[j][0]);
    var fresh = document.querySelectorAll("[data-change-region] textarea");
    var newKeys = draftKeys(fresh);
    for (var f = 0; f < fresh.length; f++) {
      var kept = drafts[newKeys[f]];
      if (kept) fresh[f].value = kept;
    }
    return true;
  }

  function reload(url) {
    window.location.assign(url || window.location.href);
  }

  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form || form.tagName !== "FORM" || !form.hasAttribute("data-inline-action")) return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (busy) return;
    busy = true;
    clearResults();

    var button = event.submitter || form.querySelector('button[type="submit"]');
    var label = button ? button.innerHTML : "";
    var region = form.closest("[data-change-region]");
    var card = form.closest(".card");
    var title = cardTitle(card);
    var name = regionName(form);
    if (button) {
      button.setAttribute("aria-disabled", "true");
      var pending = button.getAttribute("data-pending");
      if (pending) {
        button.textContent = pending;
        var spinner = document.createElement("span");
        spinner.className = "spinner-small";
        spinner.setAttribute("aria-hidden", "true");
        button.insertBefore(spinner, button.firstChild);
      }
    }
    if (region) region.setAttribute("aria-busy", "true");
    // One action at a time: the others say they are unavailable rather than
    // swallowing a press while this one runs.
    var held = [];
    var others = document.querySelectorAll("form[data-inline-action] button[type='submit']");
    for (var k = 0; k < others.length; k++) {
      if (others[k] !== button && !others[k].hasAttribute("aria-disabled")) {
        others[k].setAttribute("aria-disabled", "true");
        held.push(others[k]);
      }
    }

    function restore() {
      busy = false;
      if (region) region.removeAttribute("aria-busy");
      for (var h = 0; h < held.length; h++) held[h].removeAttribute("aria-disabled");
      if (button) {
        button.innerHTML = label;
        button.removeAttribute("aria-disabled");
      }
    }

    function fail(message, setup) {
      restore();
      var box = callout("error", "Not done", message);
      if (setup) {
        var setupLink = document.createElement("a");
        setupLink.href = SETUP_PATH;
        setupLink.textContent = "Set up the GitHub App";
        var setupLine = document.createElement("p");
        setupLine.appendChild(setupLink);
        box.appendChild(setupLine);
      }
      box.setAttribute("role", "alert");
      if (card) place(card, box);
      else form.parentNode.insertBefore(box, form);
    }

    function succeed(html, url) {
      var doc = new DOMParser().parseFromString(html, "text/html");
      if (!swap(doc, form, sentText)) return reload(url);
      busy = false;
      var doneTitle = form.getAttribute("data-done-title");
      if (!doneTitle) return;
      var box = callout("done", doneTitle, form.getAttribute("data-done"));
      if (form.hasAttribute("data-done-link")) {
        var pr = document.querySelector("[data-pr-link]");
        if (pr) {
          var link = document.createElement("a");
          link.href = pr.href;
          link.target = "_blank";
          link.rel = "noreferrer";
          link.textContent = "Open " + pr.textContent.trim() + " on GitHub";
          var line = document.createElement("p");
          line.appendChild(link);
          box.appendChild(line);
        }
      }
      box.setAttribute("tabindex", "-1");
      var target = null;
      var region2 = name && document.querySelector('[data-change-region="' + name + '"]');
      if (region2) {
        var cards = region2.classList.contains("card") ? [region2] : region2.querySelectorAll(".card");
        for (var i = 0; i < cards.length && !target; i++) {
          if (cardTitle(cards[i]) === title) target = cards[i];
        }
        if (!target && cards.length > 0) target = cards[0];
      }
      if (!target) target = document.querySelector(".card");
      if (!target) return;
      place(target, box);
      box.focus();
    }

    var body = new FormData(form);
    var sentArea = form.querySelector("textarea");
    var sentText = sentArea ? sentArea.value : null;
    fetch(form.action, {
      method: "POST",
      body: new URLSearchParams(body),
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    }).then(
      function (res) {
        var type = res.headers.get("Content-Type") || "";
        // Followed a redirect, so the action went through: whatever the page
        // load after it did is not the action's answer. Load the page.
        if (res.redirected && !res.ok) return reload(res.url);
        if (res.ok) {
          var landed = res.url ? new URL(res.url) : null;
          if (landed && landed.pathname !== window.location.pathname) return reload(res.url);
          if (type.indexOf("text/html") === -1) return reload();
          return res.text().then(function (html) {
            succeed(html, res.url);
          });
        }
        return res.json().then(
          function (body) {
            var setup =
              res.status < 500 && !!body && typeof body === "object" && body.setupUrl === SETUP_PATH;
            fail(messageFor(res.status, body), setup);
          },
          function () {
            fail(messageFor(res.status, null));
          },
        );
      },
      function () {
        fail(OFFLINE);
      },
    ).then(undefined, function () {
      // The answer arrived but could not be read or applied: the action may
      // have gone through, so it is not sent again. The page says where things stand.
      fail(UNREADABLE);
    });
  });
})();
`;
