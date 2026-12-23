const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("the Material Web bundle defines every md-* element the page uses", () => {
    const used = new Set([
        ...[...read("index.html").matchAll(/<(md-[a-z-]+)/g)].map((match) => match[1]),
        ...[...read("script.js").matchAll(/createElement\("(md-[a-z-]+)"\)/g)].map((match) => match[1]),
    ]);
    assert.ok(used.has("md-outlined-select"));
    const bundle = read("vendor/material-web.js");
    const missing = [...used].filter((name) => !bundle.includes(`"${name}"`));
    assert.deepEqual(missing, [], "add them to scripts/build_material_web.js and run npm run build:material");
});
