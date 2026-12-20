# Third-party components

Gungun packages the following upstream binary for proxy connection testing and chain execution:

- sing-box v1.14.4 — https://github.com/SagerNet/sing-box/tree/v1.14.4
  - License: GNU General Public License v3.0
  - License text: https://github.com/SagerNet/sing-box/blob/v1.14.4/LICENSE
  - Corresponding source: https://github.com/SagerNet/sing-box/archive/refs/tags/v1.14.4.tar.gz
  - Gungun does not modify this upstream binary. Download integrity is checked against the upstream release asset SHA256 digest.

Gungun downloads the unmodified upstream CloudflareSpeedTest macOS arm64 release at runtime:
- Project: https://github.com/XIU2/CloudflareSpeedTest
- License: GNU General Public License v3.0
- License text: https://github.com/XIU2/CloudflareSpeedTest/blob/master/LICENSE
- Source: https://github.com/XIU2/CloudflareSpeedTest
- The upstream release archive SHA256 digest is verified against GitHub Release metadata before extraction. The binary is stored in the user's application data directory.

Electron and JavaScript dependency notices are retained in their packaged distributions.

fq can download official sing-box, Caddy and cloudflared releases on the user's VPS. Their source repositories and license notices are available at https://github.com/SagerNet/sing-box, https://github.com/caddyserver/caddy and https://github.com/cloudflare/cloudflared.

## shadcn/ui Base UI source components

The desktop uses button, input, textarea, label, select, checkbox, dialog, badge, table, tabs, progress, separator, card and alert-dialog sources adapted from shadcn/ui's Base UI registry (base-nova), styled with Tailwind CSS and Gungun semantic theme tokens. Source: https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/base/ui/button.tsx

MIT License

Copyright (c) 2023 shadcn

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


## China routing data

The offline domain suffixes and IP prefixes in packages/domain/src/china.json
are a JSON repackaging of the two lists below, in their original order.
- https://github.com/MetaCubeX/meta-rules-dat/blob/meta/geo/geosite/cn.list
- https://github.com/MetaCubeX/meta-rules-dat/blob/meta/geo/geoip/cn.list
- Project and source: https://github.com/MetaCubeX/meta-rules-dat
- GNU General Public License v3.0, see meta-rules-LICENSE.txt.

## Site diagnosis filters

packages/domain/src/site-ads.json repackages the MetaCubeX category-ads-all list as JSON in original order.
- https://github.com/MetaCubeX/meta-rules-dat/blob/meta/geo/geosite/category-ads-all.list
- GNU General Public License v3.0, see meta-rules-LICENSE.txt.

## usque v5.0.0

https://github.com/Diniboy1123/usque

The MIT License (MIT)
=====================

Copyright © 2025, github.com/Diniboy1123

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation
files (the “Software”), to deal in the Software without
restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

## MASQUE endpoint references

The WARP endpoint selector references [MASQUE 导航](https://masque.pages.dev/) and the [MASQUE converter](https://masque-converter.pages.dev/).
The initial IPv6 lists in `warp-ipv6.json` contain public addresses and region labels from the [WARP list](https://masque.pages.dev/endpoint/3rd/warp-ipv6.txt) and the [Zero Trust list](https://masque.pages.dev/endpoint/3rd/zt-ipv6.txt).
The optional IPv4 feeds use the corresponding [WARP](https://masque.pages.dev/endpoint/3rd/warp-ipv4.txt) and [Zero Trust](https://masque.pages.dev/endpoint/3rd/zt-ipv4.txt) lists.
