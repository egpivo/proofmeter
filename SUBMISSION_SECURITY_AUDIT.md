# Pre-publication security and license review

This is an internal review done before the repository was made public, using automated scanners and manual inspection. It is not an external audit. It covers secrets, privacy and licensing; it does not assess the security of the smart contracts or the application. For the contract and application security model, see [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md).

Date: 2026-12-10.

## Scope

- Working tree at `main` `df72e50` plus the submission changes, with all Git submodules initialised recursively.
- Git history: all 248 commits reachable from any ref at the time of review.
- Licenses of this repository's code, the Git submodules under `contracts/lib/`, npm dependencies, the committed plugin bundles and Dashboard assets.

## Secret scanning

Method:

- gitleaks 8.30.1 over the full history (`gitleaks git --log-opts="--all"`) and over the working tree including submodules.
- Manual searches of every line ever added in history for private-key patterns (64-hex values near `key`, `private`, `pk` or `secret`), mnemonics, keystore JSON, `.env` files, Auth0 and Cloudflare credentials, `session.json`, SQLite databases and PEM files.

Results:

| Area | Result |
|---|---|
| History, gitleaks | 23 findings, all false positives: 19 match the public tUSD8 token address in configuration and fixtures, 4 match an interactive shell prompt in documentation that contains no password. |
| Working tree, gitleaks | 171 findings: 150 are upstream test vectors in `contracts/lib/openzeppelin-contracts/test/`; the rest are the token address above. |
| Private keys | None. The three 64-hex values found near key-related words are the secp256k1 curve order and two public transaction hashes. Tests generate keys at runtime; no Anvil default keys are committed. |
| Mnemonics, keystores, `.env` | None committed. Only `.env.example` templates exist. |
| Auth0, Cloudflare | No client secrets, API tokens or account ids. Configuration uses placeholders. |
| `session.json`, `*.sqlite`, `*.db`, `*.pem` | Never committed. `.gitignore` covers them. |

No credential was found in the current files or in history, so no rotation or history rewrite was needed.

Limitations: pattern-based scanning can miss secrets in unusual formats, and the review covers only this repository, not the deployed services' configuration (Cloudflare secrets, Auth0 settings), which are not stored here.

## Privacy

- Evidence files under `deployments/evidence/` contain public chain data only: addresses, transaction hashes, block numbers and caps.
- Commit metadata (author name and email) and some historical documentation paths are public as part of the Git history. This was accepted by the maintainer; history was not rewritten.

## Licensing

ProofMeter's original code is released under the MIT License ([LICENSE](LICENSE)). Third-party components keep their own licenses and are listed in [NOTICE](NOTICE).

| Component | License | How it is included |
|---|---|---|
| OpenZeppelin Contracts v5.4.0 | MIT | Git submodule; compiled into the deployed contracts |
| PRBMath v4.1.0 | MIT | Git submodule; compiled into PolicyVault |
| forge-std v1.11.0 | MIT OR Apache-2.0 | Git submodule; tests and scripts only |
| OpenZeppelin's nested test submodules (erc4626-tests, halmos-cheatcodes) | AGPL-3.0 | Referenced by OpenZeppelin's own test suite only; never imported, compiled or distributed by ProofMeter |
| shadcn-admin, shadcn/ui and Radix-derived components | MIT | Source adapted in `apps/dashboard`; attributed in `apps/dashboard/THIRD_PARTY_NOTICES.md` |
| npm packages inlined into the plugin bundles (MCP SDK, viem, ox, abitype, @noble, zod, ajv and others) | MIT, ISC, BSD-3-Clause | Bundled by esbuild; full license texts ship next to each bundle as `THIRD_PARTY_LICENSES.txt` |
| Other production npm dependencies | MIT, ISC, BSD, Apache-2.0, 0BSD, BlueOak-1.0.0, MPL-2.0 | Installed from the registry, not committed |

No GPL, AGPL, LGPL, SSPL, unlicensed or unknown-license code is shipped. The only LGPL package (`@img/sharp-libvips`) is a development-only transitive dependency of Wrangler. The Dashboard commits no fonts or images; its icons come from `lucide-react` (ISC).

## Known limitations

- No external security audit of the contracts or the application has been performed.
- This review does not cover the deployed Cloudflare Worker, Auth0 tenant or any machine running the plugins.
- GitHub secret scanning and push protection should be enabled once the repository is public.
