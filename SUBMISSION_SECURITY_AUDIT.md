# ProofMeter: license and secret audit before going public

**This is an internal pre-publication review done with automated tools and manual inspection. It is not an external or third-party audit, and it does not review the smart contracts' security.**

Date: 2026-12-10

## 1. Scope and method

| Item | Value |
| --- | --- |
| Tree reviewed | `release/submission-freeze-2026-12-10` at `df72e50` (origin/main), with submodules initialized recursively |
| History reviewed | All refs after `git fetch origin`: 248 commits (`git rev-list --all`), from root `01edc0cf` to `df72e50` |
| Secret scanner | gitleaks 8.30.1: `gitleaks git --log-opts="--all" --redact` and `gitleaks dir --redact` |
| Manual history grep | `git log --all -p` added lines, about 372k lines |
| License tooling | `pnpm licenses list --prod` and `pnpm licenses list` (offline, from the installed node_modules); the submodules' LICENSE files; the bundle's `node_modules/.pnpm` path markers |

Redaction rule: values are shown as their first 4 and last 4 characters only.

## 2. License findings

The root `LICENSE` is the verbatim MIT text with "Copyright (c) 2026 egpivo". **PASS**

| Component | License | How included | Attribution status | Result |
| --- | --- | --- | --- | --- |
| ProofMeter's own code | MIT | root `LICENSE`; Solidity files carry `SPDX-License-Identifier: MIT` | — | PASS |
| forge-std v1.11.0 `8e40513d` | MIT OR Apache-2.0 | submodule; tests and scripts only, not in the deployed bytecode | NOTICE; its own LICENSE files stay in the submodule | PASS |
| OpenZeppelin Contracts v5.4.0 `c64a1edb` | MIT | submodule; **compiled into deployed contracts**: SafeERC20, IERC20, ReentrancyGuard, EIP712, ECDSA | NOTICE | PASS |
| — nested: OZ's forge-std v1.9.6 `3b20d60d`, erc4626-tests v0.1.1 `232ff9ba` (AGPL-3.0), halmos-cheatcodes `7328abe1` | forge-std: MIT OR Apache-2.0; erc4626-tests and halmos-cheatcodes: **AGPL-3.0** | nested submodules used only by OZ's own test suite; never imported or compiled by ProofMeter; referenced by gitlink, not vendored | each keeps its own LICENSE | PASS (AGPL code is not linked or distributed as part of ProofMeter) |
| PRBMath v4.1.0 `280fc5f7` | MIT | submodule; **compiled into deployed PolicyVault**: UD60x18 exp2/convert, `uEXP2_MAX_INPUT` | NOTICE | PASS |
| shadcn-admin `de00d9ae` (Sat Naing) and shadcn/ui and Radix derivatives | MIT | source copied into `apps/dashboard/src/components/ui/*` and similar files | `apps/dashboard/THIRD_PARTY_NOTICES.md` has the full text and the file list; **was missing from the root NOTICE, now added** | PASS (fixed) |
| npm packages inlined into the 3 committed plugin bundles (`plugins/*/server/mcp-server.mjs`, `plugins/shared/dist/mcp-server.mjs`): MCP SDK, viem, ox, abitype, @noble/*, zod, ajv*, fast-deep-equal, json-schema-traverse (MIT); zod-to-json-schema (ISC); fast-uri (BSD-3-Clause) | permissive | esbuild bundle; the license comments are stripped (only 3 "license" strings remain in about 2.5 MB) | **was not attributed; now listed in NOTICE** | PASS (fixed); see optional action O1 |
| `apps/cloud-backend/src/shims/*` | MIT (own) | original Workers-compatible replacements for parts of the Fastify, node:fs and node:sqlite APIs; no upstream source copied | — | PASS |
| Production npm dependencies (pnpm, prod) | MIT, ISC, BSD-2/3, Apache-2.0, 0BSD, BlueOak-1.0.0, MPL-2.0 (lightningcss, a build tool) | installed, not committed | no GPL, AGPL, LGPL, SSPL, UNLICENSED or unknown licenses | PASS |
| All npm dependencies, including dev | as above, plus CC0, MIT-0 and **LGPL-3.0-or-later** (`@img/sharp-libvips`) | dev only: wrangler → miniflare → sharp; not shipped | none needed | PASS |
| Dashboard assets | — | no committed fonts or images; icons come from `lucide-react` (ISC) through npm; `public/demo/*.json` is our own evidence | — | PASS |
| Package manifests (10 `package.json` files) | no `license` field | all `"private": true`, so none are published to npm | — | PASS (optional O2) |
| Design references (`egpivo/payg-service-contracts`, `metering-chain`, `stablecoin-lab`) | not licensed | ideas only; NOTICE says no code was copied | — | UNVERIFIED (author's statement; same owner) |

The root LICENSE is not treated as covering the submodules. Each submodule keeps its own LICENSE at its pinned commit.

## 3. Secret scan

| Check | Result | Disposition |
| --- | --- | --- |
| gitleaks on history (all refs, 248 commits) | 23 findings (22 on 2026-12-06, 204 commits) | **All false positives.** 19 are `generic-api-key` matches on `token: "0x4565…3483"`, the public tUSD8 ERC-20 address (config, evidence, plugin bundles, fixtures). 4 are an interactive shell `read -rs "?pm-…rd: "` prompt string for `pm-codex.password` in demo docs, with no password value. The one new finding since 12-06 is another token-address occurrence. PASS |
| gitleaks on the working tree (including submodules) | 171 findings | 150 are in `contracts/lib/openzeppelin-contracts/test/**` (upstream test vectors). The remaining 21 are the same tUSD8-address false positives. PASS |
| Private keys (64-hex near key, private, pk or secret) | 3 unique values | `1157…1631` is the secp256k1 curve order in a fuzz `bound()`; `30b9…f81b` and `c505…4ee9` are public tx hashes. None is a key. PASS |
| Anvil default keys | 0 occurrences in history | tests use `generatePrivateKey()` at runtime. PASS |
| Mnemonics | 0 | only regex and guard strings mention "mnemonic". PASS |
| Keystore JSON (`"ciphertext"`) | 0 | PASS |
| `.env` files | only `.env.example` was ever committed | PASS |
| Auth0 | no client secret anywhere; only placeholders (`your-tenant.us.auth0.com`, `<your-spa-client-id>`, test values such as `l0-acceptance-test-client`) | PASS |
| Cloudflare | no account id or API token; `wrangler.jsonc` has no `account_id` (workers.dev only) | PASS |
| `session.json`, `*.sqlite`, `*.db`, `*.pem`, `*.key` | never committed | PASS |

No real credential was found in current files or in history. **No rotation and no history rewrite are needed.**

## 4. Privacy

| Finding | Where | Result |
| --- | --- | --- |
| Local absolute paths `/Users/joseph/...` (183 added lines in history) | replaced with `<HOME>` in `docs/CODEX_MIGRATION_M2_RUN_SHEET.md` and `docs/CODEX_MIGRATION_READINESS.md` on this branch; older copies remain in history | PASS for HEAD; history: accepted as low severity (username and directory layout only, not secrets). See R1 |
| Commit author identity | 457 author or committer entries: "egpivo" and "Wen-Ting (Joseph) Wang", both with a personal Gmail address | UNVERIFIED: the Owner must accept that this becomes public. See R2 |
| Personal name in the tree | removed from HEAD with the paths above; remains in history and commit metadata | see R1, R2 |
| Emails in content | only example and test addresses (`*.example`, `*.test`, `alice@example.com`) plus `user@proofmeter.egpivo.dev` | PASS |
| `deployments/evidence/*.json` (3 committed, plus the untracked `remote-mcp-readonly-acceptance-20261206.json` added during this review) | public chain data only: addresses, tx hashes, blocks, caps; no hostnames, paths, emails or IPs | PASS |
| `.gitignore` | already covered `.env*`, `*.sqlite*` and `.proofmeter/`; **added** `*.db`, `*.db-*`, `*.pem` and `session.json` as defense in depth | PASS (hardened) |

## 5. Actions

Required before going public:
- **R1. Done on this branch.** The local home paths in `docs/CODEX_MIGRATION_M2_RUN_SHEET.md` and `docs/CODEX_MIGRATION_READINESS.md` are replaced with `<HOME>`. Older copies remain in history; they are low risk and not a reason to rewrite history.
- **R2.** The Owner confirms that the author name and Gmail address in the commit metadata may be public. Rewriting history is not recommended for this.
- **R3.** Review and commit the NOTICE and `.gitignore` changes in this branch.

Optional:
- **O1.** Configure esbuild in `plugins/pack.mjs` with `legalComments: "linked"` or `"eof"`, or ship a `THIRD_PARTY_LICENSES` file next to each bundle with the full license texts. BSD-3 and ISC formally require the license text to accompany redistributions, so a NOTICE listing is the minimum.
- **O2.** Add `"license": "MIT"` to the workspace `package.json` files for metadata consistency.
- **O3.** Add gitleaks to CI with an allowlist for the tUSD8 address and `contracts/lib/`.
- **O4.** Turn on GitHub secret scanning and push protection after the repository is made public.

Not applicable: rotating credentials (none were exposed) and rewriting history.
