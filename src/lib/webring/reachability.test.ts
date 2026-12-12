import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { checkWebsite, publicLookup } from "./reachability";
import { homepageLinks } from "./ring";
import { publicAddress, publicWebsite } from "./website";

const { get, lookup } = vi.hoisted(() => ({ get: vi.fn(), lookup: vi.fn() }));
vi.mock("node:http", () => ({ default: { get } }));
vi.mock("node:https", () => ({ default: { get } }));
vi.mock("node:dns", () => ({ lookup }));
const url = "https://member.example.org/";
function reply(statusCode: number, location?: string) {
  get.mockImplementationOnce((_url, _options, respond) => {
    respond({ statusCode, headers: { location }, destroy: vi.fn() });
    return new EventEmitter();
  });
}
describe("webring homepage checks", () => {
  beforeEach(() => {
    get.mockReset();
    lookup.mockReset();
  });
  it("generates the three exact member links and optional random link", () => {
    expect(homepageLinks("member").map(({ href }) => href)).toEqual([
      "https://codingclub.in/webring",
      "https://codingclub.in/webring/next/member",
      "https://codingclub.in/webring/prev/member",
      "https://codingclub.in/webring/rand",
    ]);
  });
  it("rejects non-public, malformed and credential-bearing destinations", () => {
    for (const value of [
      "http://localhost",
      "https://a.internal",
      "https://127.1",
      "https://0x7f000001",
      "http://user@member.example.org",
      "https://[::ffff:127.0.0.1]",
      "http://[fc00::1]",
      "file:///",
      "https://member.example.org:80",
      "https://invalid..example.org",
    ]) {
      expect(publicWebsite(value), value).toBe(false);
    }
    for (const address of [
      "0.0.0.0",
      "10.1.1.1",
      "169.254.169.254",
      "172.16.10.10",
      "192.168.0.1",
      "224.0.0.1",
      "100.64.0.1",
      "::1",
      "2002:7f00:1::",
      "fe80::1",
      "2001:db8::1",
    ])
      expect(publicAddress(address), address).toBe(false);
    expect(publicWebsite(url)).toBe(true);
    expect(publicWebsite("http://[2606:4700:4700::1111]/")).toBe(true);
  });
  it("filters actual socket addresses and refuses private-only answers", () => {
    const callback = vi.fn();
    const local = { address: "127.0.0.1", family: 4 },
      remote = { address: "1.1.1.1", family: 4 };
    lookup.mockImplementationOnce((_name, _options, done) =>
      done(null, [local, remote]),
    );
    publicLookup("member.example.org", { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [remote]);
    lookup.mockImplementationOnce((_name, _options, done) =>
      done(null, [local]),
    );
    publicLookup("member.example.org", {}, callback);
    expect(callback).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: "UNSAFE" }),
      "",
      0,
    );
  });
  it("bounds GETs, checks every redirect, and never needs the page body", async () => {
    reply(301, "/moved");
    reply(302, "http://127.0.0.1");
    expect(await checkWebsite(url)).toBe("unsafe");
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0].pathname).toBe("/moved");
    expect(get.mock.calls[0][1]).toMatchObject({
      agent: false,
      lookup: publicLookup,
      signal: expect.any(AbortSignal),
    });
    for (let i = 0; i < 6; i++) reply(307, url);
    expect(await checkWebsite(url)).toBe("http");
    expect(get).toHaveBeenCalledTimes(8);
  });
  it("separates failures from blocked checks and worker errors", async () => {
    for (const [code, result] of [
      [200, "reachable"],
      [403, "blocked"],
      [429, "blocked"],
      [500, "http"],
    ] as const) {
      reply(code);
      expect(await checkWebsite(url)).toBe(result);
    }
    for (const [code, result] of [
      ["ETIMEDOUT", "timeout"],
      ["ECONNREFUSED", "network"],
      ["EMFILE", "error"],
    ]) {
      get.mockImplementationOnce(() => {
        throw Object.assign(new Error(), { code });
      });
      expect(await checkWebsite(url)).toBe(result);
    }
  });
});
