# Third-party notices — ProofMeter Dashboard

## shadcn-admin (MIT)

- Source: https://github.com/satnaing/shadcn-admin
- Revision adopted: `de00d9aecf83d50a2aba9770fdf25c4811b39281` (December 2026)
- License: MIT, Copyright (c) 2024 Sat Naing (full text below)

Copied into this app (imports rewritten from `@/…` to relative paths):

| File | ProofMeter changes |
| --- | --- |
| `src/components/ui/alert.tsx` | added `danger`, `warning`, `success`, `info` variants |
| `src/components/ui/badge.tsx` | added `success`, `warning`, `danger`, `info`, `neutral` variants |
| `src/components/ui/button.tsx` | added `destructive-outline` variant |
| `src/components/ui/input.tsx`, `separator.tsx`, `sheet.tsx`, `skeleton.tsx`, `tooltip.tsx` | none (used by the sidebar) |
| Card surface (`src/ui.tsx` `Panel`) | the template Card's classes, applied to a `<section>` |
| `src/components/ui/sidebar.tsx` | `import type` for `VariantProps`; removed the `sidebar_state` cookie write; hook dependency lists trimmed (Biome) |
| `src/hooks/use-mobile.tsx` | guarded for environments without `matchMedia` |
| `src/lib/utils.ts` | `cn()` only |
| `src/styles.css` (theme block, base layer) | token values tuned (primary, status colours); added `success`/`warning`/`info` tokens |

Patterns followed (not copied verbatim): the authenticated layout (sidebar + inset + sticky header) and the
light/dark `.dark` class strategy, both in `src/ui.tsx`.

Not adopted: TanStack Router, Clerk, React Query, zustand, axios, react-hook-form, the example pages, demo
data, command menu and charts. ProofMeter keeps Auth0, viem, its hash navigation and its own data layer.

These components are in turn based on shadcn/ui (MIT, https://ui.shadcn.com) and Radix UI (MIT).

```
MIT License

Copyright (c) 2024 Sat Naing

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
