# MyDouyin signing code attribution

`server/account-sign.cjs` is a JavaScript port of the request-signing portion of the `hgsign` package from MyDouyin:

- Project: MyDouyin (https://github.com/margbug01/MyDouyin)
- Upstream path: `internal/hg/hgsign`
- License: Apache License, Version 2.0
- Copyright: the MyDouyin upstream authors and contributors

The port is limited to the request-signing path used by the account cloud API (GET/POST query encoding and the x-gorgon, x-helios, x-medusa, x-khronos, x-ladon and x-argus headers). The algorithm, constants and wire formats are direct translations of the upstream Go code, so the upstream copyright and Apache-2.0 license notice apply. The full Apache License 2.0 text is included in this repository at `server/LICENSE-APACHE-2.0.txt`; the upstream source is linked above.

Changes from upstream: Go code was translated to synchronous CommonJS JavaScript; networking, persistence and environment access were omitted; only the functions needed for this account service are exposed.
