import { expect, it } from "vitest";
import { inspectExecutionHealth, redactExecutionState } from "../../src/execution.js";

it("projects only known primitives and never reads signed packets or error bodies", () => {
  const input = {
    status: "signed",
    version: 0,
    attempt: 2,
    privateKey: "secret",
    signature: "secret",
    url: "https://user:secret@example.com",
    get packet() {
      throw Error("secret");
    },
    toJSON() {
      throw Error("secret");
    },
  };
  expect(redactExecutionState(input)).toStrictEqual({ status: "signed", version: 0, attempt: 2 });
  for (const status of ["secret", "__proto__", "constructor", {}, null]) expect(redactExecutionState({ version: 1, attempt: 0, status })).toBeNull();

  expect(
    redactExecutionState({
      get status() {
        throw Error("secret");
      },
    }),
  ).toBeNull();
});
it("does not forward a thrown object from storage", async () => {
  const output = await inspectExecutionHealth({
    async list() {
      throw { message: "secret", request: { body: "signed" } };
    },
  });
  expect(output).toEqual({ health: "unavailable", metrics: null });
});
