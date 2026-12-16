import { expect, test } from "bun:test";
import { passkeyAllowed } from "./auth";

test("passkeys only open the sign-in method they were made for", () => {
  expect(passkeyAllowed("shared", null)).toBe(true);
  expect(passkeyAllowed("shared", 1)).toBe(false);
  expect(passkeyAllowed("per_profile", 1)).toBe(true);
  expect(passkeyAllowed("per_profile", null)).toBe(false);
  expect(passkeyAllowed("oidc", 1)).toBe(false);
});
