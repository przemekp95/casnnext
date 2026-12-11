import assert from "node:assert/strict";

const baseUrl = process.env.CASN_MEDIA_BASE_URL;
const token = process.env.CASN_MEDIA_ADMIN_TOKEN;
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRygAAAAASUVORK5CYII=",
  "base64",
);
const unknownId = "8875c933-c08a-4f4a-af6e-80072a199984";
const mediaUrl = (id) => `${baseUrl}/casn-media/${id}`;

async function adminRequest(method, path, body) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const response = await fetch(baseUrl + path, { method, headers, body });
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  return (await response.json()).data;
}

async function upload(contents, name, type, metadata = {}) {
  const form = new FormData();
  for (const [field, value] of Object.entries(metadata)) form.set(field, String(value));
  form.set("file", new Blob([contents], { type }), name);
  return adminRequest("POST", "/files", form);
}

async function expectHidden(id) {
  const response = await fetch(mediaUrl(id));
  assert.equal(response.status, 404);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
}

const photo = await upload(image, "smoke.png", "image/png");
assert.equal(photo.casn_public, false);
await expectHidden(photo.id);
await expectHidden(unknownId);
await expectHidden("invalid-id");

const unrelated = await upload(image, "private.png", "image/png");
await adminRequest("PATCH", `/files/${photo.id}`, { casn_public: true });
const response = await fetch(mediaUrl(photo.id), { redirect: "error" });
assert.equal(response.status, 200);
assert.equal(response.headers.get("content-type"), "image/png");
assert.match(response.headers.get("cache-control") ?? "", /no-store/);
assert.equal(response.headers.get("x-content-type-options"), "nosniff");
assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
const head = await fetch(mediaUrl(photo.id), { method: "HEAD" });
assert.equal(head.status, 200);
assert.equal(head.headers.get("content-length"), String(image.length));
assert.equal(await head.text(), "");
await expectHidden(unrelated.id);
// Directus Save as Copy carries editable metadata into a new upload.
const copy = await upload(image, "copy.png", "image/png", { casn_public: true });
await expectHidden(copy.id);
await adminRequest("PATCH", `/files/${copy.id}`, { casn_public: true });
assert.equal((await fetch(mediaUrl(copy.id))).status, 200);

assert.equal((await fetch(`${baseUrl}/assets/${photo.id}`)).status, 403);

const text = await upload("editorial note", "smoke.txt", "text/plain");
await adminRequest("PATCH", `/files/${text.id}`, { casn_public: true });
await expectHidden(text.id);
await adminRequest("PATCH", `/files/${photo.id}`, { casn_public: false });
await expectHidden(photo.id);
