const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { usedIcons } = require("../../scripts/build_fonts.js");

const css = fs.readFileSync(path.join(__dirname, "../vendor/fonts.css"), "utf8");

test("the icon fonts hold the icons the page uses", () => {
    const [icons, symbols] = usedIcons();
    assert.ok(icons.includes("stop")); // Only in script.js.
    assert.ok(symbols.includes("mic_off")); // Only in an md-icon.
    const built = [...css.matchAll(/\/\* Icons: (.*) \*\//g)].map((match) => match[1].split(", "));
    assert.deepEqual(built, [icons, symbols], "run npm run build:fonts and commit the result");
});

test("every font is served by the app", () => {
    const files = [...css.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1]);
    assert.ok(files.includes("roboto-latin.woff2"));
    for (const file of files) assert.ok(fs.existsSync(path.join(__dirname, "../vendor", file)), file);
});
