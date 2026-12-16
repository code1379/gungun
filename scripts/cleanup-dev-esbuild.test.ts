import { expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { orphanServices } from "./cleanup-dev-esbuild.mjs";

it("只匹配当前用户和项目中已经失去父进程的 esbuild 服务", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const command = root + "node_modules/.pnpm/@esbuild+darwin-arm64@0.28.2/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.28.2 --ping";
  const rows = [
    " 502 123 1 02-12:39:44 " + command,
    " 502 124 1 02:20:47 " + command.replaceAll("0.28.2", "0.25.12"),
    " 502 125 1 00:30 " + command,
    " 502 126 58285 15:29 " + command,
    " 503 127 1 15:29 " + command,
    " 502 128 1 00:05 " + command,
    " 502 129 1 15:29 " + command.replace(root, "/other/"),
    " 502 130 1 15:29 " + command.split(" ")[0] + " --build",
  ];
  expect([...orphanServices(rows.join("\n"), 502).keys()]).toEqual([123,124,125]);
});
