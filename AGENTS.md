# Agent guide

Sara's website and its `/threads` page: Vue 3, hash routing, GitHub Pages.
This repository is public, and every push to `main` rebuilds the live site.

## Before you push

- **Ask Sara before any push that changes what visitors see.** Say in plain words what will
  change, then wait. That includes `public/threads/items.json`.
- A push that touches only files the build doesn't publish (such as `DESIGN.md`) can go
  without asking, once the checks pass.
- Don't name or describe private projects in code, comments, docs or commit messages.
- The home page doesn't link to Sara's personal projects unless Sara asks for that one.
- Ask before adding anything personal to a published file or the README.

## Read first

- [PROJECT_MAP.md](PROJECT_MAP.md): where everything lives, and how to add a recommendation.
- [DESIGN.md](DESIGN.md): before any visual change. Update it when a decision changes.
- [public/threads/README.md](public/threads/README.md): the `items.json` format.

## Checks

- Any change: `npm run lint` and `npm run build`.
- Items added or edited: `npm run build-similarity`, then `npm run check-items` and
  `npm run check-graph`. The deploy fails if the similarity file is out of date.
- Changes to the `/threads` code: also `npm run check-graph` and `npm run check-threads`.
  `check-threads` reads `drafts/`, which git ignores, so it can't run in a fresh clone or worktree.
- For visual changes, look at the page with `npm run serve`, or say that you didn't.

## Leave alone

- `dist/` is build output. `archive/` is old notes.
- `drafts/` and `inspiration/` exist only on Sara's machine, with no copy in git. Never delete them.
