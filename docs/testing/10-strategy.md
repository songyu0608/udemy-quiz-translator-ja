# Test Strategy

## Automated tests

Use Node.js 24 or newer. CI runs on Node.js 24. The dictionary builds a regular expression with scoped case modifiers (`(?i:…)`), so older runtimes may throw a syntax error.

```sh
npm ci --ignore-scripts
npm test
```

The dictionary suite runs independently without installing dependencies.

```sh
node --test tests/dictionary.test.js
```

The browser suite uses Playwright Core with an installed desktop Chrome. To select a Chromium executable on Linux, for example, run `CHROME_PATH=/usr/bin/chromium npm test`. The tests run headless in fresh offline browser contexts with synthetic DOM, a fake Translator and a controlled clock. They never open a site or request a translation model.

Coverage includes paragraph and label boundaries, status and description elements, native and ARIA controls, layout changes, replacement of pending DOM anchors, retries and teardown. Keep fixtures synthetic and independent of site content or sessions.

## Limits

The browser tests do not establish compatibility with a particular site's live markup or the quality and availability of the browser's translation model. See the [layout scenarios](scenarios/quiz/10-inline-translation.md) for additional geometry checks.
