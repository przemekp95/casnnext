import { pipeline } from "node:stream/promises";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const IMAGE_TYPES = new Set(["image/avif", "image/gif", "image/jpeg", "image/png", "image/webp"]);

const casnMedia = {
  id: "casn-media",
  handler(router, { database, getSchema, services }) {
    router.get("/:id", async (req, res, next) => {
      res.set("Cache-Control", "no-store");
      res.set("X-Content-Type-Options", "nosniff");
      const { id } = req.params;
      if (!UUID.test(id)) return res.status(404).end();

      try {
        const selected = await database("directus_files")
          .where({ id, casn_public: true })
          .first("type");
        if (!IMAGE_TYPES.has(selected?.type)) return res.status(404).end();

        // The public permission gate above is separate from Directus's private assets API.
        const assets = new services.AssetsService({ schema: await getSchema() });
        const { file, stat, stream } = await assets.getAsset(id, undefined, undefined, true);
        if (!IMAGE_TYPES.has(file.type)) return res.status(404).end();

        res.set("Content-Type", file.type);
        res.set("Content-Length", String(stat.size));
        if (req.method === "HEAD") return res.end();
        await pipeline(await stream(), res);
      } catch (error) {
        if (error.code === "FORBIDDEN" && !res.headersSent) return res.status(404).end();
        next(error);
      }
    });
  },
};

export default casnMedia;
