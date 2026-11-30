import test from "node:test";
import assert from "node:assert/strict";
import {
  isHttpsOrLoopbackHttp,
  isLoopbackAddress,
  isLoopbackHostname,
} from "../packages/framework/src/network.mjs";
import { isLoopback } from "../apps/healing-hub/src/console-auth.mjs";

test("isLoopbackHostname matches URL loopback hostnames case-insensitively", () => {
  for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "[::1]"]) {
    assert.equal(isLoopbackHostname(host), true, host);
  }
  for (const host of [
    "::1",
    "::ffff:127.0.0.1",
    "0.0.0.0",
    "example.com",
    "",
  ]) {
    assert.equal(isLoopbackHostname(host), false, host);
  }
});

test("isLoopbackAddress matches socket and bind loopback addresses and powers console-auth", () => {
  assert.equal(isLoopback, isLoopbackAddress);
  for (const addr of [
    "localhost",
    "127.0.0.1",
    "::1",
    "[::1]",
    "::ffff:127.0.0.1",
    "::FFFF:127.0.0.1",
  ]) {
    assert.equal(isLoopbackAddress(addr), true, addr);
  }
  for (const addr of ["127.0.0.2", "0.0.0.0", "10.0.0.1", "example.com"]) {
    assert.equal(isLoopbackAddress(addr), false, addr);
  }
});

test("isHttpsOrLoopbackHttp allows HTTPS and loopback HTTP only", () => {
  assert.equal(isHttpsOrLoopbackHttp(new URL("https://example.com/api")), true);
  assert.equal(isHttpsOrLoopbackHttp(new URL("http://127.0.0.1:8787")), true);
  assert.equal(isHttpsOrLoopbackHttp(new URL("http://localhost:3425")), true);
  assert.equal(isHttpsOrLoopbackHttp(new URL("http://[::1]:8787")), true);
  assert.equal(isHttpsOrLoopbackHttp(new URL("http://example.com/api")), false);
  assert.equal(isHttpsOrLoopbackHttp(new URL("http://10.0.0.5:8080")), false);
  assert.equal(isHttpsOrLoopbackHttp(new URL("ftp://localhost/file")), false);
});
