import { describe, expect, it } from "vitest";
import {
  dnsEditor,
  dnsPresets,
} from "../apps/desktop/src/renderer/src/pages/wireguard-dns";
import {
  formatWireGuardConfig,
  parseWireGuardConfig,
  toMihomo,
} from "../packages/domain/src/index";

const key = Buffer.alloc(32, 3).toString("base64");
const draft = `[Interface]
PrivateKey = ${key}
Address = 2001:db8::1/128
[Peer]
PublicKey = ${key}
AllowedIPs = ::/0
Endpoint = peer.example.org:51820`;
const parse = (text: string) => parseWireGuardConfig(text, "local", "test");

describe("WireGuard DNS editor", () => {
  it.each(dnsPresets)("saves and reopens %s", (_, addresses) => {
    const node = parse(dnsEditor(draft).update(addresses));
    expect(toMihomo(node)).toMatchObject({
      dns: addresses.split(", "),
      "remote-dns-resolve": true,
    });
    expect(dnsEditor(formatWireGuardConfig(node)).preset).toBe(addresses);
  });
  it("keeps partial typing, supports custom lists and clears the override", () => {
    const partial = dnsEditor(draft).update("::1， ");
    expect(dnsEditor(partial).value).toBe("::1, ");
    const edited = dnsEditor(partial).update("::1， 1.1.1.1");
    expect(dnsEditor(edited).preset).toBe("custom");
    expect(parse(edited).wireguard?.dns).toEqual(["::1", "1.1.1.1"]);
    expect(dnsEditor(edited).update("")).toBe(draft);
    expect(() => parse(dnsEditor(draft).update("bad-ip"))).toThrow(/DNS/);
  });
  it("only changes Interface DNS, preserving comments and unfinished edits", () => {
    const source =
      "[interface]\r\ndns=::1#local\r\nDNS = ::2\r\n[Peer]\r\nEndpoint = ";
    expect(dnsEditor(source).value).toBe("::1, ::2");
    expect(dnsEditor(source).update("::3")).toBe(
      "[interface]\r\n#local\r\nDNS = ::3\r\n[Peer]\r\nEndpoint = ",
    );
    expect(dnsEditor("[Peer]").disabled).toBe(true);
  });
});
