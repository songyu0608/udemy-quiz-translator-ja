const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { chromium } = require("playwright-core");

const script = readFileSync(join(__dirname, "../content.js"), "utf8");
let browser;

before(async () => {
  browser = await chromium.launch(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: "chrome" });
});
after(async () => browser?.close());

// Only the header token is required by the detector. All text is synthetic signage.
async function render(t, {
  header = "Question 1:",
  message = "<p>Studio notes</p>",
  first = "<label><input type=radio>North window</label>",
  setup = () => {}
} = {}) {
  const page = await browser.newPage({ offline: true, viewport: { width: 600, height: 500 } });
  t.after(() => page.close());
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  await page.setContent(`
    <h2>${header}</h2><section>${message}</section>
    <ul>
      <li>${first}</li>
      <li><label><input type=radio>South window</label></li>
    </ul>`);
  await page.evaluate(() => {
    window.calls = [];
    window.translate = text => "↳" + text;
    Object.defineProperty(window, "Translator", {
      value: {
        availability: async () => "available",
        create: async () => ({
          async translate(text) {
            calls.push(text);
            return window.translate(text);
          }
        })
      }
    });
  });
  await page.evaluate(setup);
  await page.evaluate(script);
  await page.clock.runFor(5);
  return page;
}

const question = '[data-udemy-quiz-inline="question"] .uqt-text';
const answers = '[data-udemy-quiz-inline="answer"] .uqt-text';

test("an ordinary final word is part of the label", async t => {
  const page = await render(t, {
    first: "<label><input type=radio>The date looks correct</label>"
  });
  assert.equal(await page.locator(answers).first().textContent(), "↳The date looks correct");
});

test("all paragraphs in a label stay together, without an explanation", async t => {
  const page = await render(t, {
    first: "<label><input type=radio><p>North window</p><p>Blue curtain</p></label>"
  });
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
  assert.equal(await page.locator(answers).first().textContent(), "↳North window\nBlue curtain");
});

test("adjacent blocks and line breaks separate words but inline markup does not", async t => {
  const page = await render(t, {
    message: "<p>Studio <em>not</em>es</p><p>Spring<br>Open doors</p>"
  });
  assert.equal(await page.locator(question).textContent(), "↳Studio notes\nSpring\nOpen doors");
});

test("a separate result marker and details stay outside the label", async t => {
  const page = await render(t, {
    first: `<label><input type=radio><p>North window</p><p>Blue curtain</p></label>
            <span role="status">Correct</span><div><p>Painted in May</p><p>By the studio</p></div>
            <button>Show explanation</button>`
  });
  assert.deepEqual(await page.evaluate(() => calls),
    ["Studio notes", "North window\nBlue curtain", "Painted in May\nBy the studio", "South window"]);
  assert.equal(await page.locator(".uqt-explanation").textContent(), "解説\n↳Painted in May\nBy the studio");
});

test("pending translations cannot render changed text during debounce", async t => {
  const page = await render(t, {
    setup: () => {
      window.translate = text => text === "Studio notes"
        ? new Promise(resolve => { window.finish = () => resolve("stale"); })
        : "↳" + text;
    }
  });
  await page.evaluate(() => {
    document.querySelector("section p").textContent = "Lobby notes";
    finish();
  });
  assert.deepEqual(await page.locator(question).allTextContents(), []);
  await page.clock.runFor(410);
  assert.deepEqual(await page.locator(question).allTextContents(), ["↳Lobby notes"]);
});

test("an identical replacement during translation uses the new anchors", async t => {
  const page = await render(t, {
    setup: () => {
      window.translate = text => text === "Studio notes"
        ? new Promise(resolve => { window.finish = () => resolve("ready"); })
        : "↳" + text;
    }
  });
  await page.evaluate(() => {
    const list = document.querySelector("ul");
    list.replaceWith(list.cloneNode(true));
  });
  await page.clock.runFor(410);
  await page.evaluate(() => finish());
  await page.clock.runFor(410);
  assert.deepEqual(await page.locator(question).allTextContents(), ["ready"]);
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳North window", "↳South window"]);
});

