import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { createImageStore } from "./imageStore";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const image = () => new Blob([new Uint8Array(100)]);

function setup(name: string) {
  // Room for ten images of 100 bytes.
  let free = 50_000;
  let held = 0;
  const store = createImageStore({
    name,
    estimate: async () => ({ quota: free + held, usage: held }),
  });
  return {
    store,
    put: async (key: string, environmentId = home) => {
      await store.put({ key, environmentId, revision: "1" }, image());
      held += 100;
    },
    setFree: (bytes: number) => (free = bytes),
    held: async (keys: ReadonlyArray<string>) => {
      const found = await Promise.all(keys.map((key) => store.has(key)));
      return keys.filter((_key, index) => found[index]);
    },
  };
}

it("gives back space when the disk fills up, the oldest images first", async () => {
  const { store, put, setFree, held } = setup("full-disk");
  const keys = ["a", "b", "c", "d"];
  for (const key of keys) await put(key);
  expect(await held(keys)).toEqual(keys);

  setFree(9_700);
  await put("e");
  expect(await held([...keys, "e"])).toEqual(["d", "e"]);
  expect((await store.get("e"))?.blob.size).toBe(100);
});

it("counts what it holds through replacing and deleting", async () => {
  const { store, put, setFree, held } = setup("counting");
  for (const key of ["a", "a", "b", "c"]) await put(key);
  await put("w", work);
  await store.remove("b");
  await store.clear(home, (key) => key === "a");
  expect(await held(["a", "b", "c", "w"])).toEqual(["c", "w"]);

  // With the 200 bytes held, exactly three images fit, so a wrong count would delete one.
  setFree(300 / 0.02 - 200);
  await put("d");
  expect(await held(["c", "w", "d"])).toEqual(["c", "w", "d"]);
  await store.clear(work);
  expect(await held(["c", "w", "d"])).toEqual(["c", "d"]);
});
