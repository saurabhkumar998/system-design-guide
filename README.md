# System Design Guide

Our own system design (HLD) interview guide for 5 to 6 YOE product-company loops: 47 concepts, 119 design problems, diagrams, step-through animations and interactive simulators.

All content is written in our own words. Public problem lists were used only as a syllabus reference.

## Read it online

The study site in `site/` is published with GitHub Pages by `.github/workflows/pages.yml` on every push to `main`:
https://saurabhkumar998.github.io/system-design-guide/

One-time setup: Settings → Pages → Build and deployment → Source: **GitHub Actions**. (On a free GitHub plan, Pages needs the repository to be public.)

## Layout

| Path | What lives there |
| --- | --- |
| `docs/PLAN.md` | Analysis, structure, depth levels, writing and visuals standards |
| `concepts/` | Part A: concept pages, grouped by module (`01-foundations/`, ...) |
| `problems/arch25`, `arch50`, `arch75`, `more` | Part B: design problems by tier |
| `templates/` | Page templates for concepts and problems |
| `site/` | The interactive guide site (sidebar, search, Mermaid, animations, progress tracker). Run `node site/build.mjs`, then open `site/index.html` |
| `docs/catalog.json` | Every concept and problem, with module, depth and file path |

## Status

- [x] Plan and syllabus mapped
- [x] Pilot pages: caching, Bloom filter, URL shortener 
- [x] Part A: concepts by module (all 8 modules done)
- [x] Arch 25 problems (25 of 25 done)
- [x] Arch 50 problems (25 of 25 done)
- [x] Arch 75 problems (25 of 25 done)
- [x] Remaining problems (44 of 44 done)
