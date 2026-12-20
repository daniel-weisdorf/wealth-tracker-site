# wealth-tracker-site

The web page of a personal wealth tracker, published with GitHub Pages at
https://daniel-weisdorf.github.io/wealth-tracker-site/

This repository holds **only the page's code**: no transactions, prices or tokens.
The data lives in a separate private repository. The page reads and writes it
through the GitHub API, with a fine-grained token that each browser keeps in its
own local storage after you enter it under **Settings**.

Pushing a change under `site/` redeploys the page (`.github/workflows/pages.yml`).

Tests for the tax estimate: `node --test tests/tax.test.js`
