import path from "node:path";
import fs from "node:fs/promises";
import { MINIMAX_TRUSTED_PACKAGE_DIGEST } from "./minimax-broker.mjs";

// Only reviewed package bytes, including the original 06063d6 local copies.
// Do not register a portable folder as a mutable user source.
const releases = {
  "minimax-credits": [MINIMAX_TRUSTED_PACKAGE_DIGEST],
  "workbuddy-quota": ["78347ca0f464da43c1138ea70328eaed554fd777c97601c65da1f7ce6a6e3510",
    "ba1dfbd22d2c31dc07389a18f5209eafd05b64950fde2818ce338433d5e763e5",
    "9bb6856fa1f1e35670e5980dc0e23e33a967506a02cc4f2a5a4fb6825df43f95"],
  "qoder-quota": ["0d23468dd68aee031a7c6b18bbc94542fbff54d7e40a66b0304bca43fe5adc9e",
    "601d905f8772b089689b94ca7719d0827647cd42bcb62ec9a8d653251fd970d9"],
  "codearts-quota": ["e6020d171dee1fca0361c53c50ba779f1eaade75074a2d36fcfb115f84c87416",
    "71d787eb15b4020d9fb71d6f70d9f0a66f720c1c6cc00ca23e3751b043de0dc4"],
  "doubao-quota": ["2ba51755ee4435148df24ea800fb44cb8db90cd67945707244be144ea7caa1d8",
    "ec4336a450e9f6bc010b6547e3284a6cba4b2a981d6ae503e65bf8fa60d424a4"],
};

// The distribution and runtime must agree on the exact same package ids and bytes.
export const bundledQuotaDigests = Object.freeze(Object.fromEntries(
  Object.entries(releases).map(([id, [digest]]) => [id, digest]),
));

export async function syncBundledPlugins(registry, directory) {
  if (!directory) return;
  for (const [id, [digest, ...previous]] of Object.entries(releases)) {
    const existing = registry.entries.get(id);
    if (existing?.sourcePath || existing?.pendingUpdate) continue;
    const source = path.join(directory, id);
    if (!await fs.stat(source).catch(() => null)) continue;
    try {
      const bundle = await registry.readPackage(source);
      if (bundle.digest !== digest || bundle.manifest.id !== id) continue;
      const destination = registry.paths.installed(id);
      if (existing) {
        if (existing.digest !== digest && !previous.includes(existing.digest)) continue;
        if ((await registry.readPackage(destination)).digest !== existing.digest) continue;
        if (existing.digest !== digest) {
          // Existing user credentials must go through the ordinary permission review.
          const slots = await registry.credentials.configured();
          if ([...slots].some(key => key.startsWith(id + "/"))) {
            const bound = { ...existing, sourcePath: source };
            await registry.persist(new Map(registry.entries).set(id, bound));
            await registry.scanEntry(bound);
            continue;
          }
          await registry.applyCandidate(existing, bundle);
        }
      } else {
        if (registry.entries.size >= 32 || await fs.lstat(destination).catch(() => null)) continue;
        await registry.applyCandidate({ manifest: bundle.manifest, enabled: id === "minimax-credits" }, bundle);
      }
      registry.bundled.add(id);
    } catch {
      console.warn("[plugins] Could not synchronize bundled plugin", id);
    }
  }
}
