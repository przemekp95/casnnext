import { registerMediaEndpoint } from "./media.js";

const MANAGED_COLLECTIONS = new Set(["Author", "Analysis", "IssueCollection"]);
const TECHNICAL_FIELDS = ["strapiId", "sourceHash"];

class TechnicalFieldForbiddenError extends Error {
  name = "DirectusError";
  code = "FORBIDDEN";
  status = 403;

  constructor(collection, fields) {
    const fieldList = fields.join(", ");
    super(`Technical field changes are forbidden for ${collection}: ${fieldList}`);
    this.extensions = {
      reason: this.message,
      collection,
      fields,
    };
  }
}

export function guardTechnicalFields(payload, { collection }) {
  if (!MANAGED_COLLECTIONS.has(collection)) return payload;

  const records = Array.isArray(payload) ? payload : [payload];
  const attemptedFields = [
    ...new Set(
      records.flatMap((record) =>
        TECHNICAL_FIELDS.filter(
          (field) => record && typeof record === "object" && Object.hasOwn(record, field),
        ),
      ),
    ),
  ];

  if (attemptedFields.length > 0) {
    throw new TechnicalFieldForbiddenError(collection, attemptedFields);
  }

  return payload;
}

function bindMediaPublication(payload, { keys }) {
  const fields = { ...payload };
  delete fields.casn_public_file;
  if (!Object.hasOwn(fields, "casn_public")) return fields;

  // A publication setting belongs to one file, never to the metadata copied from it.
  const fileId = keys.length === 1 && fields.casn_public === true ? keys[0] : null;
  return { ...fields, casn_public: fileId !== null, casn_public_file: fileId };
}

async function clearCopiedPublication({ key, payload }, { database }) {
  if (!payload.casn_public) return;
  await database("directus_files")
    .where({ id: key, casn_public: true })
    .whereNull("casn_public_file")
    .update({ casn_public: false });
}

function registerFieldGuard({ filter, action, init }, context) {
  filter("items.create", guardTechnicalFields);
  filter("items.update", guardTechnicalFields);
  filter("files.update", bindMediaPublication);
  action("files.upload", clearCopiedPublication);
  init("routes.custom.after", ({ app }) => registerMediaEndpoint(app, context));
}

export default registerFieldGuard;