test("a rejected translation leaves the originals intact and refresh can retry", async t => {
  const page = await render(t, {
    setup: () => {
      window.translate = text => {
        if (text === "North window") throw new Error("offline");
        return "↳" + text;
      };
    }
  });
  assert.equal(await page.locator("[data-udemy-quiz-inline]").count(), 0);
  assert.deepEqual(await page.locator("label").allTextContents(), ["North window", "South window"]);
  await page.evaluate(() => {
    window.translate = text => "↳" + text;
    udemyLocalTranslator.refresh();
  });
  await page.clock.runFor(5);
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳North window", "↳South window"]);
});

test("an empty translation is not displayed or cached as success", async t => {
  const page = await render(t, {
    setup: () => { window.translate = () => "  "; }
  });
  assert.equal(await page.locator("[data-udemy-quiz-inline]").count(), 0);
  await page.evaluate(() => {
    window.translate = text => "↳" + text;
    udemyLocalTranslator.refresh();
  });
  await page.clock.runFor(5);
  assert.deepEqual(await page.locator(question).allTextContents(), ["↳Studio notes"]);
});

test("destroy while creating a translator releases the late instance and stops rendering", async t => {
  const page = await render(t, {
    setup: () => {
      window.released = false;
      Translator.create = () => new Promise(resolve => {
        window.finish = () => resolve({
          translate: window.translate,
          destroy() { window.released = true; }
        });
      });
    }
  });
  await page.evaluate(() => {
    udemyLocalTranslator.destroy();
    finish();
  });
  await page.clock.runFor(10);
  assert.equal(await page.evaluate(() => released), true);
  assert.equal(await page.locator("[data-udemy-quiz-inline]").count(), 0);
});

test("an inline header keeps its text and does not read back translated nodes", async t => {
  const page = await render(t, {
    header: "질문 2: Morning",
    message: "<p>Studio notes</p>"
  });
  await page.evaluate(() => udemyLocalTranslator.refresh());
  await page.clock.runFor(10);
  assert.deepEqual(await page.locator(question).allTextContents(), ["↳Morning\nStudio notes"]);
  assert.deepEqual(await page.evaluate(() => calls), ["Morning\nStudio notes", "North window", "South window"]);
});

test("direct ARIA controls keep their own text and list anchors", async t => {
  const page = await render(t, {
    setup: () => {
      document.querySelector("ul").innerHTML = `
        <li role="radio" aria-checked="true">The print looks <em>correct</em></li>
        <li role="radio" aria-checked="false">Green print<br>West studio</li>`;
    }
  });
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳The print looks correct", "↳Green print\nWest studio"]);
  assert.equal(await page.locator("ul > li[data-udemy-quiz-inline]").count(), 3);
});

test("without a label, a standalone result separates paragraphs from feedback", async t => {
  const page = await render(t, {
    first: `<input type=checkbox><p>Blue folder</p><p>Upper shelf</p>
            <div>Try again</div><div>Paper tray</div>`
  });
  assert.deepEqual(await page.evaluate(() => calls),
    ["Studio notes", "Blue folder\nUpper shelf", "Paper tray", "South window"]);
});

test("an inline status in a label is UI, even next to an identical word", async t => {
  const page = await render(t, {
    first: `<label><input type=radio>The date looks correct<span role="status">Correct</span></label>
            <div>May calendar</div>`
  });
  assert.deepEqual(await page.evaluate(() => calls),
    ["Studio notes", "The date looks correct", "May calendar", "South window"]);
});

test("described details are separate from an unlabelled multi-line control", async t => {
  const page = await render(t, {
    first: `<input type=checkbox aria-describedby="note"><p>North gate</p><p>West terrace</p>
            <div id="note">Open daily</div>`
  });
  assert.deepEqual(await page.evaluate(() => calls),
    ["Studio notes", "North gate\nWest terrace", "Open daily", "South window"]);
});

test("revealing and hiding existing feedback updates translations without replacing nodes", async t => {
  const page = await render(t, {
    first: `<label><input type=radio>North window</label>
            <div id="grade" hidden><span role="status">Incorrect</span><p>Open daily</p></div>`
  });
  assert.equal(await page.locator(".uqt-explanation").count(), 0);

  await page.locator("#grade").evaluate(el => { el.hidden = false; });
  await page.clock.runFor(410);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);

  await page.locator("#grade").evaluate(el => { el.hidden = true; });
  await page.clock.runFor(410);
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳North window", "↳South window"]);
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window", "Open daily"]);
});

