
/*
 * Udemy Local Quiz Translator v1.5.1
 * Chrome 138+ / English -> Japanese
 * On-device Translator API
 */
(() => {
  "use strict";

  const INSTANCE = "__udemyLocalQuizTranslatorV1";
  if (window[INSTANCE]) return;
  window[INSTANCE] = true;

  try {
    window.stopQuizTranslation?.();
  } catch (_) {}

  const LOG = "[Udemy Local Translator]";
  const LANGS = { sourceLanguage: "en", targetLanguage: "ja" };

  let translator = null;
  let creating = null;
  const lifetime = new AbortController();
  let seq = 0;
  let lastKey = "";
  let debounceTimer;
  let lastUrl = location.href;

  const cache = new Map();
  const INLINE_ATTRIBUTE = "data-udemy-quiz-inline";
  const INLINE_SELECTOR = `[${INLINE_ATTRIBUTE}]`;
  let inlineNodes = [];
  let lastRendered = null;

  // Inline translations appear directly on the Udemy page.
  const inlineStyles = document.createElement("style");
  inlineStyles.id = "udemy-quiz-inline-translator-styles";
  inlineStyles.textContent = `
    .udemy-quiz-inline-translation {
      box-sizing: border-box !important;
      display: block !important;
      flex-basis: 100%;
      grid-column: 1 / -1;
      min-width: 0;
      margin: 8px 0 12px !important;
      padding: 8px 11px !important;
      border-left: 3px solid #5289e8 !important;
      border-radius: 4px;
      background: rgba(82, 137, 232, .09) !important;
      color: inherit !important;
      font: inherit !important;
      line-height: 1.6 !important;
      list-style: none !important;
      overflow-wrap: anywhere;
      white-space: normal;
    }

    .udemy-quiz-inline-translation .uqt-text,
    .udemy-quiz-inline-translation .uqt-explanation {
      display: block;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .udemy-quiz-inline-translation .uqt-explanation {
      margin-top: 7px;
      padding-top: 7px;
      border-top: 1px solid rgba(82, 137, 232, .25);
    }

    .uqt-side-layer {
      position: fixed;
      z-index: 1000;
      overflow: hidden;
      pointer-events: none;
    }

    .uqt-side-layer .udemy-quiz-inline-translation.uqt-side {
      position: absolute !important;
      margin: 0 !important;
      pointer-events: auto;
    }
  `;
  (document.head || document.documentElement).append(inlineStyles);

  function clearInlineTranslations() {
    for (const node of document.querySelectorAll(INLINE_SELECTOR)) {
      node.remove();
    }
    inlineNodes = [];
    sideLayout = null;
    restoreShift();
  }

  function makeInlineTranslation(text, kind, explanation = "", anchor = null) {
    // Keep <ul>/<ol> children valid when an option is an <li>.
    const tag = anchor?.tagName === "LI" &&
      /^(UL|OL)$/.test(anchor.parentElement?.tagName || "")
      ? "li"
      : "div";

    const box = document.createElement(tag);
    box.className = "udemy-quiz-inline-translation";
    box.setAttribute(INLINE_ATTRIBUTE, kind);

    const translated = document.createElement("span");
    translated.className = "uqt-text";
    translated.textContent = text;

    box.append(translated);

    if (explanation) {
      const detail = document.createElement("span");
      detail.className = "uqt-explanation";
      detail.textContent = `解説\n${explanation}`;
      box.append(detail);
    }

    return box;
  }

  /*
   * Side layout: when the quiz column has enough empty space to the right of
   * the answer cards, translations float there in a fixed layer and follow
   * their originals on scroll. Otherwise they are inserted below (fallback).
   * Udemy centers the quiz column; in side mode only its horizontal margins
   * are overridden so the original and the translation are centered as a pair.
   * Udemy elements are never moved; only our own nodes are added.
   */
  const SIDE_MIN_WIDTH = 240;
  const SIDE_MAX_WIDTH = 560;
  const SIDE_GAP = 16;
  const SIDE_STACK_GAP = 8;
  const SHIFT_MIN_MARGIN = 24;
  const CENTERED_MIN_GAP = 40;
  let sideLayout = null;
  let shift = null;
  let relayoutFrame = 0;
  let relayoutFull = false;

  // Overflowing or not, a scroll container is the quiz column's boundary.
  function isScrollable(element) {
    return /(auto|scroll|overlay)/.test(getComputedStyle(element).overflowY);
  }

  // The nearest scroll container bounds both the free space and the clip area,
  // so translations never cover a sidebar next to the quiz column.
  function scrollParentOf(element) {
    for (let el = element.parentElement; el && el !== document.body; el = el.parentElement) {
      if (isScrollable(el)) return el;
    }
    return null;
  }

  function visibleRect(scroller) {
    const view = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    if (!scroller) return view;

    const r = scroller.getBoundingClientRect();
    return {
      left: Math.max(view.left, r.left),
      top: Math.max(view.top, r.top),
      right: Math.min(view.right, r.right),
      bottom: Math.min(view.bottom, r.bottom)
    };
  }

  // Returns where the side column starts and how wide it can be, or null.
  // A box may be as wide as the original column, but at least SIDE_MAX_WIDTH.
  function sideColumn(cards, scroller) {
    const rects = cards.map(c => c.getBoundingClientRect());
    const cardsRight = Math.max(...rects.map(r => r.right));
    const cardsWidth = cardsRight - Math.min(...rects.map(r => r.left));
    const limit = visibleRect(scroller).right;
    const space = limit - cardsRight - SIDE_GAP * 2;

    if (space < SIDE_MIN_WIDTH) return null;
    return {
      left: cardsRight + SIDE_GAP,
      width: Math.min(space, Math.max(SIDE_MAX_WIDTH, cardsWidth))
    };
  }

  function horizontalGaps(el) {
    const parent = el.parentElement;
    const ps = getComputedStyle(parent);
    const p = parent.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const contentLeft = p.left + parseFloat(ps.paddingLeft) + parseFloat(ps.borderLeftWidth);
    const contentRight = p.right - parseFloat(ps.paddingRight) - parseFloat(ps.borderRightWidth);
    return { left: r.left - contentLeft, right: contentRight - r.right, contentLeft, width: r.width };
  }

  // Innermost ancestor holding the whole quiz that is centered in its parent
  // (margin auto, flex, or grid centering all look the same geometrically).
  function centeredColumn(quiz, scroller) {
    const { cards, header } = quiz.nodes;
    for (let el = cards[0].parentElement; el && el.parentElement; el = el.parentElement) {
      if (el === scroller || el === document.body) break;
      if (header && !el.contains(header)) continue;
      if (!cards.every(card => el.contains(card))) continue;

      const gaps = horizontalGaps(el);
      if (gaps.left > CENTERED_MIN_GAP && Math.abs(gaps.left - gaps.right) <= 4) {
        return { el, ...gaps };
      }
    }
    return null;
  }

  function applyShift(el, marginLeft) {
    shift = {
      el,
      applied: `${Math.round(marginLeft)}px`,
      previous: ["margin-left", "margin-right"].map(name => ({
        name,
        value: el.style.getPropertyValue(name),
        priority: el.style.getPropertyPriority(name)
      }))
    };
    el.style.setProperty("margin-left", shift.applied, "important");
    el.style.setProperty("margin-right", "auto", "important");
  }

  function restoreShift() {
    if (!shift) return;
    for (const { name, value, priority } of shift.previous) {
      if (value) shift.el.style.setProperty(name, value, priority);
      else shift.el.style.removeProperty(name);
    }
    shift = null;
  }

  // Left margin that centers original + translation as a pair, or null when
  // the column is already at least that far left.
  function shiftTarget(column, scroller) {
    const room = visibleRect(scroller).right - column.contentLeft;
    const translationWidth = Math.max(SIDE_MAX_WIDTH, column.width);
    const pair = column.width + SIDE_GAP * 2 + translationWidth;
    const target = Math.max(SHIFT_MIN_MARGIN, (room - pair) / 2);
    return target < column.left - 1 ? target : null;
  }

  // Move the centered column left so original + translation are centered together.
  function shiftForSide(quiz, scroller) {
    const column = centeredColumn(quiz, scroller);
    if (!column) return;

    const target = shiftTarget(column, scroller);
    if (target !== null) applyShift(column.el, target);
  }

  // Udemy can finish centering the column after the first render, or re-render
  // the column and drop the override. Either way the layout must be rebuilt.
  function shiftIsStale(quiz, scroller) {
    if (shift) {
      return !shift.el.isConnected ||
        shift.el.style.getPropertyValue("margin-left") !== shift.applied;
    }
    const column = centeredColumn(quiz, scroller);
    return !!column && shiftTarget(column, scroller) !== null;
  }

  function showSideTranslations(quiz, questionJa, answersJa, scroller) {
    const cards = quiz.nodes.cards;
    const reference = getComputedStyle(cards[0]);

    const layer = document.createElement("div");
    layer.className = "uqt-side-layer";
    layer.setAttribute(INLINE_ATTRIBUTE, "layer");
    layer.style.color = reference.color;
    layer.style.fontFamily = reference.fontFamily;
    layer.style.fontSize = reference.fontSize;

    const items = [{
      anchor: quiz.nodes.header?.isConnected ? quiz.nodes.header : cards[0],
      box: makeInlineTranslation(questionJa, "question")
    }];

    cards.forEach((card, i) => {
      items.push({
        anchor: card,
        box: makeInlineTranslation(answersJa[i].ja, "answer", answersJa[i].explanationJa)
      });
    });

    for (const { box } of items) {
      box.classList.add("uqt-side");
      layer.append(box);
      inlineNodes.push(box);
    }

    // Side boxes can be taller than the quiz. The spacer extends the page
    // after the last answer so the scroll container can reach every box.
    const last = cards[cards.length - 1];
    const spacer = document.createElement(last.tagName === "LI" ? "li" : "div");
    spacer.setAttribute(INLINE_ATTRIBUTE, "spacer");
    spacer.style.cssText = "display:block;height:0;margin:0;padding:0;list-style:none;";
    last.after(spacer);

    document.body.append(layer);
    sideLayout = { quiz, layer, items, cards, scroller, spacer };
    positionSide();
  }

  function positionSide() {
    if (!sideLayout) return true;
    const { quiz, layer, items, cards, scroller, spacer } = sideLayout;

    if (shiftIsStale(quiz, scroller)) return false;

    const column = sideColumn(cards, scroller);
    if (!column) return false;

    // A sidebar opening or closing changes the width without a resize event;
    // the column shift must then be recalculated.
    const clip = visibleRect(scroller);
    const clipWidth = clip.right - clip.left;
    if (sideLayout.clipWidth === undefined) sideLayout.clipWidth = clipWidth;
    else if (Math.abs(sideLayout.clipWidth - clipWidth) > 1) return false;

    Object.assign(layer.style, {
      left: `${clip.left}px`,
      top: `${clip.top}px`,
      width: `${Math.max(0, clip.right - clip.left)}px`,
      height: `${Math.max(0, clip.bottom - clip.top)}px`
    });

    // Align each box with its original; push down when the previous box is taller.
    let previousBottom = -Infinity;
    for (const { anchor, box } of items) {
      const top = Math.max(anchor.getBoundingClientRect().top, previousBottom + SIDE_STACK_GAP);
      box.style.left = `${column.left - clip.left}px`;
      box.style.top = `${top - clip.top}px`;
      box.style.width = `${column.width}px`;
      previousBottom = top + box.offsetHeight;
    }

    // Grow only by what the boxes overflow below the last answer.
    const overflow = previousBottom - cards[cards.length - 1].getBoundingClientRect().bottom;
    spacer.style.height = `${Math.max(0, Math.ceil(overflow) + SIDE_STACK_GAP)}px`;

    return true;
  }

  // Scroll and content changes only reposition. A resize changes the free
  // width, so the layout is rebuilt from the cached translations.
  function relayout() {
    const full = relayoutFull;
    relayoutFrame = 0;
    relayoutFull = false;
    if (!lastRendered) return;

    const { quiz, questionJa, answersJa } = lastRendered;
    if (quiz.nodes.cards.some(card => !card.isConnected)) return;

    if (!full && positionSide()) return;
    showInlineTranslations(quiz, questionJa, answersJa);
  }

  function requestRelayout() {
    if (!relayoutFrame) relayoutFrame = requestAnimationFrame(relayout);
  }

  function requestFullRelayout() {
    relayoutFull = true;
    requestRelayout();
  }

  addEventListener("scroll", requestRelayout, { capture: true, passive: true });
  addEventListener("resize", requestFullRelayout, { passive: true });

  function showInlineTranslations(quiz, questionJa, answersJa) {
    clearInlineTranslations();
    const cards = quiz.nodes.cards;
    if (!cards.length || cards.some(card => !card.isConnected)) return;

    const scroller = scrollParentOf(cards[0]);
    shiftForSide(quiz, scroller);
    if (sideColumn(cards, scroller)) {
      showSideTranslations(quiz, questionJa, answersJa, scroller);
      return;
    }
    restoreShift();

    // The translated question goes between the original question and first answer.
    const questionBox = makeInlineTranslation(
      questionJa, "question", "", cards[0]
    );
    cards[0].before(questionBox);
    inlineNodes.push(questionBox);

    // Each translated choice follows its original choice without changing the input.
    cards.forEach((card, i) => {
      const translated = answersJa[i];
      const answerBox = makeInlineTranslation(
        translated.ja,
        "answer",
        translated.explanationJa,
        card
      );
      card.after(answerBox);
      inlineNodes.push(answerBox);
    });
  }

  function inlineIsCurrent(quiz) {
    return !!lastRendered &&
      lastRendered.quiz.nodes.header === quiz.nodes.header &&
      lastRendered.cards.length === quiz.nodes.cards.length &&
      lastRendered.cards.every((card, i) =>
        card === quiz.nodes.cards[i] && card.isConnected
      ) &&
      inlineNodes.length === quiz.nodes.cards.length + 1 &&
      inlineNodes.every(node => node.isConnected);
  }

  // A model download needs user activation, so it waits for the first page click.
  function startOnFirstGesture() {
    const start = () => {
      document.removeEventListener("pointerdown", start, true);
      document.removeEventListener("keydown", start, true);
      void initialize();
    };
    const options = { capture: true, signal: lifetime.signal };
    document.addEventListener("pointerdown", start, options);
    document.addEventListener("keydown", start, options);
    console.info(LOG, "Waiting for a page click to download the translation model.");
  }

  async function initialize() {
    if (lifetime.signal.aborted) return;
    if (translator) {
      schedule(true);
      return;
    }

    if (creating) return;

    if (
      typeof Translator === "undefined" ||
      typeof Translator.create !== "function"
    ) {
      console.warn(LOG, "Translator API is unavailable. Chrome 138+ desktop is required.");
      return;
    }

    try {
      const promise = Translator.create({
        ...LANGS,
        monitor(m) {
          m.addEventListener("downloadprogress", e => {
            console.info(LOG, `Model download ${Math.round(e.loaded * 100)}%`);
          });
        }
      });

      creating = promise;
      const instance = await promise;
      if (lifetime.signal.aborted) {
        instance.destroy?.();
        return;
      }
      translator = instance;

      lastKey = "";
      schedule(true);
    } catch (error) {
      console.error(LOG, "Failed to start the translator.", error);
    } finally {
      creating = null;
    }
  }

  async function autoStart() {
    if (typeof Translator === "undefined") {
      console.warn(LOG, "Translator API is unavailable. Chrome 138+ desktop is required.");
      return;
    }

    try {
      const availability = await Translator.availability(LANGS);
      if (lifetime.signal.aborted) return;

      if (availability === "available") {
        void initialize();
      } else if (availability === "downloadable" || availability === "downloading") {
        startOnFirstGesture();
      } else {
        console.warn(LOG, `English to Japanese translation is ${availability}.`);
      }
    } catch (error) {
      console.error(LOG, "Failed to check translator availability.", error);
    }
  }

  // Extract Udemy question and answer elements.
  const CONTROL =
    'input[type="radio"],input[type="checkbox"],' +
    '[role="radio"],[role="checkbox"]';

  function isAfter(a, b) {
    return !!(
      a.compareDocumentPosition(b) &
      Node.DOCUMENT_POSITION_FOLLOWING
    );
  }

  function findText(pattern) {
    const walk = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT
    );

    let n;

    while ((n = walk.nextNode())) {
      if (n.parentElement?.closest(INLINE_SELECTOR)) continue;

      if (pattern.test((n.nodeValue || "").trim())) {
        return n;
      }
    }

    return null;
  }

  // innerText includes the visible injected translations. Temporarily hide
  // only our nodes while reading the original answer and feedback text.
  function originalInnerText(element) {
    const nodes = [...element.querySelectorAll(INLINE_SELECTOR)];
    if (!nodes.length) return element.innerText || "";

    const previous = nodes.map(node => ({
      node,
      value: node.style.getPropertyValue("display"),
      priority: node.style.getPropertyPriority("display")
    }));

    try {
      nodes.forEach(node => node.style.setProperty("display", "none", "important"));
      return element.innerText || "";
    } finally {
      for (const { node, value, priority } of previous) {
        if (value) node.style.setProperty("display", value, priority);
        else node.style.removeProperty("display");
      }
    }
  }

  function cardOf(control) {
    let cur = control;
    let best = control.matches("input") ? control.parentElement : control;

    while (
      cur.parentElement &&
      cur.parentElement !== document.body
    ) {
      const p = cur.parentElement;

      if (p.querySelectorAll(CONTROL).length !== 1) {
        break;
      }

      const text = originalInnerText(p).trim();

      if (text.length >= 8 && text.length < 6000) {
        best = p;
      }

      cur = p;
    }

    return best;
  }

  function linesOf(text) {
    return text.split(/\n+/).map(line => line.trim()).filter(Boolean);
  }

  function rangeText(range) {
    const fragment = range.cloneContents();
    fragment.querySelectorAll(`${INLINE_SELECTOR}, script, style, [hidden]`).forEach(node => node.remove());
    // A detached fragment has no rendered innerText. Mark block boundaries
    // before reading textContent, leaving adjacent inline text untouched.
    const blocks = "p, div, li, pre, blockquote, section, h1, h2, h3, h4, h5, h6, br, button";
    for (const node of fragment.querySelectorAll(blocks)) {
      node.before("\n");
      node.after("\n");
    }
    return linesOf(fragment.textContent).join("\n");
  }

  // Keep buttons that act as choice controls.
  const ANSWER_BUTTON = 'button:not([role="radio"], [role="checkbox"]), [role="button"]';

  // Ignore formatting whitespace, but never skip a choice's text node.
  function adjacentNode(node, direction) {
    let next = node[direction];
    while (next && (next.nodeType === Node.COMMENT_NODE ||
      (next.nodeType === Node.TEXT_NODE && !next.data.trim()))) {
      next = next[direction];
    }
    return next;
  }

  function visible(element) {
    return element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
  }

  const RESULT_WORD = /^(Correct|Incorrect|Try again)$/i;
  // A bare result word can itself be the choice. Only trust the same text
  // node we saw before grading, never the order of two result-like words.
  const choiceWords = new WeakMap();

  function inlineBadge(span, choiceButton, hasOtherFeedback) {
    if (!/^(Correct|Incorrect|Try again)$/.test(span.textContent.trim()) || !visible(span)) return false;
    const before = adjacentNode(span, "previousSibling");
    const after = adjacentNode(span, "nextSibling");
    function inlineText(node) {
      if (node?.nodeType === Node.TEXT_NODE) return node.data.trim();
      if (node?.nodeType !== Node.ELEMENT_NODE || !visible(node)) return "";
      if (node !== choiceButton && node.matches(ANSWER_BUTTON)) return "";
      return getComputedStyle(node).display.startsWith("inline") ? node.innerText?.trim() || "" : "";
    }

    const left = inlineText(before);
    const right = inlineText(after);
    if (left && right) return false; // A word inside a formatted sentence.
    const peer = left ? before : after;
    const text = left || right;
    if (!text) return false;
    if (RESULT_WORD.test(text)) {
      const node = peer.nodeType === Node.TEXT_NODE ? peer : peer.firstChild;
      return choiceWords.get(node) === text;
    }
    if (peer === choiceButton || peer.matches?.("label")) return true;
    // An isolated leading span may start a word or a sentence. Require a
    // word break and independent evidence of grading on another card.
    if (!left) {
      return peer.matches?.("span:not([role])") && span.nextSibling !== peer &&
        !/^[a-z]/.test(right) && hasOtherFeedback();
    }
    // Keep joined words such as AutoCorrect unless a feedback block follows.
    const separated = span.previousSibling !== before || /\s$/.test(before.textContent) ||
      /^\s/.test(span.textContent);
    if (!separated && !after?.matches?.("p, div, br")) return false;
    return before.nodeType === Node.TEXT_NODE || before.matches("span:not([role])");
  }

  function answerText(element, range, { control, label, choiceButton, badge }) {
    if (!range && !badge && !element.querySelector(ANSWER_BUTTON)) {
      return linesOf(originalInnerText(element)).join("\n");
    }

    // Keep CSS line boundaries and visibility when omitting inline actions
    // or reading part of a card. A detached clone loses those styles.
    const parts = [];
    function visit(node, collapseSpace) {
      if (range && !range.intersectsNode(node)) return;
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(collapseSpace ? node.data.replace(/[ \t\n\r]+/g, " ") : node.data);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node === badge || node.matches(INLINE_SELECTOR)) return;
      const { display, visibility, whiteSpaceCollapse } = getComputedStyle(node);
      if (display === "none" || visibility === "hidden") return;
      const action = node.matches(ANSWER_BUTTON) && node !== choiceButton &&
        !node.contains(control) && !node.contains(label);
      if (action || node.tagName === "BR") {
        parts.push("\n");
        return;
      }
      const block = !display.startsWith("inline") && display !== "contents";
      if (block) parts.push("\n");
      node.childNodes.forEach(child => visit(child, whiteSpaceCollapse === "collapse"));
      if (block) parts.push("\n");
    }
    visit(element);
    return linesOf(parts.join("")).join("\n");
  }

  function readAnswer(card, control, cards) {
    const native = control.matches("input");
    const label = native
      ? Array.from(control.labels || []).find(el => card.contains(el))
      : control;
    const action = /^(Explain this further|Show explanation)$/i;

    // Some native inputs use an adjacent button as their only visible label.
    const sibling = native && adjacentNode(control, "nextSibling");
    const caption = sibling?.matches?.(ANSWER_BUTTON) && sibling.innerText?.trim();
    const gradingAction = /^(Try again|Check(?: answers?)?|Submit(?: answers?)?)$/i;
    const choiceButton = caption && !action.test(caption) && !gradingAction.test(caption) ? sibling : null;

    const hasOtherFeedback = () => cards.some(other => other !== card &&
      [...other.querySelectorAll('[role="status"], span:not([role]):has(+ p, + div, + br)')]
        .some(el => visible(el) && RESULT_WORD.test(el.innerText?.trim())));
    const badge = [...card.querySelectorAll('[role="status"]')]
      .find(el => visible(el) && RESULT_WORD.test(el.innerText?.trim())) ||
      [...card.querySelectorAll("span:not([role])")].find(el => inlineBadge(el, choiceButton, hasOtherFeedback));
    const context = { control, label, badge };
    function textOf(element, range) {
      const text = answerText(element, range, context);
      // A separate label takes precedence over an auxiliary button.
      if (!choiceButton || (text && !RESULT_WORD.test(linesOf(text)[0]))) return text;
      if (label && answerText(label, null, context)) return text;
      return answerText(element, range, { ...context, choiceButton });
    }

    const details = [badge, ...(control.ariaDescribedByElements || [])];
    let source = "";
    let feedback = [];
    for (const detail of details) {
      if (!detail || !card.contains(detail) || !isAfter(control, detail) || !visible(detail)) continue;
      const range = document.createRange();
      range.selectNodeContents(card);
      range.setEndBefore(detail);
      source = textOf(card, range);
      // aria-describedby can point to the choice itself. Try the next
      // description or fall back to the label if this leaves no choice text.
      if (!source) continue;
      range.selectNodeContents(card);
      if (detail === badge) range.setStartAfter(badge);
      else range.setStartBefore(detail);
      feedback = linesOf(textOf(card, range));
      break;
    }

    if (!source) {
      const text = textOf(card);
      const labelText = label && label !== card && textOf(label);
      if (labelText && text.startsWith(labelText)) {
        source = labelText;
        feedback = linesOf(text.slice(labelText.length));
      } else {
        source = text;
      }
    }

    // A standalone result can occur inside a label or an ARIA control.
    // Keep the first line and ordinary phrases ending in "correct".
    const lines = linesOf(source);
    const boundary = lines.findIndex((line, i) => i > 0 && RESULT_WORD.test(line));
    if (boundary >= 0) {
      feedback = lines.slice(boundary).concat(feedback);
      source = lines.slice(0, boundary).join("\n");
    }
    const marker = badge?.innerText.trim() || feedback.find(line => RESULT_WORD.test(line));
    if (!marker && RESULT_WORD.test(source)) {
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.data.trim() === source && visible(node.parentElement)) {
          choiceWords.set(node, source);
          break;
        }
      }
    }
    return {
      source,
      selected: native ? control.checked : control.getAttribute("aria-checked") === "true",
      status: marker ? (/^correct$/i.test(marker) ? "correct" : "wrong") : "",
      explanation: feedback.filter(line => !RESULT_WORD.test(line) && !action.test(line)).join("\n")
    };
  }

  function extractQuiz() {
    const prefix = /^\s*(?:Question|질문)\s*(\d+)\s*:/i;
    const headerNode = findText(prefix);

    if (!headerNode) return null;

    const [heading, number] = headerNode.nodeValue.match(prefix);

    const footerNode = findText(
      new RegExp(
        `^(?:Question\\s*${number}\\s*of\\s*\\d+|\\d+\\s*의\\s*질문\\s*${number})$`,
        "i"
      )
    );

    const candidates = [
      ...document.querySelectorAll(CONTROL)
    ].filter(n =>
      isAfter(headerNode, n) &&
      (!footerNode || isAfter(n, footerNode))
    );

    const natives = candidates.filter(n =>
      n.matches("input")
    );

    const controls = natives.length >= 2
      ? natives
      : candidates.filter(n => n.matches("[role]"));

    if (
      controls.length < 2 ||
      controls.length > 12
    ) {
      return null;
    }

    const cards = controls.map(cardOf);

    const answers = cards.map((card, i) => readAnswer(card, controls[i], cards));
    if (answers.some(a => !a.source)) return null;

    const range = document.createRange();
    range.setStart(headerNode, heading.length);
    range.setEndBefore(cards[0]);
    const question = rangeText(range);
    if (!question) return null;

    return {
      number,
      question,
      answers,
      nodes: { cards, header: headerNode.parentElement }
    };
  }

  const dictionary = window.__udemyQuizTranslatorDictionary;

  // Keep dictionary terms in English. If the translator drops a placeholder,
  // fall back to a plain translation instead of showing a broken sentence.
  async function translateWithDictionary(source) {
    if (!dictionary) return translator.translate(source);

    const { text, terms } = dictionary.protect(source);
    if (!terms.length) return translator.translate(source);

    const restored = dictionary.restore(await translator.translate(text), terms);
    if (restored !== null) return restored;

    lifetime.signal.throwIfAborted();
    console.debug(LOG, "Dictionary placeholder lost; using plain translation.");
    return translator.translate(source);
  }

  function translateCached(source) {
    if (!source) return Promise.resolve("");

    if (cache.has(source)) {
      return cache.get(source);
    }

    const p = translateWithDictionary(source)
      .then(text => {
        if (typeof text !== "string" || !text.trim()) {
          throw new Error("No translated text received.");
        }
        return text;
      })
      .catch(err => {
        if (cache.get(source) === p) cache.delete(source);
        throw err;
      });

    cache.set(source, p);

    if (cache.size > 350) {
      cache.delete(cache.keys().next().value);
    }

    return p;
  }

  // Exclude DOM references so equivalent replacements can share translations.
  function quizKey({ number, question, answers }) {
    return JSON.stringify({ number, question, answers });
  }

  async function update() {
    if (!translator) return;

    let quiz = extractQuiz();

    if (!quiz) {
      ++seq; // An in-flight translation must not render an obsolete question.
      lastKey = "";
      lastRendered = null;
      clearInlineTranslations();
      return;
    }

    const key = quizKey(quiz);

    if (key === lastKey) {
      // Udemy can replace its answer elements with identical text.
      if (lastRendered?.key === key && !inlineIsCurrent(quiz)) {
        showInlineTranslations(
          quiz, lastRendered.questionJa, lastRendered.answersJa
        );
        lastRendered.cards = [...quiz.nodes.cards];
        lastRendered.quiz = quiz;
      } else {
        // Feedback or explanations can change the card heights.
        requestRelayout();
      }
      return;
    }

    lastKey = key;
    const mySeq = ++seq;
    lastRendered = null;
    clearInlineTranslations();

    try {
      const questionJa = await translateCached(quiz.question);
      if (mySeq !== seq) return;
      const answersJa = [];

      for (const a of quiz.answers) {
        const ja = await translateCached(a.source);
        if (mySeq !== seq) return;
        const explanationJa = await translateCached(a.explanation);
        if (mySeq !== seq) return;
        answersJa.push({ ...a, ja, explanationJa });
      }

      // The DOM may have changed before the debounced observer runs. Rebind
      // identical text to live anchors, but never publish a superseded result.
      quiz = extractQuiz();
      if (!quiz || quizKey(quiz) !== key) {
        lastKey = "";
        schedule(true);
        return;
      }

      showInlineTranslations(quiz, questionJa, answersJa);
      lastRendered = {
        key,
        quiz,
        questionJa,
        answersJa,
        cards: [...quiz.nodes.cards]
      };
    } catch (error) {
      if (mySeq !== seq) return;

      lastKey = "";
      lastRendered = null;
      clearInlineTranslations();
      console.error(LOG, "Translation failed.", error);
    }
  }

  function schedule(immediate = false) {
    if (lifetime.signal.aborted) return;
    clearTimeout(debounceTimer);

    debounceTimer = setTimeout(
      update,
      immediate ? 0 : 400
    );
  }

  // Automatically detect dynamic page changes, excluding our own inline DOM.
  function isOwnMutation(mutation) {
    const target = mutation.target;
    if (target.parentElement?.closest(INLINE_SELECTOR)) return true;
    if (target.nodeType === Node.ELEMENT_NODE &&
        target.closest(INLINE_SELECTOR)) return true;

    if (mutation.type === "childList") {
      const changed = [...mutation.addedNodes, ...mutation.removedNodes];
      return changed.length > 0 && changed.every(node =>
        node.nodeType === Node.ELEMENT_NODE && node.matches(INLINE_SELECTOR)
      );
    }
    return false;
  }

  const observer = new MutationObserver(mutations => {
    if (!translator) return;
    if (mutations.every(isOwnMutation)) return;
    schedule();
  });

  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      "class",
      "checked",
      "hidden",
      "aria-describedby",
      "aria-checked"
    ]
  });

  const interval = setInterval(() => {
    if (lastUrl !== location.href) {
      lastUrl = location.href;

      if (translator) {
        schedule(true);
      }
    }
  }, 1200);

  // Describes the quiz layout so a wrong side placement can be diagnosed.
  function layoutInfo() {
    const quiz = lastRendered?.quiz || extractQuiz();
    if (!quiz) return "No quiz found.";

    const scroller = scrollParentOf(quiz.nodes.cards[0]);
    const name = el => el
      ? el.tagName.toLowerCase() +
        (el.id ? `#${el.id}` : "") +
        [...el.classList].slice(0, 2).map(c => `.${c}`).join("")
      : "window";

    const chain = [];
    for (let el = quiz.nodes.cards[0]; el && el !== document.body; el = el.parentElement) {
      const cs = getComputedStyle(el);
      const g = el.parentElement ? horizontalGaps(el) : {};
      chain.push({
        el: name(el),
        width: Math.round(el.getBoundingClientRect().width),
        gapLeft: Math.round(g.left),
        gapRight: Math.round(g.right),
        display: cs.display,
        justify: cs.justifyContent,
        margin: `${cs.marginLeft} ${cs.marginRight}`,
        overflowY: cs.overflowY
      });
    }

    return {
      mode: sideLayout ? "side" : inlineNodes.length ? "below" : "none",
      shifted: shift ? name(shift.el) : null,
      scroller: name(scroller),
      viewport: innerWidth,
      chain
    };
  }

  // Development helpers.
  window.udemyLocalTranslator = {
    start: () => initialize(),
    layoutInfo,
    refresh: () => {
      lastKey = "";
      schedule(true);
    },
    destroy: () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      observer.disconnect();
      clearTimeout(debounceTimer);
      clearInterval(interval);
      cancelAnimationFrame(relayoutFrame);
      removeEventListener("scroll", requestRelayout, { capture: true });
      removeEventListener("resize", requestFullRelayout);

      ++seq;
      clearInlineTranslations();
      inlineStyles.remove();
      lastRendered = null;

      try {
        translator?.destroy();
      } catch (_) {}

      delete window[INSTANCE];
      delete window.udemyLocalTranslator;
    }
  };

  void autoStart();
})();