test("changing only aria-describedby moves the existing detail out of the choice", async t => {
  const page = await render(t, {
    first: '<input type=checkbox><p>North gate</p><p id="note">Open daily</p>'
  });
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳North gate\nOpen daily", "↳South window"]);

  await page.locator("input[type=checkbox]").evaluate(el => el.setAttribute("aria-describedby", "note"));
  await page.clock.runFor(410);
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳North gate", "↳South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("a result line added inside a label keeps the original text and cached translation", async t => {
  const page = await render(t, {
    first: "<label><input type=radio>The date looks <em>correct</em></label>"
  });
  await page.evaluate(() => {
    document.querySelector("label").insertAdjacentHTML("beforeend", "<br><span>Correct</span>");
  });
  await page.clock.runFor(410);
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳The date looks correct", "↳South window"]);
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "The date looks correct", "South window"]);
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
});

test("a result inside a multi-paragraph label separates feedback inside and outside it", async t => {
  const page = await render(t, {
    first: `<label><input type=checkbox><p>North window</p><p>Blue curtain</p>
              <div>Incorrect</div><p>Painted in May</p></label>
            <p>By the studio</p>`
  });
  assert.deepEqual(await page.evaluate(() => calls),
    ["Studio notes", "North window\nBlue curtain", "Painted in May\nBy the studio", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(),
    ["解説\n↳Painted in May\nBy the studio"]);
});

test("inline explanation buttons stay in the DOM and out of the translated label", async t => {
  const page = await render(t, {
    first: `<label><input type=radio>North window<button><span>Show explanation</span></button></label>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window"]);
  assert.deepEqual(await page.locator("label button").allTextContents(), ["Show explanation"]);
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
});

test("buttons do not flatten CSS result lines or expose hidden text", async t => {
  const page = await render(t, {
    first: `<label><input type=radio>North window<span style="display:none">Unused draft</span>
              <span style="display:block">Incorrect</span>Open daily<button>Show explanation</button></label>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("a source-code newline before an inline word is not a rendered result line", async t => {
  const page = await render(t, {
    first: `<label><input type=radio>The date looks
              <em>correct</em><button>Show explanation</button></label>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "The date looks correct", "South window"]);
});

test("a button between a result and its details keeps the two lines separate", async t => {
  const page = await render(t, {
    first: `<label><input type=radio>North window<br>Incorrect<button>Show explanation</button>Open daily</label>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("ARIA radio cards separate result lines, actions and details from the label", async t => {
  const page = await render(t, {
    setup: () => {
      document.querySelector("ul").innerHTML = `
        <li role="radio">North window<br>Blue curtain<br>Try again<br>Painted in May<button>Show explanation</button></li>
        <li role="radio">South window<div>Correct</div><span role="button">Explain this further</span></li>`;
    }
  });
  assert.deepEqual(await page.evaluate(() => calls),
    ["Studio notes", "North window\nBlue curtain", "Painted in May", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Painted in May"]);
});

test("a description pointing at the label text does not suppress the entire page", async t => {
  const page = await render(t, {
    first: `<label><input type=radio aria-describedby="caption"><span id="caption">North window</span></label>`
  });
  assert.deepEqual(await page.locator(question).allTextContents(), ["↳Studio notes"]);
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳North window", "↳South window"]);
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
});

test("when the first description is the source, the next one can still supply feedback", async t => {
  const page = await render(t, {
    first: `<input type=checkbox aria-describedby="caption note"><p id="caption">North window</p>
            <div id="note">Open daily</div>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("a standalone result before a description is not part of the source", async t => {
  const page = await render(t, {
    first: `<label><input type=checkbox aria-describedby="note">North window<br>Incorrect</label>
            <p id="note">Open daily</p>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

for (const [name, first] of [
  ["button-like label", '<label role="button"><input type=radio>North window</label>'],
  ["button-like wrapper", '<div role="button"><label><input type=radio>North window</label></div>'],
  ["button beside the input", '<input type=radio><button>North window</button>']
]) {
  test(`a ${name} supplies the choice without suppressing other translations`, async t => {
    const page = await render(t, { first });
    assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window"]);
    assert.deepEqual(await page.locator(answers).allTextContents(), ["↳North window", "↳South window"]);
    assert.equal(await page.locator(".uqt-explanation").count(), 0);
  });
}

test("a choice button stays distinct from a result, an explanation and action buttons", async t => {
  const page = await render(t, {
    first: `<input type=checkbox><button><span>North window</span></button>
            <span role="status">Incorrect</span><p>Open daily</p>
            <button>Show explanation</button><button>Check answer</button>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("a button-like wrapper keeps the label but skips nested actions", async t => {
  const page = await render(t, {
    first: `<div role="button"><label><input type=radio>North window</label>
              <button>Show explanation</button><span role="button">Check answer</span></div>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window"]);
});

test("an action alone cannot stand in for a missing choice", async t => {
  const page = await render(t, {
    first: '<input type=radio><button>Show explanation</button><button>Check answer</button>'
  });
  assert.deepEqual(await page.evaluate(() => calls), []);
});

test("a separate inline result span stays out of the label", async t => {
  const page = await render(t, {
    first: '<label><input type=radio><span>North window</span> <span>Correct</span></label>'
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window"]);
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
});

test("inline badges before and after ARIA choices preserve the text and details", async t => {
  const page = await render(t, {
    setup: () => {
      document.querySelector("ul").innerHTML = `
        <li role="radio"><span>North window</span><span>Incorrect</span><p>Open daily</p></li>
        <li role="radio"><span>Correct</span> <span>South window</span></li>`;
    }
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("an explicit badge before the label is not translated", async t => {
  const page = await render(t, {
    first: '<label><input type=radio><span role="status">Correct</span>North window</label>'
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window"]);
});

test("ordinary words in inline spans and a one-word choice survive", async t => {
  const page = await render(t, {
    setup: () => {
      document.querySelector("ul").innerHTML = `
        <li role="radio"><span>The date looks</span> <span>correct</span></li>
        <li role="radio"><span>Correct</span></li>`;
    }
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "The date looks correct", "Correct"]);
});

test("a separate label takes precedence over an adjacent auxiliary button", async t => {
  const page = await render(t, {
    first: '<input type=radio id="north"><button>More details</button><label for="north">North window</label>'
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window"]);
});

test("a one-word button can be the entire choice", async t => {
  const page = await render(t, { first: '<input type=radio><button>Correct</button>' });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "Correct", "South window"]);
});

test("a title-case inline word followed by prose stays in the sentence", async t => {
  const page = await render(t, {
    first: '<label><input type=radio><span>New</span> <span>Correct</span> edition</label>'
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "New Correct edition", "South window"]);
});

test("a standalone result span after plain text keeps the explanation separate", async t => {
  const page = await render(t, {
    first: '<label><input type=radio>North window <span>Incorrect</span><p>Open daily</p></label>'
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

for (const kind of ["native", "ARIA"]) {
  test(`${kind} one-word choices stay put when a bare result is added`, async t => {
    const page = await render(t, {
      setup: kind === "native" ? () => {
        document.querySelector("ul").innerHTML = `
          <li><label><input type=radio><span>Correct</span></label></li>
          <li><label><input type=radio><span>Incorrect</span></label></li>`;
      } : () => {
        document.querySelector("ul").innerHTML = `
          <li role="radio"><span>Correct</span></li>
          <li role="radio"><span>Incorrect</span></li>`;
      }
    });
    const expected = ["↳Correct", "↳Incorrect"];
    assert.deepEqual(await page.locator(answers).allTextContents(), expected);
    await page.evaluate(() => {
      const [first, second] = document.querySelectorAll("label > span, [role=radio] > span");
      first.insertAdjacentHTML("afterend", " <span>Incorrect</span>");
      second.insertAdjacentHTML("afterend", " <span>Correct</span>");
    });
    await page.clock.runFor(410);
    assert.deepEqual(await page.locator(answers).allTextContents(), expected);
    assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "Correct", "Incorrect"]);
    assert.equal(await page.locator(".uqt-explanation").count(), 0);
  });
}

test("two unmarked result words with no prior choice stay together", async t => {
  const page = await render(t, {
    first: '<label><input type=radio><span>Correct</span> <span>Incorrect</span></label>'
  });
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳Correct Incorrect", "↳South window"]);
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
});

test("a marked status still separates from a result-like choice", async t => {
  const page = await render(t, {
    first: '<label><input type=radio><span>Correct</span> <span role="status">Incorrect</span><p>Open daily</p></label>'
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "Correct", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

for (const [markup, source] of [
  ["<span>Correct</span><span>ion fluid</span>", "Correction fluid"],
  ["<span>Auto</span><span>Correct</span>", "AutoCorrect"],
  ["<span>Correct</span> <span>the spelling</span>", "Correct the spelling"],
  ["New <span>Correct</span> <em>edition</em>", "New Correct edition"],
  ["<span>Use</span> <span>Correct</span> <span>mode</span>", "Use Correct mode"]
]) {
  test(`inline formatting preserves the full phrase "${source}"`, async t => {
    const page = await render(t, { first: `<label><input type=radio>${markup}</label>` });
    assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", source, "South window"]);
    assert.equal(await page.locator(".uqt-explanation").count(), 0);
  });
}

test("a result beside an action or icon still separates from the original choice", async t => {
  const page = await render(t, {
    setup: () => {
      document.querySelector("ul").innerHTML = `
        <li role="radio"><span>North window</span> <span>Correct</span><button>Show explanation</button></li>
        <li role="radio"><span>South window</span> <span>Incorrect</span><svg></svg><p>Open daily</p></li>`;
    }
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window", "Open daily"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("a description naming the explicit label cannot promote an auxiliary button", async t => {
  const page = await render(t, {
    first: `<input type=radio id="north" aria-describedby="cap"><button>More details</button>
            <label for="north" id="cap">North window</label>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "South window"]);
  assert.equal(await page.locator(".uqt-explanation").count(), 0);
});

test("an auxiliary button does not obscure a later description", async t => {
  const page = await render(t, {
    first: `<input type=radio id="north" aria-describedby="cap note"><button>More details</button>
            <label for="north"><span id="cap">North window</span></label><p id="note">Open daily</p>`
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes", "North window", "Open daily", "South window"]);
  assert.deepEqual(await page.locator(".uqt-explanation").allTextContents(), ["解説\n↳Open daily"]);
});

test("destroy while waiting for a gesture prevents model creation", async t => {
  const page = await render(t, {
    setup: () => {
      window.created = 0;
      Translator.availability = async () => "downloadable";
      Translator.create = async () => { window.created++; };
    }
  });
  await page.evaluate(() => {
    udemyLocalTranslator.destroy();
    document.dispatchEvent(new Event("pointerdown"));
  });
  assert.equal(await page.evaluate(() => created), 0);
});

test("destroy while translating stops subsequent work", async t => {
  const page = await render(t, {
    setup: () => {
      window.translate = () => new Promise(resolve => { window.finish = resolve; });
    }
  });
  await page.evaluate(() => {
    udemyLocalTranslator.destroy();
    finish("late");
  });
  assert.deepEqual(await page.evaluate(() => calls), ["Studio notes"]);
  assert.equal(await page.locator("[data-udemy-quiz-inline]").count(), 0);
});

test("feedback remains visible after switching layout without retranslating", async t => {
  const page = await render(t, {
    first: `<label><input type=checkbox>Green paper</label><div>Incorrect</div><p>Filing cabinet</p>`
  });
  const callsBefore = await page.evaluate(() => calls);
  await page.evaluate(() => {
    document.querySelector("ul").style.width = "170px";
    window.dispatchEvent(new Event("resize"));
  });
  await page.clock.runFor(32);
  assert.equal(await page.locator(".uqt-side-layer .uqt-explanation").count(), 1);
  assert.deepEqual(await page.locator(answers).allTextContents(), ["↳Green paper", "↳South window"]);
  assert.deepEqual(await page.evaluate(() => calls), callsBefore);
});
